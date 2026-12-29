import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { T3HandoffError } from "./t3-error.ts";
import { nativeChildEnvironment } from "./t3-native.ts";
import {
  captureProcessStartTime,
  compareProcessStartTimes,
  currentHostProvenance,
  isValidProcessStartTime,
  probeProcessAlive,
  SHA256_HEX_RE,
  type T3ProcessIdentityDeps,
} from "./t3-process-identity.ts";

const execFileAsync = promisify(execFile);

export const MAX_LOCK_PARSE_BYTES = 16 * 1024;
export const MAX_RECEIPT_PARSE_BYTES = 1024 * 1024;
const MAX_GENERATION_PARSE_BYTES = 4 * 1024;

export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SWITCH_INTENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export type T3LockCommand = "create" | "switch" | "reset";

export interface T3LockOwnerRecord {
  version: 1;
  lockId: string;
  pid: number;
  processStartTime: string | null;
  hostId: string;
  bootId: string | null;
  command: T3LockCommand;
  intentId: string | null;
  checkoutHash: string;
  createdAt: string;
}

export interface PublicLockOwner {
  version: 1;
  lockId: string;
  pid: number;
  processStartTimePresent: boolean;
  sameHost: boolean;
  sameBoot: boolean | null;
  hostId: string;
  command: T3LockCommand;
  intentId: string | null;
  checkoutHash: string;
  createdAt: string;
}

export type T3LockState =
  | "absent"
  | "owner-live"
  | "owner-dead"
  | "foreign-host"
  | "legacy-empty"
  | "unreadable"
  | "owner-unverified";

export interface InspectedLockInfo {
  state: T3LockState;
  kernelLockHeld: boolean;
  digest: string | null;
  pidRecycled: boolean;
  owner: PublicLockOwner | null;
  /** Internal only — never returned in public output. */
  fileIdentity: string | null;
  /** Internal only — validated lockId when record parsed cleanly. */
  lockId: string | null;
}

export interface T3KernelLockHandle {
  release: () => Promise<void>;
}

export interface T3KernelLockAdapter {
  acquireExclusive: (coordPath: string) => Promise<T3KernelLockHandle>;
  probeHeld: (coordPath: string) => Promise<boolean>;
}

export interface T3LockStorageDeps extends T3ProcessIdentityDeps {
  now?: () => Date;
  platform?: NodeJS.Platform;
  getEffectiveUid?: () => number | null;
  setWindowsOwnerOnly?: (path: string) => Promise<void>;
  assertWindowsOwnerOnly?: (path: string) => Promise<boolean>;
  assertWindowsNotReparsePoint?: (path: string) => Promise<boolean>;
  syncDirectory?: (path: string) => Promise<void>;
  removeReceiptLock?: (path: string) => Promise<void>;
  hardLink?: (existingPath: string, newPath: string) => Promise<void>;
  kernelLock?: T3KernelLockAdapter;
}

export const t3CheckoutHashFromReceiptPath = (receiptPath: string): string => {
  const stem = basename(receiptPath, ".json");
  if (!SHA256_HEX_RE.test(stem)) {
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      `Unexpected T3 receipt path stem: ${receiptPath}`,
    );
  }
  return stem;
};

export const t3CoordDirectory = (receiptPath: string): string =>
  join(dirname(dirname(receiptPath)), ".arashi-t3-handoffs.coord");

export const t3StagingDirectory = (receiptPath: string): string =>
  join(dirname(dirname(receiptPath)), ".arashi-t3-handoffs.staging");

export const t3CoordLockPath = (receiptPath: string): string =>
  join(t3CoordDirectory(receiptPath), `${t3CheckoutHashFromReceiptPath(receiptPath)}.coord`);

export const t3GenerationPath = (receiptPath: string): string =>
  join(t3CoordDirectory(receiptPath), `${t3CheckoutHashFromReceiptPath(receiptPath)}.gen.json`);

export const t3VisibleLockPath = (receiptPath: string): string => `${receiptPath}.lock`;

const windowsAclWorkerScript = String.raw`
$ErrorActionPreference = 'Stop'
$sidType = [System.Security.Principal.SecurityIdentifier]
$currentUserObj = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$currentUserSid = $currentUserObj.Value
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = 0
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req.id
    $op = [string]$req.op
    $target = [string]$req.path
    if ($op -eq 'set') {
      $isDirectory = [System.IO.Directory]::Exists($target)
      $item = if ($isDirectory) { [System.IO.DirectoryInfo]::new($target) } else { [System.IO.FileInfo]::new($target) }
      $acl = $item.GetAccessControl()
      $acl.SetOwner($currentUserObj)
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRuleAll($rule) }
      $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
      $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
      if ($isDirectory) { $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' }
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($currentUserObj, $rights, $inheritance, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
      $acl.AddAccessRule($rule)
      $item.SetAccessControl($acl)
      $out = @{ id = $reqId; ok = $true }
    } elseif ($op -eq 'probe') {
      $item = Get-Item -LiteralPath $target -Force
      $reparse = ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
      $acl = Get-Acl -LiteralPath $target
      $access = @($acl.Access | ForEach-Object {
        @{ identity = $_.IdentityReference.Translate($sidType).Value; type = $_.AccessControlType.ToString() }
      })
      $out = @{
        id = $reqId
        ok = $true
        owner = $acl.GetOwner($sidType).Value
        currentUser = $currentUserSid
        protected = $acl.AreAccessRulesProtected
        reparse = $reparse
        access = $access
      }
    } elseif ($op -eq 'reparse') {
      $item = Get-Item -LiteralPath $target -Force
      $reparse = ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
      $out = @{ id = $reqId; ok = $true; reparse = $reparse }
    } else {
      $out = @{ id = $reqId; ok = $false; error = 'unknown op' }
    }
  } catch {
    $out = @{ id = $reqId; ok = $false; error = 'failed' }
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}
`;

const windowsPowerShellEnv = (): NodeJS.ProcessEnv => {
  const env = nativeChildEnvironment({}, "win32");
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  return env;
};

interface WindowsAclWorkerResponse {
  id: number;
  ok: boolean;
  owner?: unknown;
  currentUser?: unknown;
  protected?: unknown;
  reparse?: unknown;
  access?: unknown;
  error?: string;
}

interface RefableHandle {
  ref?: () => void;
  unref?: () => void;
  _handle?: { ref?: () => void; unref?: () => void };
}

class WindowsAclWorker {
  #child: ChildProcess | null = null;
  #buffer = "";
  #nextId = 1;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #pending = new Map<
    number,
    {
      resolve: (res: WindowsAclWorkerResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  #setPipeHandlesReferenced(referenced: boolean): void {
    const child = this.#child;
    if (!child) return;
    const toggle = (stream: unknown) => {
      if (!stream || typeof stream !== "object") return;
      const candidate = stream as RefableHandle;
      if (referenced) {
        candidate.ref?.();
        candidate._handle?.ref?.();
      } else {
        candidate.unref?.();
        candidate._handle?.unref?.();
      }
    };
    toggle(child.stdin);
    toggle(child.stdout);
  }

  #scheduleIdleCloseIfEmpty(): void {
    if (this.#pending.size > 0) return;
    this.#setPipeHandlesReferenced(false);
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
    }
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#pending.size === 0) {
        this.close();
      }
    }, 10_000);
    this.#idleTimer.unref?.();
  }

  close(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const child = this.#child;
    this.#child = null;
    this.#buffer = "";
    for (const [id, waiter] of this.#pending) {
      clearTimeout(waiter.timer);
      this.#pending.delete(id);
      waiter.reject(new Error("Windows ACL helper closed."));
    }
    if (!child) return;
    try {
      child.stdin?.end();
      child.stdin?.destroy();
    } catch {
      // ignore teardown errors
    }
    try {
      child.stdout?.destroy();
    } catch {
      // ignore teardown errors
    }
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
    } catch {
      // ignore teardown errors
    }
  }

  #ensureChild(): ChildProcess {
    if (this.#child && this.#child.exitCode === null && !this.#child.killed) {
      return this.#child;
    }
    const child = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(windowsAclWorkerScript, "utf16le").toString("base64"),
      ],
      {
        cwd: tmpdir(),
        env: windowsPowerShellEnv(),
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    child.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let newlineIndex = this.#buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = this.#buffer.slice(0, newlineIndex).trim();
        this.#buffer = this.#buffer.slice(newlineIndex + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as WindowsAclWorkerResponse;
            const waiter = this.#pending.get(parsed.id);
            if (waiter) {
              clearTimeout(waiter.timer);
              this.#pending.delete(parsed.id);
              this.#scheduleIdleCloseIfEmpty();
              waiter.resolve(parsed);
            }
          } catch {
            // ignore non-JSON line
          }
        }
        newlineIndex = this.#buffer.indexOf("\n");
      }
    });
    const failAll = (reason: string) => {
      if (this.#idleTimer) {
        clearTimeout(this.#idleTimer);
        this.#idleTimer = null;
      }
      for (const [id, waiter] of this.#pending) {
        clearTimeout(waiter.timer);
        this.#pending.delete(id);
        waiter.reject(new Error(reason));
      }
      if (this.#child === child) {
        this.#child = null;
      }
    };
    child.on("error", () => failAll("Windows ACL helper could not be started."));
    child.on("exit", () => failAll("Windows ACL helper exited unexpectedly."));
    this.#child = child;
    this.#setPipeHandlesReferenced(false);
    return child;
  }

  request(op: "set" | "probe" | "reparse", targetPath: string): Promise<WindowsAclWorkerResponse> {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const child = this.#ensureChild();
    this.#setPipeHandlesReferenced(true);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          this.#scheduleIdleCloseIfEmpty();
          reject(new Error("Windows ACL helper timed out."));
        }
      }, 30_000);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      child.stdin?.write(`${JSON.stringify({ id, op, path: targetPath })}\n`, (err) => {
        if (err && this.#pending.delete(id)) {
          clearTimeout(timer);
          this.#scheduleIdleCloseIfEmpty();
          reject(err);
        }
      });
    });
  }
}

// One-shot PowerShell scripts retained for non-Windows simulated `deps.platform = "win32"` tests.
const windowsAclSetScriptOneShot = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:ARASHI_T3_RECEIPT_PATH
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$isDirectory = [System.IO.Directory]::Exists($target)
$item = if ($isDirectory) { [System.IO.DirectoryInfo]::new($target) } else { [System.IO.FileInfo]::new($target) }
$acl = $item.GetAccessControl()
$acl.SetOwner($identity)
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRuleAll($rule) }
$rights = [System.Security.AccessControl.FileSystemRights]::FullControl
$inheritance = [System.Security.AccessControl.InheritanceFlags]::None
if ($isDirectory) { $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' }
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, $rights, $inheritance, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
$acl.AddAccessRule($rule)
$item.SetAccessControl($acl)
`;

const windowsAclProbeScriptOneShot = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:ARASHI_T3_RECEIPT_PATH
$item = Get-Item -LiteralPath $target -Force
$reparse = ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
$acl = Get-Acl -LiteralPath $target
$sidType = [System.Security.Principal.SecurityIdentifier]
$access = @($acl.Access | ForEach-Object {
  @{ identity = $_.IdentityReference.Translate($sidType).Value; type = $_.AccessControlType.ToString() }
})
@{
  owner = $acl.GetOwner($sidType).Value
  currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  protected = $acl.AreAccessRulesProtected
  reparse = $reparse
  access = $access
} | ConvertTo-Json -Compress -Depth 3
`;

const runWindowsPowerShellOneShot = async (script: string, targetPath: string): Promise<string> => {
  const env = nativeChildEnvironment({ ARASHI_T3_RECEIPT_PATH: targetPath }, "win32");
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { env, encoding: "utf8" },
  );
  return stdout;
};

let sharedWindowsAclWorker: WindowsAclWorker | null = null;
const getWindowsAclWorker = (): WindowsAclWorker => {
  sharedWindowsAclWorker ??= new WindowsAclWorker();
  return sharedWindowsAclWorker;
};

export const closeWindowsAclWorker = (): void => {
  sharedWindowsAclWorker?.close();
  sharedWindowsAclWorker = null;
};

export const defaultSetWindowsOwnerOnly = async (targetPath: string): Promise<void> => {
  if (process.platform !== "win32") {
    await runWindowsPowerShellOneShot(windowsAclSetScriptOneShot, targetPath);
    return;
  }
  const res = await getWindowsAclWorker().request("set", targetPath);
  if (!res.ok) {
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      "Failed to apply owner-only Windows ACL to receipt storage.",
    );
  }
};

export const defaultAssertWindowsOwnerOnly = async (targetPath: string): Promise<boolean> => {
  try {
    const parsed: WindowsAclWorkerResponse =
      process.platform !== "win32"
        ? {
            id: 0,
            ok: true,
            ...(JSON.parse(
              await runWindowsPowerShellOneShot(windowsAclProbeScriptOneShot, targetPath),
            ) as Record<string, unknown>),
          }
        : await getWindowsAclWorker().request("probe", targetPath);
    if (!parsed.ok) return false;
    const accessList = Array.isArray(parsed.access)
      ? parsed.access
      : parsed.access && typeof parsed.access === "object"
        ? [parsed.access]
        : [];
    return (
      parsed.reparse === false &&
      parsed.protected === true &&
      typeof parsed.owner === "string" &&
      parsed.owner === parsed.currentUser &&
      accessList.length > 0 &&
      accessList.every(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          (entry as Record<string, unknown>).identity === parsed.currentUser &&
          (entry as Record<string, unknown>).type === "Allow",
      )
    );
  } catch {
    return false;
  }
};

const defaultAssertWindowsNotReparsePoint = async (targetPath: string): Promise<boolean> => {
  try {
    const parsed = await getWindowsAclWorker().request("reparse", targetPath);
    return parsed.ok && parsed.reparse === false;
  } catch {
    return false;
  }
};

export const defaultSyncDirectory = async (dirPath: string): Promise<void> => {
  if (process.platform === "win32") return;
  const handle = await open(dirPath, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const effectivePosixUid = (deps: T3LockStorageDeps): number | null => {
  if (deps.getEffectiveUid) return deps.getEffectiveUid();
  return typeof process.geteuid === "function" ? process.geteuid() : null;
};

export const assertSafePlainEntry = async (
  targetPath: string,
  expectedKind: "file" | "directory",
  ownerOnly: boolean,
  deps: T3LockStorageDeps = {},
): Promise<{ exists: false } | { exists: true; identity: string; dev: bigint; ino: bigint }> => {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(targetPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      "Receipt storage metadata could not be verified. Preserve storage before retrying.",
    );
  }

  const wrongKind = expectedKind === "directory" ? !info.isDirectory() : !info.isFile();
  if (info.isSymbolicLink() || wrongKind) {
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      "Receipt storage has unsafe protection or entries. Back up and reconcile this exact checkout before retrying.",
    );
  }

  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    if (deps.assertWindowsNotReparsePoint) {
      const notReparse = await deps.assertWindowsNotReparsePoint(targetPath).catch(() => false);
      if (!notReparse) {
        throw new T3HandoffError(
          "T3_RECEIPT_UNSAFE",
          "Receipt storage traverses a symbolic link or Windows reparse point.",
        );
      }
    } else if (!ownerOnly && process.platform === "win32") {
      const notReparse = await defaultAssertWindowsNotReparsePoint(targetPath);
      if (!notReparse) {
        throw new T3HandoffError(
          "T3_RECEIPT_UNSAFE",
          "Receipt storage traverses a symbolic link or Windows reparse point.",
        );
      }
    }
    if (ownerOnly) {
      const ok = await (deps.assertWindowsOwnerOnly ?? defaultAssertWindowsOwnerOnly)(
        targetPath,
      ).catch(() => false);
      if (!ok) {
        throw new T3HandoffError(
          "T3_RECEIPT_UNSAFE",
          "Receipt storage has unsafe protection or entries. Back up and reconcile this exact checkout before retrying.",
        );
      }
    }
  } else if (ownerOnly) {
    const mode = Number(info.mode);
    const expectedUid = effectivePosixUid(deps);
    if ((mode & 0o077) !== 0 || (expectedUid !== null && Number(info.uid) !== expectedUid)) {
      throw new T3HandoffError(
        "T3_RECEIPT_UNSAFE",
        "Receipt storage has unsafe protection or entries. Back up and reconcile this exact checkout before retrying.",
      );
    }
  }

  return {
    exists: true,
    identity: `${info.dev.toString()}:${info.ino.toString()}`,
    dev: info.dev,
    ino: info.ino,
  };
};

export const assertSameDevice = async (dirA: string, dirB: string): Promise<void> => {
  const [statA, statB] = await Promise.all([
    stat(dirA, { bigint: true }),
    stat(dirB, { bigint: true }),
  ]);
  if (statA.dev !== statB.dev) {
    throw new T3HandoffError(
      "T3_LOCK_UNSUPPORTED",
      "T3 coordination/staging storage is on a different filesystem mount from receipt storage.",
    );
  }
};

export const ensureSafeDirectory = async (
  directory: string,
  deps: T3LockStorageDeps = {},
): Promise<void> => {
  // Verify existing directory safety BEFORE creating or repairing permissions!
  const existing = await assertSafePlainEntry(directory, "directory", true, deps);
  if (existing.exists) {
    return;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    await (deps.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(directory);
  } else {
    await chmod(directory, 0o700);
    await (deps.syncDirectory ?? defaultSyncDirectory)(dirname(directory));
  }
  const verified = await assertSafePlainEntry(directory, "directory", true, deps);
  if (!verified.exists) {
    throw new T3HandoffError("T3_RECEIPT_UNSAFE", "Receipt directory disappeared after creation.");
  }
};

export const validateSidecarDirectoriesIfPresent = async (
  receiptPath: string,
  deps: T3LockStorageDeps = {},
): Promise<void> => {
  const receiptDir = dirname(receiptPath);
  const coordDir = t3CoordDirectory(receiptPath);
  const stagingDir = t3StagingDirectory(receiptPath);
  const receiptDirInfo = await assertSafePlainEntry(receiptDir, "directory", true, deps);
  const coordDirInfo = await assertSafePlainEntry(coordDir, "directory", true, deps);
  const stagingDirInfo = await assertSafePlainEntry(stagingDir, "directory", true, deps);
  if (receiptDirInfo.exists && coordDirInfo.exists && coordDirInfo.dev !== receiptDirInfo.dev) {
    throw new T3HandoffError(
      "T3_LOCK_UNSUPPORTED",
      "T3 coordination directory is on a different filesystem mount from receipt storage.",
    );
  }
  if (receiptDirInfo.exists && stagingDirInfo.exists && stagingDirInfo.dev !== receiptDirInfo.dev) {
    throw new T3HandoffError(
      "T3_LOCK_UNSUPPORTED",
      "T3 staging directory is on a different filesystem mount from receipt storage.",
    );
  }
};

export const ensureSafeSidecarDirectories = async (
  receiptPath: string,
  deps: T3LockStorageDeps = {},
): Promise<{ receiptDir: string; coordDir: string; stagingDir: string }> => {
  const receiptDir = dirname(receiptPath);
  const coordDir = t3CoordDirectory(receiptPath);
  const stagingDir = t3StagingDirectory(receiptPath);
  await validateSidecarDirectoriesIfPresent(receiptPath, deps);
  await ensureSafeDirectory(receiptDir, deps);
  await ensureSafeDirectory(coordDir, deps);
  await ensureSafeDirectory(stagingDir, deps);
  await assertSameDevice(receiptDir, coordDir);
  await assertSameDevice(receiptDir, stagingDir);
  return { receiptDir, coordDir, stagingDir };
};

// ============================================================================
// Layer 1: Native OS Kernel Coordination Lock (Bun FFI + Node.js Bun bridge)
// ============================================================================

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const POSIX_EWOULDBLOCK = new Set([11, 35]); // Linux EAGAIN=11, macOS EAGAIN=35
const POSIX_UNSUPPORTED = new Set([37, 38, 45, 77, 78, 95]); // ENOLCK, ENOSYS, EOPNOTSUPP

const WIN_GENERIC_READ = 0x8000_0000;
const WIN_GENERIC_WRITE = 0x4000_0000;
const WIN_FILE_SHARE_READ = 0x0000_0001;
const WIN_FILE_SHARE_WRITE = 0x0000_0002;
const WIN_OPEN_EXISTING = 3;
const WIN_OPEN_ALWAYS = 4;
const WIN_FILE_ATTRIBUTE_NORMAL = 0x80;
const WIN_ERROR_FILE_NOT_FOUND = 2;
const WIN_ERROR_PATH_NOT_FOUND = 3;
const WIN_ERROR_SHARING_VIOLATION = 32;
const WIN_ERROR_LOCK_VIOLATION = 33;
const WIN_INVALID_HANDLE = -1n;

const openFlagsNoFollowCloexec = (write: boolean, create: boolean): number => {
  let flags = write ? fsConstants.O_RDWR : fsConstants.O_RDONLY;
  if (create) flags |= fsConstants.O_CREAT;
  const raw = fsConstants as Record<string, unknown>;
  if (typeof raw.O_NOFOLLOW === "number") flags |= raw.O_NOFOLLOW;
  if (typeof raw.O_CLOEXEC === "number") flags |= raw.O_CLOEXEC;
  return flags;
};

interface BunFlockBindings {
  flock: (fd: number, op: number) => number;
  getErrno: () => number;
}

interface BunWin32LockBindings {
  createFileW: (
    pathPtr: unknown,
    desiredAccess: number,
    shareMode: number,
    securityAttributes: unknown,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: unknown,
  ) => bigint;
  closeHandle: (handle: bigint) => boolean;
  getLastError: () => number;
  ptr: (buf: Uint8Array) => unknown;
}

let bunPosixBindings: Promise<BunFlockBindings | null> | null = null;
let bunWin32Bindings: Promise<BunWin32LockBindings | null> | null = null;

const loadBunPosixFlock = async (): Promise<BunFlockBindings | null> => {
  if (typeof (globalThis as Record<string, unknown>).Bun === "undefined") return null;
  if (!bunPosixBindings) {
    bunPosixBindings = import("bun:ffi")
      .then((ffi) => {
        const isDarwin = process.platform === "darwin";
        const libName = isDarwin ? "libSystem.B.dylib" : "libc.so.6";
        const errSymbol = isDarwin ? "__error" : "__errno_location";
        const lib = ffi.dlopen(libName, {
          flock: { args: [ffi.FFIType.i32, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
          [errSymbol]: { args: [], returns: ffi.FFIType.ptr },
        });
        const flockFn = lib.symbols.flock as (fd: number, op: number) => number;
        const errnoFn = lib.symbols[errSymbol] as () => number | bigint;
        return {
          flock: flockFn,
          getErrno: () => ffi.read.i32(errnoFn(), 0),
        };
      })
      .catch(() => null);
  }
  return bunPosixBindings;
};

const loadBunWin32Lock = async (): Promise<BunWin32LockBindings | null> => {
  if (typeof (globalThis as Record<string, unknown>).Bun === "undefined") return null;
  if (!bunWin32Bindings) {
    bunWin32Bindings = import("bun:ffi")
      .then((ffi) => {
        const lib = ffi.dlopen("kernel32.dll", {
          CreateFileW: {
            args: [
              ffi.FFIType.ptr,
              ffi.FFIType.u32,
              ffi.FFIType.u32,
              ffi.FFIType.ptr,
              ffi.FFIType.u32,
              ffi.FFIType.u32,
              ffi.FFIType.ptr,
            ],
            returns: ffi.FFIType.i64,
          },
          CloseHandle: { args: [ffi.FFIType.i64], returns: ffi.FFIType.bool },
          GetLastError: { args: [], returns: ffi.FFIType.u32 },
        });
        return {
          createFileW: lib.symbols.CreateFileW as BunWin32LockBindings["createFileW"],
          closeHandle: lib.symbols.CloseHandle as BunWin32LockBindings["closeHandle"],
          getLastError: lib.symbols.GetLastError as BunWin32LockBindings["getLastError"],
          ptr: (buf: Uint8Array) => ffi.ptr(buf),
        };
      })
      .catch(() => null);
  }
  return bunWin32Bindings;
};

const encodeUtf16Z = (value: string): Uint8Array => {
  const buf = Buffer.from(`${value}\0`, "utf16le");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
};

// Minimal Bun FFI worker script used ONLY when running under Node.js (e.g. Vitest).
// In compiled Bun binaries, `typeof Bun !== "undefined"` runs FFI directly in-process.
const NODE_BUN_LOCK_HELPER_SCRIPT = `
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { openSync, closeSync, fchmodSync, fstatSync, constants } from "node:fs";
import { createInterface } from "node:readline";

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
const POSIX_EWOULDBLOCK = new Set([11, 35]);
const POSIX_UNSUPPORTED = new Set([37, 38, 45, 77, 78, 95]);
const isWin = process.platform === "win32";
const isDarwin = process.platform === "darwin";

let posixLib = null;
let winLib = null;
if (isWin) {
  winLib = dlopen("kernel32.dll", {
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i64 },
    CloseHandle: { args: [FFIType.i64], returns: FFIType.bool },
    GetLastError: { args: [], returns: FFIType.u32 },
  });
} else {
  const errSym = isDarwin ? "__error" : "__errno_location";
  posixLib = dlopen(isDarwin ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    [errSym]: { args: [], returns: FFIType.ptr },
  });
  posixLib._getErrno = () => read.i32(posixLib.symbols[errSym](), 0);
}

const held = new Map();
let nextId = 1;

const utf16z = (s) => {
  const b = Buffer.from(s + "\\0", "utf16le");
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const reply = (payload) => process.stdout.write(JSON.stringify({ id: req.id, ...payload }) + "\\n");
  try {
    if (req.op === "acquire") {
      if (isWin) {
        const p = utf16z(req.path);
        const h = winLib.symbols.CreateFileW(ptr(p), 0xc0000000, 0, null, 4, 0x80, null);
        if (h === -1n) {
          const err = winLib.symbols.GetLastError();
          if (err === 32 || err === 33) return reply({ ok: false, code: "LOCKED" });
          return reply({ ok: false, code: "UNSUPPORTED", errno: err });
        }
        const hid = String(nextId++);
        held.set(hid, { winHandle: h });
        return reply({ ok: true, handleId: hid });
      }
      let flags = constants.O_RDWR | constants.O_CREAT;
      if (typeof constants.O_NOFOLLOW === "number") flags |= constants.O_NOFOLLOW;
      if (typeof constants.O_CLOEXEC === "number") flags |= constants.O_CLOEXEC;
      const fd = openSync(req.path, flags, 0o600);
      try {
        try { fchmodSync(fd, 0o600); } catch {}
        const st = fstatSync(fd);
        if (!st.isFile() || (st.mode & 0o077) !== 0 || (typeof process.geteuid === "function" && st.uid !== process.geteuid())) {
          closeSync(fd);
          return reply({ ok: false, code: "UNSAFE" });
        }
        const rc = posixLib.symbols.flock(fd, LOCK_EX | LOCK_NB);
        if (rc !== 0) {
          const err = posixLib._getErrno();
          closeSync(fd);
          if (POSIX_EWOULDBLOCK.has(err)) return reply({ ok: false, code: "LOCKED" });
          return reply({ ok: false, code: POSIX_UNSUPPORTED.has(err) ? "UNSUPPORTED" : "ERROR", errno: err });
        }
      } catch (e) {
        try { closeSync(fd); } catch {}
        return reply({ ok: false, code: "ERROR", message: String(e) });
      }
      const hid = String(nextId++);
      held.set(hid, { fd });
      return reply({ ok: true, handleId: hid });
    }
    if (req.op === "release") {
      const entry = held.get(req.handleId);
      held.delete(req.handleId);
      if (entry) {
        if (isWin) {
          const closed = winLib.symbols.CloseHandle(entry.winHandle);
          if (!closed) {
            return reply({ ok: false, code: "CLOSE_FAILED", errno: winLib.symbols.GetLastError() });
          }
        } else {
          try { posixLib.symbols.flock(entry.fd, LOCK_UN); } catch {}
          try { closeSync(entry.fd); } catch {}
        }
      }
      return reply({ ok: true });
    }
    if (req.op === "probe") {
      if (isWin) {
        const p = utf16z(req.path);
        const h = winLib.symbols.CreateFileW(ptr(p), 0x80000000, 3, null, 3, 0x80, null);
        if (h === -1n) {
          const err = winLib.symbols.GetLastError();
          if (err === 2 || err === 3) return reply({ ok: true, held: false });
          if (err === 32 || err === 33) return reply({ ok: true, held: true });
          return reply({ ok: false, code: "UNSUPPORTED", errno: err });
        }
        const closed = winLib.symbols.CloseHandle(h);
        if (!closed) {
          return reply({ ok: false, code: "CLOSE_FAILED", errno: winLib.symbols.GetLastError() });
        }
        return reply({ ok: true, held: false });
      }
      let flags = constants.O_RDONLY;
      if (typeof constants.O_NOFOLLOW === "number") flags |= constants.O_NOFOLLOW;
      if (typeof constants.O_CLOEXEC === "number") flags |= constants.O_CLOEXEC;
      let fd;
      try { fd = openSync(req.path, flags); } catch (e) {
        if (e && e.code === "ENOENT") return reply({ ok: true, held: false });
        if (e && e.code === "ELOOP") return reply({ ok: false, code: "UNSAFE" });
        return reply({ ok: false, code: "ERROR", message: String(e) });
      }
      try {
        const rc = posixLib.symbols.flock(fd, LOCK_SH | LOCK_NB);
        if (rc === 0) {
          posixLib.symbols.flock(fd, LOCK_UN);
          return reply({ ok: true, held: false });
        }
        const err = posixLib._getErrno();
        if (POSIX_EWOULDBLOCK.has(err)) return reply({ ok: true, held: true });
        return reply({ ok: false, code: POSIX_UNSUPPORTED.has(err) ? "UNSUPPORTED" : "ERROR", errno: err });
      } finally {
        try { closeSync(fd); } catch {}
      }
    }
  } catch (e) {
    reply({ ok: false, code: "ERROR", message: String(e) });
  }
});
`;

interface NodeBridgeResponse {
  id: number;
  ok: boolean;
  handleId?: string;
  held?: boolean;
  code?: string;
  errno?: number;
  message?: string;
}

class NodeBunLockBridge {
  #child: ChildProcess | null = null;
  #buffer = "";
  #nextId = 1;
  #pending = new Map<
    number,
    { resolve: (res: NodeBridgeResponse) => void; reject: (err: Error) => void }
  >();

  #ensureChild(): ChildProcess {
    if (this.#child && this.#child.exitCode === null && !this.#child.killed) {
      return this.#child;
    }
    const child = spawn("bun", ["-e", NODE_BUN_LOCK_HELPER_SCRIPT], {
      cwd: tmpdir(),
      env: nativeChildEnvironment(),
      stdio: ["pipe", "pipe", "ignore"],
    });
    // Allow Node test runner to exit cleanly when idle; stdin EOF kills helper automatically.
    child.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let newlineIndex = this.#buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = this.#buffer.slice(0, newlineIndex).trim();
        this.#buffer = this.#buffer.slice(newlineIndex + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as NodeBridgeResponse;
            const waiter = this.#pending.get(parsed.id);
            if (waiter) {
              this.#pending.delete(parsed.id);
              waiter.resolve(parsed);
            }
          } catch {
            // ignore malformed line
          }
        }
        newlineIndex = this.#buffer.indexOf("\n");
      }
    });
    const failAll = (reason: string) => {
      for (const [id, waiter] of this.#pending) {
        this.#pending.delete(id);
        waiter.reject(new T3HandoffError("T3_LOCK_UNSUPPORTED", reason));
      }
      if (this.#child === child) {
        this.#child = null;
      }
    };
    child.on("error", () => failAll("Kernel lock helper (bun) could not be started."));
    child.on("exit", () => failAll("Kernel lock helper exited unexpectedly."));
    this.#child = child;
    return child;
  }

  request(payload: Record<string, unknown>): Promise<NodeBridgeResponse> {
    const child = this.#ensureChild();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      child.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`, (err) => {
        if (err) {
          this.#pending.delete(id);
          reject(new T3HandoffError("T3_LOCK_UNSUPPORTED", "Unable to reach kernel lock helper."));
        }
      });
    });
  }
}

let sharedNodeBridge: NodeBunLockBridge | null = null;
const getNodeBridge = (): NodeBunLockBridge => {
  sharedNodeBridge ??= new NodeBunLockBridge();
  return sharedNodeBridge;
};

export const createDefaultKernelLockAdapter = (
  deps: T3LockStorageDeps = {},
): T3KernelLockAdapter => {
  // Always use the real host OS for kernel FFI bindings, even when unit tests
  // simulate another `deps.platform` for ACL/permission logic.
  const hostPlatform = process.platform;
  const inBun = typeof (globalThis as Record<string, unknown>).Bun !== "undefined";

  return {
    acquireExclusive: async (coordPath: string): Promise<T3KernelLockHandle> => {
      if (inBun) {
        if (hostPlatform === "win32") {
          const win = await loadBunWin32Lock();
          if (!win) {
            throw new T3HandoffError(
              "T3_LOCK_UNSUPPORTED",
              "Unable to initialize Windows kernel coordination locking.",
            );
          }
          const pathBuf = encodeUtf16Z(coordPath);
          const handle = win.createFileW(
            win.ptr(pathBuf),
            (WIN_GENERIC_READ | WIN_GENERIC_WRITE) >>> 0,
            0,
            null,
            WIN_OPEN_ALWAYS,
            WIN_FILE_ATTRIBUTE_NORMAL,
            null,
          );
          if (handle === WIN_INVALID_HANDLE) {
            const err = win.getLastError();
            if (err === WIN_ERROR_SHARING_VIOLATION || err === WIN_ERROR_LOCK_VIOLATION) {
              throw new T3HandoffError(
                "T3_HANDOFF_LOCKED",
                "Another T3 handoff owns this exact workspace; reconcile its receipt before retrying.",
              );
            }
            throw new T3HandoffError(
              "T3_LOCK_UNSUPPORTED",
              "Kernel coordination lock could not be acquired on Windows.",
            );
          }
          let released = false;
          return {
            release: async () => {
              if (released) return;
              released = true;
              const ok = win.closeHandle(handle);
              if (!ok) {
                throw new T3HandoffError(
                  "T3_LOCK_CLEANUP_FAILED",
                  "Failed to close Windows kernel coordination lock handle.",
                  { lockCleanupFailed: true },
                );
              }
            },
          };
        }

        const posix = await loadBunPosixFlock();
        if (!posix) {
          throw new T3HandoffError(
            "T3_LOCK_UNSUPPORTED",
            "Unable to initialize POSIX kernel coordination locking.",
          );
        }
        let handle: FileHandle;
        try {
          handle = await open(coordPath, openFlagsNoFollowCloexec(true, true), 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ELOOP") {
            throw new T3HandoffError(
              "T3_RECEIPT_UNSAFE",
              "Coordination lock file is a symbolic link.",
            );
          }
          throw error;
        }
        try {
          await handle.chmod(0o600);
          const st = await handle.stat({ bigint: true });
          const expectedUid = effectivePosixUid(deps);
          if (
            !st.isFile() ||
            (Number(st.mode) & 0o077) !== 0 ||
            (expectedUid !== null && Number(st.uid) !== expectedUid)
          ) {
            throw new T3HandoffError(
              "T3_RECEIPT_UNSAFE",
              "Coordination lock file has unsafe ownership or permissions.",
            );
          }
          const rc = posix.flock(handle.fd, LOCK_EX | LOCK_NB);
          if (rc !== 0) {
            const err = posix.getErrno();
            if (POSIX_EWOULDBLOCK.has(err)) {
              throw new T3HandoffError(
                "T3_HANDOFF_LOCKED",
                "Another T3 handoff owns this exact workspace; reconcile its receipt before retrying.",
              );
            }
            throw new T3HandoffError(
              POSIX_UNSUPPORTED.has(err) ? "T3_LOCK_UNSUPPORTED" : "T3_LOCK_UNSUPPORTED",
              "Kernel coordination locking is unsupported on this filesystem.",
            );
          }
        } catch (error) {
          await handle.close().catch(() => undefined);
          throw error;
        }
        let released = false;
        return {
          release: async () => {
            if (released) return;
            released = true;
            try {
              posix.flock(handle.fd, LOCK_UN);
            } finally {
              await handle.close();
            }
          },
        };
      }

      // Node.js path (Vitest): bridge to real OS flock / CreateFileW via persistent Bun FFI helper.
      const res = await getNodeBridge().request({ op: "acquire", path: coordPath });
      if (!res.ok) {
        if (res.code === "LOCKED") {
          throw new T3HandoffError(
            "T3_HANDOFF_LOCKED",
            "Another T3 handoff owns this exact workspace; reconcile its receipt before retrying.",
          );
        }
        if (res.code === "UNSAFE") {
          throw new T3HandoffError(
            "T3_RECEIPT_UNSAFE",
            "Coordination lock file has unsafe ownership or permissions.",
          );
        }
        throw new T3HandoffError(
          "T3_LOCK_UNSUPPORTED",
          "Kernel coordination locking is unsupported on this host or filesystem.",
        );
      }
      const handleId = res.handleId!;
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          const relRes = await getNodeBridge().request({ op: "release", handleId });
          if (!relRes.ok) {
            throw new T3HandoffError(
              "T3_LOCK_CLEANUP_FAILED",
              "Failed to release kernel coordination lock handle.",
              { lockCleanupFailed: true },
            );
          }
        },
      };
    },

    probeHeld: async (coordPath: string): Promise<boolean> => {
      if (inBun) {
        if (hostPlatform === "win32") {
          const win = await loadBunWin32Lock();
          if (!win) {
            throw new T3HandoffError(
              "T3_LOCK_UNSUPPORTED",
              "Unable to initialize Windows kernel coordination lock probe.",
            );
          }
          const pathBuf = encodeUtf16Z(coordPath);
          const handle = win.createFileW(
            win.ptr(pathBuf),
            WIN_GENERIC_READ >>> 0,
            (WIN_FILE_SHARE_READ | WIN_FILE_SHARE_WRITE) >>> 0,
            null,
            WIN_OPEN_EXISTING,
            WIN_FILE_ATTRIBUTE_NORMAL,
            null,
          );
          if (handle === WIN_INVALID_HANDLE) {
            const err = win.getLastError();
            if (err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND) return false;
            if (err === WIN_ERROR_SHARING_VIOLATION || err === WIN_ERROR_LOCK_VIOLATION)
              return true;
            throw new T3HandoffError(
              "T3_LOCK_UNSUPPORTED",
              "Kernel coordination lock probe failed on Windows.",
            );
          }
          const ok = win.closeHandle(handle);
          if (!ok) {
            throw new T3HandoffError(
              "T3_LOCK_CLEANUP_FAILED",
              "Failed to close Windows kernel coordination lock probe handle.",
              { lockCleanupFailed: true },
            );
          }
          return false;
        }

        const posix = await loadBunPosixFlock();
        if (!posix) {
          throw new T3HandoffError(
            "T3_LOCK_UNSUPPORTED",
            "Unable to initialize POSIX kernel coordination lock probe.",
          );
        }
        let handle: FileHandle;
        try {
          handle = await open(coordPath, openFlagsNoFollowCloexec(false, false));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") return false;
          if (code === "ELOOP") {
            throw new T3HandoffError(
              "T3_RECEIPT_UNSAFE",
              "Coordination lock file is a symbolic link.",
            );
          }
          throw error;
        }
        try {
          const rc = posix.flock(handle.fd, LOCK_SH | LOCK_NB);
          if (rc === 0) {
            posix.flock(handle.fd, LOCK_UN);
            return false;
          }
          const err = posix.getErrno();
          if (POSIX_EWOULDBLOCK.has(err)) return true;
          throw new T3HandoffError(
            "T3_LOCK_UNSUPPORTED",
            "Kernel coordination locking is unsupported on this filesystem.",
          );
        } finally {
          await handle.close();
        }
      }

      const res = await getNodeBridge().request({ op: "probe", path: coordPath });
      if (!res.ok) {
        if (res.code === "UNSAFE") {
          throw new T3HandoffError(
            "T3_RECEIPT_UNSAFE",
            "Coordination lock file is unsafe or a symbolic link.",
          );
        }
        if (res.code === "CLOSE_FAILED") {
          throw new T3HandoffError(
            "T3_LOCK_CLEANUP_FAILED",
            "Failed to close kernel coordination lock probe handle.",
            { lockCleanupFailed: true },
          );
        }
        throw new T3HandoffError(
          "T3_LOCK_UNSUPPORTED",
          "Kernel coordination lock probe is unsupported on this host or filesystem.",
        );
      }
      return res.held === true;
    },
  };
};

// ============================================================================
// Streaming Digest & Bounded Safe Read (O(1) memory for oversized files)
// ============================================================================

export interface BoundedFileRead {
  identity: string;
  size: number;
  digest: string;
  oversized: boolean;
  bytes: Buffer | null;
}

export const readPlainFileBounded = async (
  filePath: string,
  maxParseBytes: number,
  ownerOnly: boolean,
  deps: T3LockStorageDeps = {},
): Promise<BoundedFileRead | null> => {
  const preCheck = await assertSafePlainEntry(filePath, "file", ownerOnly, deps);
  if (!preCheck.exists) return null;

  let handle: FileHandle;
  try {
    handle = await open(filePath, openFlagsNoFollowCloexec(false, false));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new T3HandoffError("T3_RECEIPT_UNSAFE", "Target file is a symbolic link.");
    }
    throw error;
  }

  try {
    const info = await handle.stat({ bigint: true });
    const identity = `${info.dev.toString()}:${info.ino.toString()}`;
    if (!info.isFile() || identity !== preCheck.identity) {
      throw new T3HandoffError(
        "T3_RECEIPT_UNSAFE",
        "Target file identity changed while opening it.",
      );
    }
    const platform = deps.platform ?? process.platform;
    if (platform !== "win32" && ownerOnly) {
      const expectedUid = effectivePosixUid(deps);
      if (
        (Number(info.mode) & 0o077) !== 0 ||
        (expectedUid !== null && Number(info.uid) !== expectedUid)
      ) {
        throw new T3HandoffError(
          "T3_RECEIPT_UNSAFE",
          "Target file does not have owner-only protection.",
        );
      }
    }

    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(16 * 1024);
    const collected: Buffer[] = [];
    let totalSize = 0;
    let oversized = false;
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      totalSize += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      hash.update(slice);
      if (!oversized) {
        if (totalSize > maxParseBytes) {
          oversized = true;
          collected.length = 0;
        } else {
          collected.push(Buffer.from(slice));
        }
      }
    }
    return {
      identity,
      size: totalSize,
      digest: hash.digest("hex"),
      oversized,
      bytes: oversized ? null : Buffer.concat(collected),
    };
  } finally {
    await handle.close();
  }
};

// ============================================================================
// Atomic Checkout Generation Store (<checkoutHash>.gen.json)
// ============================================================================

export const readCheckoutGeneration = async (
  receiptPath: string,
  deps: T3LockStorageDeps = {},
): Promise<number> => {
  await validateSidecarDirectoriesIfPresent(receiptPath, deps);
  const genPath = t3GenerationPath(receiptPath);
  const file = await readPlainFileBounded(genPath, MAX_GENERATION_PARSE_BYTES, true, deps);
  if (!file) return 0;
  if (file.oversized || !file.bytes) {
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      "Checkout generation metadata is oversized or corrupt.",
    );
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new T3HandoffError("T3_RECEIPT_UNSAFE", "Checkout generation metadata is corrupt.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new T3HandoffError("T3_RECEIPT_UNSAFE", "Checkout generation metadata is invalid.");
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length !== 2 ||
    obj.version !== 1 ||
    typeof obj.generation !== "number" ||
    !Number.isSafeInteger(obj.generation) ||
    obj.generation < 0
  ) {
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      "Checkout generation metadata has invalid schema.",
    );
  }
  return obj.generation;
};

/** Must only be called while holding Layer 1 (`<checkoutHash>.coord`). */
export const incrementCheckoutGeneration = async (
  receiptPath: string,
  deps: T3LockStorageDeps = {},
): Promise<number> => {
  const { coordDir, stagingDir } = await ensureSafeSidecarDirectories(receiptPath, deps);
  const current = await readCheckoutGeneration(receiptPath, deps);
  const next = current + 1;
  const stagedPath = join(stagingDir, `.${randomUUID()}.gen.tmp`);
  const payload = `${JSON.stringify({ version: 1, generation: next })}\n`;
  const platform = deps.platform ?? process.platform;
  const handle = await open(stagedPath, "wx", 0o600);
  try {
    await handle.writeFile(payload, "utf8");
    if (platform !== "win32") {
      await handle.chmod(0o600);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (platform === "win32") {
      await (deps.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(stagedPath);
    }
    await rename(stagedPath, t3GenerationPath(receiptPath));
    if (platform !== "win32") {
      await (deps.syncDirectory ?? defaultSyncDirectory)(coordDir);
    }
  } catch (error) {
    await rm(stagedPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return next;
};

// ============================================================================
// Layer 2 Lock Owner Metadata Schema, Inspection, Acquisition, & Release
// ============================================================================

const LOCK_OWNER_KEYS = [
  "version",
  "lockId",
  "pid",
  "processStartTime",
  "hostId",
  "bootId",
  "command",
  "intentId",
  "checkoutHash",
  "createdAt",
] as const;

export const parseLockOwnerRecord = (
  bytes: Buffer,
  expectedCheckoutHash: string,
): T3LockOwnerRecord | null => {
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== LOCK_OWNER_KEYS.length || !LOCK_OWNER_KEYS.every((k) => k in obj)) {
    return null;
  }
  if (obj.version !== 1) return null;
  if (typeof obj.lockId !== "string" || !UUID_V4_RE.test(obj.lockId)) return null;
  if (
    typeof obj.pid !== "number" ||
    !Number.isInteger(obj.pid) ||
    obj.pid < 1 ||
    obj.pid > 0x7fff_ffff
  ) {
    return null;
  }
  if (obj.processStartTime !== null && !isValidProcessStartTime(obj.processStartTime)) return null;
  if (typeof obj.hostId !== "string" || !SHA256_HEX_RE.test(obj.hostId)) return null;
  if (obj.bootId !== null && (typeof obj.bootId !== "string" || !SHA256_HEX_RE.test(obj.bootId))) {
    return null;
  }
  if (obj.command !== "create" && obj.command !== "switch" && obj.command !== "reset") return null;
  if (
    obj.intentId !== null &&
    (typeof obj.intentId !== "string" || !SWITCH_INTENT_RE.test(obj.intentId))
  ) {
    return null;
  }
  if (obj.checkoutHash !== expectedCheckoutHash) return null;
  if (typeof obj.createdAt !== "string" || !ISO_UTC_RE.test(obj.createdAt)) return null;

  return {
    version: 1,
    lockId: obj.lockId,
    pid: obj.pid,
    processStartTime: obj.processStartTime,
    hostId: obj.hostId,
    bootId: obj.bootId,
    command: obj.command,
    intentId: obj.intentId,
    checkoutHash: obj.checkoutHash,
    createdAt: obj.createdAt,
  };
};

export const inspectLockState = async (
  receiptPath: string,
  deps: T3LockStorageDeps = {},
  options: { skipKernelProbe?: boolean } = {},
): Promise<InspectedLockInfo> => {
  await validateSidecarDirectoriesIfPresent(receiptPath, deps);
  const checkoutHash = t3CheckoutHashFromReceiptPath(receiptPath);
  const coordPath = t3CoordLockPath(receiptPath);
  const lockPath = t3VisibleLockPath(receiptPath);

  // Validate existing coord file safety before probing.
  const coordEntry = await assertSafePlainEntry(coordPath, "file", true, deps);
  let kernelLockHeld = false;
  if (!options.skipKernelProbe && coordEntry.exists) {
    const adapter = deps.kernelLock ?? createDefaultKernelLockAdapter(deps);
    kernelLockHeld = await adapter.probeHeld(coordPath);
  }

  const file = await readPlainFileBounded(lockPath, MAX_LOCK_PARSE_BYTES, true, deps);

  if (kernelLockHeld) {
    let publicOwner: PublicLockOwner | null = null;
    let parsedLockId: string | null = null;
    if (file && !file.oversized && file.bytes && file.size > 0) {
      const record = parseLockOwnerRecord(file.bytes, checkoutHash);
      if (record) {
        const host = await currentHostProvenance(deps);
        parsedLockId = record.lockId;
        publicOwner = {
          version: 1,
          lockId: record.lockId,
          pid: record.pid,
          processStartTimePresent: record.processStartTime !== null,
          sameHost: record.hostId === host.hostId,
          sameBoot:
            record.bootId !== null && host.bootId !== null ? record.bootId === host.bootId : null,
          hostId: record.hostId,
          command: record.command,
          intentId: record.intentId,
          checkoutHash: record.checkoutHash,
          createdAt: record.createdAt,
        };
      }
    }
    return {
      state: "owner-live",
      kernelLockHeld: true,
      digest: file?.digest ?? null,
      pidRecycled: false,
      owner: publicOwner,
      fileIdentity: file?.identity ?? null,
      lockId: parsedLockId,
    };
  }

  if (!file) {
    return {
      state: "absent",
      kernelLockHeld: false,
      digest: null,
      pidRecycled: false,
      owner: null,
      fileIdentity: null,
      lockId: null,
    };
  }

  if (file.size === 0) {
    return {
      state: "legacy-empty",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: null,
      fileIdentity: file.identity,
      lockId: null,
    };
  }

  if (file.oversized || !file.bytes) {
    return {
      state: "unreadable",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: null,
      fileIdentity: file.identity,
      lockId: null,
    };
  }

  const record = parseLockOwnerRecord(file.bytes, checkoutHash);
  if (!record) {
    return {
      state: "unreadable",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: null,
      fileIdentity: file.identity,
      lockId: null,
    };
  }

  const host = await currentHostProvenance(deps);
  const sameHost = record.hostId === host.hostId;
  const sameBoot =
    record.bootId !== null && host.bootId !== null ? record.bootId === host.bootId : null;
  const publicOwner: PublicLockOwner = {
    version: 1,
    lockId: record.lockId,
    pid: record.pid,
    processStartTimePresent: record.processStartTime !== null,
    sameHost,
    sameBoot,
    hostId: record.hostId,
    command: record.command,
    intentId: record.intentId,
    checkoutHash: record.checkoutHash,
    createdAt: record.createdAt,
  };

  if (!sameHost) {
    return {
      state: "foreign-host",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: publicOwner,
      fileIdentity: file.identity,
      lockId: record.lockId,
    };
  }

  if (host.platform === "linux") {
    if (record.bootId === null || host.bootId === null || !host.provenanceComplete) {
      return {
        state: "owner-unverified",
        kernelLockHeld: false,
        digest: file.digest,
        pidRecycled: false,
        owner: publicOwner,
        fileIdentity: file.identity,
        lockId: record.lockId,
      };
    }
    if (record.bootId !== host.bootId) {
      return {
        state: "owner-dead",
        kernelLockHeld: false,
        digest: file.digest,
        pidRecycled: false,
        owner: publicOwner,
        fileIdentity: file.identity,
        lockId: record.lockId,
      };
    }
  } else if (!host.provenanceComplete) {
    return {
      state: "owner-unverified",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: publicOwner,
      fileIdentity: file.identity,
      lockId: record.lockId,
    };
  }

  const alive = await probeProcessAlive(record.pid, deps);
  if (alive === "dead") {
    return {
      state: "owner-dead",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: publicOwner,
      fileIdentity: file.identity,
      lockId: record.lockId,
    };
  }
  if (alive === "unverified") {
    return {
      state: "owner-unverified",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: publicOwner,
      fileIdentity: file.identity,
      lockId: record.lockId,
    };
  }

  // PID currently exists on this host — compare unit-tagged numeric start times.
  const observedStart = await captureProcessStartTime(record.pid, deps);
  const cmp = compareProcessStartTimes(record.processStartTime, observedStart);
  if (cmp === "match") {
    return {
      state: "owner-live",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: false,
      owner: publicOwner,
      fileIdentity: file.identity,
      lockId: record.lockId,
    };
  }
  if (cmp === "mismatch") {
    return {
      state: "owner-dead",
      kernelLockHeld: false,
      digest: file.digest,
      pidRecycled: true,
      owner: publicOwner,
      fileIdentity: file.identity,
      lockId: record.lockId,
    };
  }
  return {
    state: "owner-unverified",
    kernelLockHeld: false,
    digest: file.digest,
    pidRecycled: false,
    owner: publicOwner,
    fileIdentity: file.identity,
    lockId: record.lockId,
  };
};

export interface AcquiredCheckoutLock {
  lockId: string;
  lockPath: string;
  fileIdentity: string;
  release: () => Promise<void>;
  releaseDetailed: () => Promise<{
    visibleLockReleased: boolean;
    coordLockReleased: boolean;
    dirSynced: boolean | null;
    error: unknown;
  }>;
}

const UNSUPPORTED_LINK_CODES = new Set(["ENOTSUP", "ENOSYS", "EOPNOTSUPP", "EXDEV"]);

/**
 * Shared Layer 1 acquisition helper used by both checkout handoff locks and `aw t3 reset --lock`.
 * On Windows, pre-creates and applies an owner-only protected DACL before opening with
 * `dwShareMode = 0` so `Set-Acl` never collides with `FILE_SHARE_NONE`.
 */
export const acquireCoordKernelLock = async (
  coordPath: string,
  deps: T3LockStorageDeps = {},
): Promise<T3KernelLockHandle> => {
  const platform = deps.platform ?? process.platform;
  const existingCoord = await assertSafePlainEntry(coordPath, "file", true, deps);
  if (!existingCoord.exists && platform === "win32") {
    try {
      const initHandle = await open(coordPath, "wx", 0o600);
      await initHandle.close();
      await (deps.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(coordPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await assertSafePlainEntry(coordPath, "file", true, deps);
    }
  }
  const adapter = deps.kernelLock ?? createDefaultKernelLockAdapter(deps);
  return await adapter.acquireExclusive(coordPath);
};

export const acquireTwoLayerCheckoutLock = async (
  receiptPath: string,
  context: {
    command: T3LockCommand;
    intentId: string | null;
    onAlreadyLocked?: () => Promise<never>;
  },
  deps: T3LockStorageDeps = {},
): Promise<AcquiredCheckoutLock> => {
  const { receiptDir, stagingDir } = await ensureSafeSidecarDirectories(receiptPath, deps);
  const checkoutHash = t3CheckoutHashFromReceiptPath(receiptPath);
  const coordPath = t3CoordLockPath(receiptPath);
  const lockPath = t3VisibleLockPath(receiptPath);
  const platform = deps.platform ?? process.platform;

  let coordHandle: T3KernelLockHandle;
  try {
    coordHandle = await acquireCoordKernelLock(coordPath, deps);
  } catch (error) {
    if (error instanceof T3HandoffError && error.code === "T3_HANDOFF_LOCKED") {
      if (context.onAlreadyLocked) {
        await context.onAlreadyLocked();
      }
      throw new T3HandoffError(
        "T3_HANDOFF_LOCKED",
        "Another T3 handoff owns this exact workspace; reconcile its receipt before retrying.",
        { lockPath, receiptPath },
      );
    }
    throw error;
  }

  const lockId = randomUUID();
  const stagedPath = join(stagingDir, `${lockId}.lock`);
  let stagedIdentity = "";
  try {
    const host = await currentHostProvenance(deps);
    const processStartTime = await captureProcessStartTime(process.pid, deps);
    const ownerRecord: T3LockOwnerRecord = {
      version: 1,
      lockId,
      pid: process.pid,
      processStartTime: host.provenanceComplete ? processStartTime : null,
      hostId: host.hostId,
      bootId: host.provenanceComplete ? host.bootId : null,
      command: context.command,
      intentId: context.intentId,
      checkoutHash,
      createdAt: (deps.now ?? (() => new Date()))().toISOString(),
    };
    const payload = `${JSON.stringify(ownerRecord, null, 2)}\n`;

    const handle = await open(stagedPath, "wx", 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      if (platform !== "win32") {
        await handle.chmod(0o600);
      }
      await handle.sync();
      const st = await handle.stat({ bigint: true });
      stagedIdentity = `${st.dev.toString()}:${st.ino.toString()}`;
    } finally {
      await handle.close();
    }

    if (platform === "win32") {
      await (deps.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(stagedPath);
    }

    let publishedLock = false;
    try {
      await (deps.hardLink ?? link)(stagedPath, lockPath);
      publishedLock = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") {
        if (context.onAlreadyLocked) {
          await context.onAlreadyLocked();
        }
        throw new T3HandoffError(
          "T3_HANDOFF_LOCKED",
          "Another T3 handoff owns this exact workspace; reconcile its receipt before retrying.",
          { lockPath, receiptPath },
        );
      }
      if (UNSUPPORTED_LINK_CODES.has(code)) {
        throw new T3HandoffError(
          "T3_LOCK_UNSUPPORTED",
          "Atomic hard-link lock publication is unsupported on this filesystem.",
          { lockPath, code },
        );
      }
      throw error;
    }

    try {
      if (platform === "win32") {
        // Reinforce/verify owner-only DACL on published path as well.
        await (deps.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(lockPath);
      }
      await rm(stagedPath, { force: true }).catch(() => undefined);
      if (platform !== "win32") {
        await (deps.syncDirectory ?? defaultSyncDirectory)(receiptDir);
      }
    } catch (postPublishError) {
      if (publishedLock) {
        // Owner-verified rollback under still-held Layer 1: never unlink a foreign lock,
        // and never silently swallow cleanup failure if our own lock remains on disk.
        let rollbackCleanupError: unknown = null;
        try {
          const current = await readPlainFileBounded(lockPath, MAX_LOCK_PARSE_BYTES, true, deps);
          const parsed =
            current && !current.oversized && current.bytes
              ? parseLockOwnerRecord(current.bytes, checkoutHash)
              : null;
          if (
            !current ||
            current.identity !== stagedIdentity ||
            !parsed ||
            parsed.lockId !== lockId
          ) {
            throw new T3HandoffError(
              "T3_LOCK_CLEANUP_FAILED",
              "Published T3 lock was replaced externally during acquisition rollback; refusing to unlink a foreign lock.",
              { lockPath, lockCleanupFailed: true },
            );
          }
          await (deps.removeReceiptLock ?? ((path: string) => rm(path, { force: true })))(lockPath);
        } catch (err) {
          rollbackCleanupError = err;
        }
        if (rollbackCleanupError) {
          throw new T3HandoffError(
            "T3_LOCK_CLEANUP_FAILED",
            "Failed to clean up newly published T3 lock after acquisition error.",
            { lockPath, lockCleanupFailed: true, retainedResetLockPath: lockPath },
          );
        }
      }
      throw postPublishError;
    }
  } catch (error) {
    await rm(stagedPath, { force: true }).catch(() => undefined);
    await coordHandle.release().catch(() => undefined);
    throw error;
  }

  let released = false;
  const releaseDetailed = async (): Promise<{
    visibleLockReleased: boolean;
    coordLockReleased: boolean;
    dirSynced: boolean | null;
    error: unknown;
  }> => {
    if (released) {
      return { visibleLockReleased: true, coordLockReleased: true, dirSynced: true, error: null };
    }
    released = true;
    let visibleLockReleased = false;
    let coordLockReleased = false;
    let dirSynced: boolean | null = null;
    let releaseError: unknown = null;
    try {
      // Verify identity AND lockId while STILL holding Layer 1!
      const current = await readPlainFileBounded(lockPath, MAX_LOCK_PARSE_BYTES, true, deps);
      if (!current || current.identity !== stagedIdentity || current.oversized || !current.bytes) {
        throw new T3HandoffError(
          "T3_LOCK_CLEANUP_FAILED",
          "T3 receipt lock was replaced or removed externally; refusing to unlink a foreign lock.",
          { lockPath, lockCleanupFailed: true },
        );
      }
      const parsed = parseLockOwnerRecord(current.bytes, checkoutHash);
      if (!parsed || parsed.lockId !== lockId) {
        throw new T3HandoffError(
          "T3_LOCK_CLEANUP_FAILED",
          "T3 receipt lock ownership no longer matches this process; refusing to unlink a foreign lock.",
          { lockPath, lockCleanupFailed: true },
        );
      }
      await (deps.removeReceiptLock ?? ((path: string) => rm(path, { force: true })))(lockPath);
      visibleLockReleased = true;
      if (platform !== "win32") {
        try {
          await (deps.syncDirectory ?? defaultSyncDirectory)(receiptDir);
          dirSynced = true;
        } catch (syncErr) {
          dirSynced = false;
          throw syncErr;
        }
      } else {
        dirSynced = true;
      }
    } catch (error) {
      releaseError = error;
    } finally {
      try {
        await coordHandle.release();
        coordLockReleased = true;
      } catch (err) {
        coordLockReleased = false;
        releaseError ??= err;
      }
    }
    return { visibleLockReleased, coordLockReleased, dirSynced, error: releaseError };
  };

  const release = async (): Promise<void> => {
    const result = await releaseDetailed();
    if (result.error) throw result.error;
  };

  return {
    lockId,
    lockPath,
    fileIdentity: stagedIdentity,
    release,
    releaseDetailed,
  };
};
