import { describe, expect, test } from "vitest";
import {
  captureProcessStartTime,
  compareProcessStartTimes,
  currentHostProvenance,
  parseDarwinUtcPsLstart,
  parseLinuxProcStatStartTicks,
  probeProcessAlive,
} from "../../src/lib/t3-process-identity.ts";

describe("t3-process-identity", () => {
  test("parses Linux /proc/<pid>/stat even when comm contains spaces and parentheses", () => {
    const stat =
      "4242 (my (weird) app v2) S 1 4242 4242 0 -1 4194304 100 0 0 0 12 3 0 0 20 0 1 0 987654321 12345 100";
    expect(parseLinuxProcStatStartTicks(stat)).toBe("linux-ticks:987654321");
    expect(parseLinuxProcStatStartTicks("bad stat line")).toBeNull();
    expect(parseLinuxProcStatStartTicks("1 (x) S 0 0")).toBeNull();
  });

  test("parses macOS UTC ps lstart format and rejects invalid or impossible dates", () => {
    expect(parseDarwinUtcPsLstart("Mon Dec 28 18:15:30 2026\n")).toBe(
      `darwin-ps-sec:${Math.floor(Date.UTC(2026, 11, 28, 18, 15, 30) / 1000)}`,
    );
    expect(parseDarwinUtcPsLstart("Sun Feb 30 12:00:00 2026\n")).toBeNull();
    expect(parseDarwinUtcPsLstart("Mon Dec 28 25:00:00 2026\n")).toBeNull();
    expect(parseDarwinUtcPsLstart("not a date")).toBeNull();
    expect(parseDarwinUtcPsLstart("")).toBeNull();
  });

  test("compares unit-tagged process start times strictly by prefix and normalizes zero-padded integers", () => {
    expect(compareProcessStartTimes("darwin-usec:1000000:5", "darwin-usec:1000000:5")).toBe(
      "match",
    );
    expect(compareProcessStartTimes("darwin-usec:1000000:000005", "darwin-usec:1000000:5")).toBe(
      "match",
    );
    expect(compareProcessStartTimes("linux-ticks:00042", "linux-ticks:42")).toBe("match");
    expect(compareProcessStartTimes("darwin-usec:1000000:5", "darwin-usec:1000000:6")).toBe(
      "mismatch",
    );
    expect(compareProcessStartTimes("darwin-usec:1000000:5", "darwin-ps-sec:1")).toBe(
      "incomparable",
    );
    expect(compareProcessStartTimes("linux-ticks:42", "win32-filetime:42")).toBe("incomparable");
    expect(compareProcessStartTimes(null, "linux-ticks:42")).toBe("incomparable");
    expect(compareProcessStartTimes("untagged-123", "untagged-123")).toBe("incomparable");
  });

  test("captures Linux host provenance with immutable machine-id, boot_id, and pid namespace", async () => {
    const prov = await currentHostProvenance({
      platform: "linux",
      hostname: () => "build-box",
      readText: async (path: string) => {
        if (path === "/etc/machine-id") {
          return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        }
        if (path === "/proc/sys/kernel/random/boot_id") {
          return "11111111-2222-4333-8444-555555555555\n";
        }
        throw new Error(`unexpected read: ${path}`);
      },
      readLink: async (path: string) => {
        if (path === "/proc/self/ns/pid") return "pid:[4026531836]";
        throw new Error(`unexpected readlink: ${path}`);
      },
    });
    expect(prov.provenanceComplete).toBe(true);
    expect(prov.hostId).toMatch(/^[0-9a-f]{64}$/u);
    expect(prov.bootId).toMatch(/^[0-9a-f]{64}$/u);

    // Changing PID namespace changes hostId so cross-container locks are classified foreign-host.
    const otherNs = await currentHostProvenance({
      platform: "linux",
      hostname: () => "build-box",
      readText: async (path: string) => {
        if (path === "/etc/machine-id") {
          return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        }
        if (path === "/proc/sys/kernel/random/boot_id") {
          return "11111111-2222-4333-8444-555555555555\n";
        }
        throw new Error(`unexpected read: ${path}`);
      },
      readLink: async () => "pid:[4026539999]",
    });
    expect(otherNs.hostId).not.toBe(prov.hostId);

    // Two distinct Linux hosts with identical hostname + PID namespace but different /etc/machine-id
    // MUST produce distinct hostIds so a different boot_id never misclassifies foreign-host as owner-dead.
    const otherHost = await currentHostProvenance({
      platform: "linux",
      hostname: () => "build-box",
      readText: async (path: string) => {
        if (path === "/etc/machine-id") {
          return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n";
        }
        if (path === "/proc/sys/kernel/random/boot_id") {
          return "99999999-2222-4333-8444-555555555555\n";
        }
        throw new Error(`unexpected read: ${path}`);
      },
      readLink: async () => "pid:[4026531836]",
    });
    expect(otherHost.provenanceComplete).toBe(true);
    expect(otherHost.hostId).not.toBe(prov.hostId);

    // Same Linux host after reboot (same machine-id + hostname + PID namespace, new boot_id)
    // retains the same hostId and changes only bootId.
    const sameHostRebooted = await currentHostProvenance({
      platform: "linux",
      hostname: () => "build-box",
      readText: async (path: string) => {
        if (path === "/etc/machine-id") {
          return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        }
        if (path === "/proc/sys/kernel/random/boot_id") {
          return "99999999-2222-4333-8444-555555555555\n";
        }
        throw new Error(`unexpected read: ${path}`);
      },
      readLink: async () => "pid:[4026531836]",
    });
    expect(sameHostRebooted.provenanceComplete).toBe(true);
    expect(sameHostRebooted.hostId).toBe(prov.hostId);
    expect(sameHostRebooted.bootId).not.toBe(prov.bootId);
  });

  test("Linux provenance marks incomplete when machine-id, pid namespace, or boot_id is unavailable or malformed", async () => {
    const prov = await currentHostProvenance({
      platform: "linux",
      hostname: () => "container-a",
      readText: async () => {
        throw new Error("ENOENT");
      },
      readLink: async () => {
        throw new Error("EACCES");
      },
    });
    expect(prov.provenanceComplete).toBe(false);
    expect(prov.bootId).toBeNull();

    const badBoot = await currentHostProvenance({
      platform: "linux",
      hostname: () => "container-a",
      readText: async (path: string) => {
        if (path === "/etc/machine-id") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        return "not-a-valid-boot-uuid-000000000000000000\n";
      },
      readLink: async () => "pid:[4026531836]",
    });
    expect(badBoot.bootId).toBeNull();
    expect(badBoot.provenanceComplete).toBe(false);

    const zeroMachineId = await currentHostProvenance({
      platform: "linux",
      hostname: () => "container-a",
      readText: async (path: string) => {
        if (path === "/etc/machine-id" || path === "/var/lib/dbus/machine-id") {
          return "00000000000000000000000000000000\n";
        }
        if (path === "/proc/sys/kernel/random/boot_id") {
          return "11111111-2222-4333-8444-555555555555\n";
        }
        throw new Error(`unexpected read: ${path}`);
      },
      readLink: async () => "pid:[4026531836]",
    });
    expect(zeroMachineId.provenanceComplete).toBe(false);
  });

  test("macOS provenance binds hostId to IOPlatformUUID, sets bootId to null, and ps fallback forces TZ=UTC LC_ALL=C", async () => {
    const prov = await currentHostProvenance({
      platform: "darwin",
      hostname: () => "mac-dev",
      execCommand: async () => ({
        stdout: '    "IOPlatformUUID" = "11111111-2222-4333-8444-555555555555"\n',
        stderr: "",
      }),
    });
    expect(prov.provenanceComplete).toBe(true);
    expect(prov.bootId).toBeNull();

    const missingUuid = await currentHostProvenance({
      platform: "darwin",
      hostname: () => "mac-dev",
      execCommand: async () => ({ stdout: "", stderr: "" }),
    });
    expect(missingUuid.provenanceComplete).toBe(false);

    let seenEnv: NodeJS.ProcessEnv | undefined;
    const start = await captureProcessStartTime(1234, {
      platform: "darwin",
      execCommand: async (_file, _args, options) => {
        seenEnv = options.env;
        return { stdout: "Mon Dec 28 18:15:30 2026\n", stderr: "" };
      },
    });
    expect(seenEnv?.TZ).toBe("UTC");
    expect(seenEnv?.LC_ALL).toBe("C");
    expect(start).toBe(`darwin-ps-sec:${Math.floor(Date.UTC(2026, 11, 28, 18, 15, 30) / 1000)}`);
  });

  test("Windows process start probe passes ARASHI_T3_TARGET_PID instead of $pid and binds hostId to MachineGuid", async () => {
    let seenArgs: readonly string[] = [];
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const start = await captureProcessStartTime(5678, {
      platform: "win32",
      execCommand: async (file, args, options) => {
        expect(file).toBe("powershell.exe");
        seenArgs = args;
        seenEnv = options.env;
        return { stdout: "133800000000000000\r\n", stderr: "" };
      },
    });
    expect(start).toBe("win32-filetime:133800000000000000");
    expect(seenEnv?.ARASHI_T3_TARGET_PID).toBe("5678");
    const encIdx = seenArgs.indexOf("-EncodedCommand");
    expect(encIdx).toBeGreaterThanOrEqual(0);
    const decodedScript = Buffer.from(seenArgs[encIdx + 1]!, "base64").toString("utf16le");
    expect(decodedScript).toContain("$env:ARASHI_T3_TARGET_PID");
    expect(decodedScript).not.toMatch(/\$pid\b/iu);

    const prov = await currentHostProvenance({
      platform: "win32",
      hostname: () => "win-box",
      execCommand: async () => ({
        stdout: "    MachineGuid    REG_SZ    11111111-2222-4333-8444-555555555555\r\n",
        stderr: "",
      }),
    });
    expect(prov.provenanceComplete).toBe(true);
    expect(prov.bootId).toBeNull();

    const missingGuid = await currentHostProvenance({
      platform: "win32",
      hostname: () => "win-box",
      execCommand: async () => {
        throw new Error("reg failed");
      },
    });
    expect(missingGuid.provenanceComplete).toBe(false);
  });

  test("probeProcessAlive distinguishes alive, dead, and unverified", async () => {
    expect(await probeProcessAlive(process.pid)).toBe("alive");
    expect(await probeProcessAlive(0)).toBe("unverified");
    expect(await probeProcessAlive(999999, { probeProcessAlive: () => "dead" })).toBe("dead");
    expect(await probeProcessAlive(1, { probeProcessAlive: () => "unverified" })).toBe(
      "unverified",
    );
  });
});
