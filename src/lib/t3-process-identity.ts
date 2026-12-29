import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { promisify } from "node:util";
import { nativeChildEnvironment } from "./t3-native.ts";

const execFileAsync = promisify(execFile);

/** Strict unit-tagged numeric process start time regex — zero free-form text or canary channel. */
export const PROCESS_START_TIME_RE =
  /^(?:linux-ticks:[0-9]{1,20}|darwin-usec:[0-9]{1,20}:[0-9]{1,6}|darwin-ps-sec:[0-9]{1,20}|win32-filetime:[0-9]{1,20})$/u;

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

export interface HostProvenance {
  platform: NodeJS.Platform;
  hostId: string;
  /** Immutable Linux kernel boot UUID digest; always null on macOS and Windows. */
  bootId: string | null;
  /** True when local PID absence can be trusted on this host & namespace. */
  provenanceComplete: boolean;
}

export type ProcessAliveStatus = "alive" | "dead" | "unverified";
export type StartTimeComparison = "match" | "mismatch" | "incomparable";

export interface T3ProcessIdentityDeps {
  platform?: NodeJS.Platform;
  hostname?: () => string;
  readText?: (path: string) => Promise<string>;
  readLink?: (path: string) => Promise<string>;
  probeProcessAlive?: (pid: number) => Promise<ProcessAliveStatus> | ProcessAliveStatus;
  captureProcessStartTime?: (pid: number) => Promise<string | null>;
  execCommand?: (
    file: string,
    args: readonly string[],
    options: { env: NodeJS.ProcessEnv; timeout: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

const sha256Hex = (input: string): string =>
  createHash("sha256").update(input, "utf8").digest("hex");

export const isValidProcessStartTime = (value: unknown): value is string =>
  typeof value === "string" && PROCESS_START_TIME_RE.test(value);

const normalizeTaggedNumericParts = (value: string): string => {
  const parts = value.split(":");
  const tag = parts[0]!;
  const nums = parts.slice(1).map((part) => BigInt(part).toString(10));
  return `${tag}:${nums.join(":")}`;
};

export const compareProcessStartTimes = (
  recorded: string | null,
  observed: string | null,
): StartTimeComparison => {
  if (!isValidProcessStartTime(recorded) || !isValidProcessStartTime(observed)) {
    return "incomparable";
  }
  const recordedTag = recorded.slice(0, recorded.indexOf(":"));
  const observedTag = observed.slice(0, observed.indexOf(":"));
  if (!recordedTag || recordedTag !== observedTag) {
    return "incomparable";
  }
  return normalizeTaggedNumericParts(recorded) === normalizeTaggedNumericParts(observed)
    ? "match"
    : "mismatch";
};

/** Parse field 22 (`starttime`) from Linux `/proc/<pid>/stat` after the last `)`. */
export const parseLinuxProcStatStartTicks = (content: string): string | null => {
  const closeParen = content.lastIndexOf(")");
  if (closeParen < 0) return null;
  const tail = content.slice(closeParen + 1).trim();
  if (!tail) return null;
  const fields = tail.split(/\s+/u);
  // Field 3 (state) is index 0 after ')'; field 22 (starttime) is index 19.
  const ticks = fields[19];
  if (!ticks || !/^[0-9]{1,20}$/u.test(ticks)) return null;
  return `linux-ticks:${ticks}`;
};

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

/** Parse `TZ=UTC LC_ALL=C ps -ww -p <pid> -o lstart=` output into `darwin-ps-sec:<epochSec>`. */
export const parseDarwinUtcPsLstart = (stdout: string): string | null => {
  const trimmed = stdout.trim();
  const match =
    /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/u.exec(
      trimmed,
    );
  if (!match) return null;
  const month = MONTHS[match[1]!];
  if (month === undefined) return null;
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  const second = Number(match[5]);
  const year = Number(match[6]);
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || year < 1970) {
    return null;
  }
  const epochMs = Date.UTC(year, month, day, hour, minute, second);
  if (!Number.isFinite(epochMs) || epochMs < 0) return null;
  // Reject rolled-over impossible calendar dates such as "Feb 30".
  const roundTrip = new Date(epochMs);
  if (
    roundTrip.getUTCFullYear() !== year ||
    roundTrip.getUTCMonth() !== month ||
    roundTrip.getUTCDate() !== day ||
    roundTrip.getUTCHours() !== hour ||
    roundTrip.getUTCMinutes() !== minute ||
    roundTrip.getUTCSeconds() !== second
  ) {
    return null;
  }
  const epochSec = Math.floor(epochMs / 1000);
  return `darwin-ps-sec:${epochSec}`;
};

// macOS `proc_bsdinfo` (PROC_PIDTBSDINFO = 3, sizeof = 136 bytes on arm64/x86_64):
// pbi_start_tvsec at offset 120 (uint64), pbi_start_tvusec at offset 128 (uint64).
const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_SIZE = 136;

type DarwinProcPidinfo = (
  pid: number,
  flavor: number,
  arg: bigint,
  buffer: unknown,
  buffersize: number,
) => number;

let darwinProcPidinfoLoader: Promise<{
  procPidinfo: DarwinProcPidinfo;
  ptr: (b: Uint8Array) => unknown;
} | null> | null = null;

const loadDarwinProcPidinfo = async () => {
  if (typeof (globalThis as Record<string, unknown>).Bun === "undefined") {
    return null;
  }
  if (!darwinProcPidinfoLoader) {
    darwinProcPidinfoLoader = import("bun:ffi")
      .then((ffi) => {
        const lib = ffi.dlopen("libSystem.B.dylib", {
          proc_pidinfo: {
            args: [
              ffi.FFIType.i32,
              ffi.FFIType.i32,
              ffi.FFIType.u64,
              ffi.FFIType.ptr,
              ffi.FFIType.i32,
            ],
            returns: ffi.FFIType.i32,
          },
        });
        return {
          procPidinfo: lib.symbols.proc_pidinfo as DarwinProcPidinfo,
          ptr: (buffer: Uint8Array) => ffi.ptr(buffer),
        };
      })
      .catch(() => null);
  }
  return darwinProcPidinfoLoader;
};

const captureDarwinNativeStartTime = async (pid: number): Promise<string | null> => {
  const native = await loadDarwinProcPidinfo();
  if (!native) return null;
  const buffer = new Uint8Array(PROC_BSDINFO_SIZE);
  const written = native.procPidinfo(
    pid,
    PROC_PIDTBSDINFO,
    0n,
    native.ptr(buffer),
    PROC_BSDINFO_SIZE,
  );
  if (written < PROC_BSDINFO_SIZE) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const sec = view.getBigUint64(120, true);
  const usec = view.getBigUint64(128, true);
  if (sec <= 0n || usec >= 1_000_000n) return null;
  const formatted = `darwin-usec:${sec.toString()}:${usec.toString()}`;
  return isValidProcessStartTime(formatted) ? formatted : null;
};

const defaultExec = async (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
): Promise<{ stdout: string; stderr: string }> => {
  const result = await execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeout,
    encoding: "utf8",
  });
  return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
};

const windowsProcessStartScript = String.raw`
$ErrorActionPreference = 'Stop'
$targetPid = [int]::Parse($env:ARASHI_T3_TARGET_PID)
$proc = Get-Process -Id $targetPid -ErrorAction Stop
$proc.StartTime.ToFileTimeUtc()
`;

const windowsProcessStartEnv = (pid: number): NodeJS.ProcessEnv => {
  const env = nativeChildEnvironment({ ARASHI_T3_TARGET_PID: String(pid) }, "win32");
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") {
      delete env[key];
    }
  }
  return env;
};

export const parseWindowsProcessFileTime = (stdout: string): string | null => {
  const trimmed = stdout.trim();
  if (!/^[0-9]{1,20}$/u.test(trimmed)) return null;
  return `win32-filetime:${trimmed}`;
};

export const captureProcessStartTime = async (
  pid: number,
  deps: T3ProcessIdentityDeps = {},
): Promise<string | null> => {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return null;
  if (deps.captureProcessStartTime) {
    const value = await deps.captureProcessStartTime(pid);
    return isValidProcessStartTime(value) ? value : null;
  }
  const platform = deps.platform ?? process.platform;
  const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"));
  const run = deps.execCommand ?? defaultExec;

  if (platform === "linux") {
    try {
      const content = await readText(`/proc/${pid}/stat`);
      return parseLinuxProcStatStartTicks(content);
    } catch {
      return null;
    }
  }

  if (platform === "darwin") {
    // Prefer deterministic subprocess `TZ=UTC LC_ALL=C ps` when execCommand is injected in tests,
    // otherwise try native `proc_pidinfo` first (in Bun) and fall back to `TZ=UTC LC_ALL=C ps`.
    if (!deps.execCommand) {
      const nativeValue = await captureDarwinNativeStartTime(pid);
      if (nativeValue) return nativeValue;
    }
    try {
      const env = nativeChildEnvironment({ TZ: "UTC", LC_ALL: "C" }, "darwin");
      const { stdout } = await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "lstart="], {
        env,
        timeout: 3000,
      });
      return parseDarwinUtcPsLstart(stdout);
    } catch {
      return null;
    }
  }

  if (platform === "win32") {
    try {
      const { stdout } = await run(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(windowsProcessStartScript, "utf16le").toString("base64"),
        ],
        { env: windowsProcessStartEnv(pid), timeout: 5000 },
      );
      return parseWindowsProcessFileTime(stdout);
    } catch {
      return null;
    }
  }

  return null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HEX32_RE = /^[0-9a-f]{32}$/iu;
const ALL_ZEROS_RE = /^[0-]+$/u;

const normalizeStableMachineId = (raw: string): string | null => {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || ALL_ZEROS_RE.test(trimmed)) return null;
  if (HEX32_RE.test(trimmed) || UUID_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
};

let cachedNativeMachineId: Promise<string | null> | null = null;

const readMachineId = async (
  platform: NodeJS.Platform,
  deps: T3ProcessIdentityDeps,
): Promise<string | null> => {
  const useCache =
    deps.platform === undefined && deps.readText === undefined && deps.execCommand === undefined;
  const compute = async (): Promise<string | null> => {
    const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"));
    const run = deps.execCommand ?? defaultExec;

    if (platform === "linux") {
      for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        try {
          const parsed = normalizeStableMachineId(await readText(candidate));
          if (parsed) return parsed;
        } catch {
          // Try next standard machine-id path.
        }
      }
      return null;
    }

    if (platform === "darwin") {
      try {
        const { stdout } = await run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
          env: nativeChildEnvironment({}, "darwin"),
          timeout: 3000,
        });
        const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(stdout);
        return match?.[1] ? normalizeStableMachineId(match[1]) : null;
      } catch {
        return null;
      }
    }

    if (platform === "win32") {
      try {
        const { stdout } = await run(
          "reg.exe",
          ["query", String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`, "/v", "MachineGuid"],
          { env: nativeChildEnvironment({}, "win32"), timeout: 3000 },
        );
        const match = /MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/iu.exec(stdout);
        return match?.[1] ? normalizeStableMachineId(match[1]) : null;
      } catch {
        return null;
      }
    }

    return null;
  };

  if (!useCache) {
    return await compute();
  }
  cachedNativeMachineId ??= compute();
  return await cachedNativeMachineId;
};

export const currentHostProvenance = async (
  deps: T3ProcessIdentityDeps = {},
): Promise<HostProvenance> => {
  const platform = deps.platform ?? process.platform;
  const host = (deps.hostname ?? osHostname)().trim();
  const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"));
  const readSymbolic = deps.readLink ?? ((path: string) => readlink(path));
  const machineId = await readMachineId(platform, deps);

  if (platform === "linux") {
    let namespaceTarget = "";
    let namespaceOk = false;
    try {
      const target = (await readSymbolic("/proc/self/ns/pid")).trim();
      if (/^pid:\[\d+\]$/u.test(target)) {
        namespaceTarget = target;
        namespaceOk = true;
      }
    } catch {
      namespaceOk = false;
    }

    let bootId: string | null = null;
    try {
      const rawBoot = (await readText("/proc/sys/kernel/random/boot_id")).trim();
      if (UUID_RE.test(rawBoot)) {
        bootId = sha256Hex(rawBoot.toLowerCase());
      }
    } catch {
      bootId = null;
    }

    const hostId = sha256Hex(`${platform}\0${host}\0${machineId ?? ""}\0${namespaceTarget}`);
    return {
      platform,
      hostId,
      bootId,
      provenanceComplete: Boolean(host) && machineId !== null && namespaceOk && bootId !== null,
    };
  }

  // On macOS and Windows, bootId is intentionally null (no NTP-adjustable or sampled estimates).
  const hostId = sha256Hex(`${platform}\0${host}\0${machineId ?? ""}\0`);
  return {
    platform,
    hostId,
    bootId: null,
    provenanceComplete: Boolean(host) && machineId !== null,
  };
};

export const probeProcessAlive = async (
  pid: number,
  deps: T3ProcessIdentityDeps = {},
): Promise<ProcessAliveStatus> => {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return "unverified";
  if (deps.probeProcessAlive) {
    return await deps.probeProcessAlive(pid);
  }
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "unverified";
    return "unverified";
  }
};
