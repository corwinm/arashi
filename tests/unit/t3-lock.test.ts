import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { T3HandoffError } from "../../src/lib/t3-error.ts";
import {
  acquireTwoLayerCheckoutLock,
  defaultAssertWindowsOwnerOnly,
  defaultSetWindowsOwnerOnly,
  incrementCheckoutGeneration,
  inspectLockState,
  parseLockOwnerRecord,
  readCheckoutGeneration,
  t3CheckoutHashFromReceiptPath,
  t3CoordLockPath,
  t3GenerationPath,
  t3VisibleLockPath,
  type T3KernelLockAdapter,
} from "../../src/lib/t3-lock.ts";
import { currentHostProvenance } from "../../src/lib/t3-process-identity.ts";

const tempDirs: string[] = [];
const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "arashi-t3-lock-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const receiptPathIn = (root: string, hash = "a".repeat(64)): string =>
  join(root, ".git", ".arashi-t3-handoffs", `${hash}.json`);

const mkdirPrivate = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    await defaultSetWindowsOwnerOnly(dir);
  }
};

const writePrivateFile = async (path: string, content: string): Promise<void> => {
  await writeFile(path, content, { mode: 0o600 });
  if (process.platform === "win32") {
    await defaultSetWindowsOwnerOnly(path);
  }
};

const createJsonLineReader = (child: ReturnType<typeof spawn>) => {
  let out = "";
  let err = "";
  const lines: Record<string, unknown>[] = [];
  const waiters: Array<{
    resolve: (v: Record<string, unknown>) => void;
    reject: (e: Error) => void;
  }> = [];
  child.stdout?.on("data", (chunk) => {
    out += String(chunk);
    let idx = out.indexOf("\n");
    while (idx >= 0) {
      const raw = out.slice(0, idx).trim();
      out = out.slice(idx + 1);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(parsed);
        else lines.push(parsed);
      }
      idx = out.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk) => {
    err += String(chunk);
  });
  child.on("exit", (code) => {
    while (waiters.length > 0) {
      waiters.shift()!.reject(new Error(`child exited ${code}: ${err}`));
    }
  });
  return {
    next: (): Promise<Record<string, unknown>> => {
      if (lines.length > 0) return Promise.resolve(lines.shift()!);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
  };
};

const waitForExit = (child: ReturnType<typeof spawn>): Promise<void> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => {
        child.once("exit", () => resolve());
      });

const mockWinMachineGuidExec = async () => ({
  stdout: "    MachineGuid    REG_SZ    11111111-2222-4333-8444-555555555555\r\n",
  stderr: "",
});

const readFirstJsonLine = (child: ReturnType<typeof spawn>): Promise<Record<string, unknown>> =>
  createJsonLineReader(child).next();

describe("t3-lock", () => {
  test("publishes closed v1 owner metadata and verifies ownership on release", async () => {
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const hash = t3CheckoutHashFromReceiptPath(receiptPath);

    const acquired = await acquireTwoLayerCheckoutLock(receiptPath, {
      command: "create",
      intentId: null,
    });
    const raw = await readFile(acquired.lockPath);
    const parsed = parseLockOwnerRecord(raw, hash);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(1);
    expect(parsed?.lockId).toBe(acquired.lockId);
    expect(parsed?.pid).toBe(process.pid);
    expect(parsed?.command).toBe("create");
    expect(parsed?.intentId).toBeNull();
    expect(parsed?.checkoutHash).toBe(hash);

    // Concurrent acquisition while held fails with T3_HANDOFF_LOCKED.
    await expect(
      acquireTwoLayerCheckoutLock(receiptPath, { command: "switch", intentId: "default" }),
    ).rejects.toMatchObject({ code: "T3_HANDOFF_LOCKED" });

    // Inspection reports owner-live while Layer 1 is held.
    const inspected = await inspectLockState(receiptPath);
    expect(inspected.state).toBe("owner-live");
    expect(inspected.kernelLockHeld).toBe(true);
    expect(inspected.owner?.pid).toBe(process.pid);

    await acquired.release();
    const after = await inspectLockState(receiptPath);
    expect(after.state).toBe("absent");
    expect(after.kernelLockHeld).toBe(false);
  });

  test("rejects foreign lock replacement on release with T3_LOCK_CLEANUP_FAILED without unlinking foreign lock", async () => {
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const acquired = await acquireTwoLayerCheckoutLock(receiptPath, {
      command: "switch",
      intentId: "default",
    });

    // Externally replace the visible lock with a foreign file.
    const foreignLockId = randomUUID();
    await rm(acquired.lockPath, { force: true });
    await writePrivateFile(
      acquired.lockPath,
      JSON.stringify({
        version: 1,
        lockId: foreignLockId,
        pid: 12345,
        processStartTime: null,
        hostId: "b".repeat(64),
        bootId: null,
        command: "create",
        intentId: null,
        checkoutHash: t3CheckoutHashFromReceiptPath(receiptPath),
        createdAt: new Date().toISOString(),
      }),
    );

    await expect(acquired.release()).rejects.toMatchObject({ code: "T3_LOCK_CLEANUP_FAILED" });
    // Foreign lock MUST still exist untouched!
    const surviving = JSON.parse(await readFile(acquired.lockPath, "utf8")) as { lockId: string };
    expect(surviving.lockId).toBe(foreignLockId);
  });

  test("validates closed v1 owner schema strictly", () => {
    const hash = "a".repeat(64);
    const base = {
      version: 1,
      lockId: randomUUID(),
      pid: 42,
      processStartTime: "linux-ticks:100",
      hostId: "b".repeat(64),
      bootId: null,
      command: "create",
      intentId: null,
      checkoutHash: hash,
      createdAt: "2026-12-28T10:00:00.000Z",
    };
    expect(parseLockOwnerRecord(Buffer.from(JSON.stringify(base)), hash)).not.toBeNull();
    // Unknown field rejected
    expect(
      parseLockOwnerRecord(Buffer.from(JSON.stringify({ ...base, extra: "CANARY" })), hash),
    ).toBeNull();
    // Mismatched checkoutHash rejected
    expect(
      parseLockOwnerRecord(
        Buffer.from(JSON.stringify({ ...base, checkoutHash: "c".repeat(64) })),
        hash,
      ),
    ).toBeNull();
    // Non-UUID lockId rejected
    expect(
      parseLockOwnerRecord(Buffer.from(JSON.stringify({ ...base, lockId: "not-a-uuid" })), hash),
    ).toBeNull();
    // Non-UTC timestamp rejected
    expect(
      parseLockOwnerRecord(
        Buffer.from(JSON.stringify({ ...base, createdAt: "2026-12-28T10:00:00+02:00" })),
        hash,
      ),
    ).toBeNull();
  });

  test("fails closed with T3_LOCK_UNSUPPORTED on unsupported kernel lock or hard-link ENOTSUP/EXDEV", async () => {
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const unsupportedAdapter: T3KernelLockAdapter = {
      acquireExclusive: async () => {
        throw new T3HandoffError("T3_LOCK_UNSUPPORTED", "flock unsupported");
      },
      probeHeld: async () => {
        throw new T3HandoffError("T3_LOCK_UNSUPPORTED", "flock unsupported");
      },
    };
    await expect(
      acquireTwoLayerCheckoutLock(
        receiptPath,
        { command: "create", intentId: null },
        { kernelLock: unsupportedAdapter },
      ),
    ).rejects.toMatchObject({ code: "T3_LOCK_UNSUPPORTED" });

    await expect(
      acquireTwoLayerCheckoutLock(
        receiptPath,
        { command: "create", intentId: null },
        {
          hardLink: async () => {
            const err = new Error("EXDEV") as NodeJS.ErrnoException;
            err.code = "EXDEV";
            throw err;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "T3_LOCK_UNSUPPORTED" });
  });

  test("rejects symlinked lock, coord, or generation files with T3_RECEIPT_UNSAFE", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const receiptDir = dirname(receiptPath);
    await mkdir(receiptDir, { recursive: true, mode: 0o700 });
    const decoy = join(root, "decoy");
    await writeFile(decoy, "SECRET", "utf8");
    await symlink(decoy, t3VisibleLockPath(receiptPath));

    await expect(inspectLockState(receiptPath)).rejects.toMatchObject({
      code: "T3_RECEIPT_UNSAFE",
    });
  });

  test("tracks checkout generation atomically via .gen.json and fails closed when corrupt", async () => {
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);

    // Absent .gen.json reads as 0 without creating any files.
    expect(await readCheckoutGeneration(receiptPath)).toBe(0);
    expect(await incrementCheckoutGeneration(receiptPath)).toBe(1);
    expect(await readCheckoutGeneration(receiptPath)).toBe(1);
    expect(await incrementCheckoutGeneration(receiptPath)).toBe(2);
    expect(await readCheckoutGeneration(receiptPath)).toBe(2);

    // Corrupt .gen.json fails closed!
    await writePrivateFile(t3GenerationPath(receiptPath), '{"version":1,"generation":');
    await expect(readCheckoutGeneration(receiptPath)).rejects.toMatchObject({
      code: "T3_RECEIPT_UNSAFE",
    });
  });

  test("inspectLockState classifies kernelLockHeld with absent .json.lock as owner-live without creating .coord", async () => {
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const coordPath = t3CoordLockPath(receiptPath);

    // Absent .coord is NOT created by read-only inspection.
    const clean = await inspectLockState(receiptPath);
    expect(clean.state).toBe("absent");
    await expect(readFile(coordPath)).rejects.toMatchObject({ code: "ENOENT" });

    // Simulated held Layer 1 (existing 0-byte .coord file) with absent Layer 2 file still reports owner-live!
    await mkdirPrivate(dirname(coordPath));
    await writePrivateFile(coordPath, "");
    const heldAdapter: T3KernelLockAdapter = {
      acquireExclusive: async () => {
        throw new T3HandoffError("T3_HANDOFF_LOCKED", "locked");
      },
      probeHeld: async () => true,
    };
    const held = await inspectLockState(receiptPath, { kernelLock: heldAdapter });
    expect(held.state).toBe("owner-live");
    expect(held.kernelLockHeld).toBe(true);
    expect(held.digest).toBeNull();
  });

  test("inspectLockState detects pidRecycled when PID is alive with a different processStartTime", async () => {
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const hash = t3CheckoutHashFromReceiptPath(receiptPath);
    await mkdirPrivate(dirname(receiptPath));
    if (process.platform === "win32") {
      const host = await currentHostProvenance({
        platform: "win32",
        hostname: () => "win-box",
        execCommand: mockWinMachineGuidExec,
      });
      await writePrivateFile(
        t3VisibleLockPath(receiptPath),
        JSON.stringify({
          version: 1,
          lockId: randomUUID(),
          pid: process.pid,
          processStartTime: "win32-filetime:100",
          hostId: host.hostId,
          bootId: null,
          command: "create",
          intentId: null,
          checkoutHash: hash,
          createdAt: "2026-12-28T10:00:00.000Z",
        }),
      );
      const info = await inspectLockState(receiptPath, {
        platform: "win32",
        hostname: () => "win-box",
        execCommand: mockWinMachineGuidExec,
        probeProcessAlive: () => "alive",
        captureProcessStartTime: async () => "win32-filetime:999",
      });
      expect(info.state).toBe("owner-dead");
      expect(info.pidRecycled).toBe(true);
      expect(await defaultAssertWindowsOwnerOnly(t3VisibleLockPath(receiptPath))).toBe(true);
      return;
    }
    const host = await currentHostProvenance({
      platform: "linux",
      hostname: () => "box",
      readText: async (p: string) => {
        if (p === "/etc/machine-id") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        return "11111111-2222-4333-8444-555555555555\n";
      },
      readLink: async () => "pid:[4026531836]",
    });
    await writePrivateFile(
      t3VisibleLockPath(receiptPath),
      JSON.stringify({
        version: 1,
        lockId: randomUUID(),
        pid: process.pid,
        processStartTime: "linux-ticks:100",
        hostId: host.hostId,
        bootId: host.bootId,
        command: "create",
        intentId: null,
        checkoutHash: hash,
        createdAt: "2026-12-28T10:00:00.000Z",
      }),
    );
    const info = await inspectLockState(receiptPath, {
      platform: "linux",
      hostname: () => "box",
      readText: async (p: string) => {
        if (p === "/etc/machine-id") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        if (p === "/proc/sys/kernel/random/boot_id")
          return "11111111-2222-4333-8444-555555555555\n";
        if (p === `/proc/${process.pid}/stat`) {
          return `${process.pid} (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0 0`;
        }
        throw new Error(`unexpected ${p}`);
      },
      readLink: async () => "pid:[4026531836]",
      probeProcessAlive: () => "alive",
    });
    expect(info.state).toBe("owner-dead");
    expect(info.pidRecycled).toBe(true);

    // Two distinct Linux hosts sharing hostname + PID namespace but different /etc/machine-id
    // MUST classify as foreign-host (not owner-dead) even when boot_id differs.
    const foreignInfo = await inspectLockState(receiptPath, {
      platform: "linux",
      hostname: () => "box",
      readText: async (p: string) => {
        if (p === "/etc/machine-id") return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n";
        if (p === "/proc/sys/kernel/random/boot_id")
          return "99999999-2222-4333-8444-555555555555\n";
        throw new Error(`unexpected ${p}`);
      },
      readLink: async () => "pid:[4026531836]",
      probeProcessAlive: () => "dead",
    });
    expect(foreignInfo.state).toBe("foreign-host");

    // Same Linux host (same /etc/machine-id + hostname + PID namespace) with a new boot_id
    // classifies as owner-dead (rebooted local host).
    const rebootedInfo = await inspectLockState(receiptPath, {
      platform: "linux",
      hostname: () => "box",
      readText: async (p: string) => {
        if (p === "/etc/machine-id") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        if (p === "/proc/sys/kernel/random/boot_id")
          return "99999999-2222-4333-8444-555555555555\n";
        throw new Error(`unexpected ${p}`);
      },
      readLink: async () => "pid:[4026531836]",
      probeProcessAlive: () => "alive",
    });
    expect(rebootedInfo.state).toBe("owner-dead");
  });

  test("real OS 3-process exclusion, SIGKILL kernel release, and O_CLOEXEC non-inheritance", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const lockModuleUrl = new URL("../../src/lib/t3-lock.ts", import.meta.url).href;

    const spawnHolder = (mode: "hold-until-stdin" | "hold-and-spawn-sleeper") =>
      spawn(
        "bun",
        [
          "-e",
          `
          import { spawn } from "node:child_process";
          import { acquireTwoLayerCheckoutLock } from ${JSON.stringify(lockModuleUrl)};
          const acquired = await acquireTwoLayerCheckoutLock(${JSON.stringify(receiptPath)}, {
            command: "create",
            intentId: null,
          });
          let sleeperPid = null;
          if (${JSON.stringify(mode)} === "hold-and-spawn-sleeper") {
            const sleeper = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
            sleeper.unref();
            sleeperPid = sleeper.pid;
          }
          console.log(JSON.stringify({ ready: true, pid: process.pid, lockId: acquired.lockId, sleeperPid }));
          if (${JSON.stringify(mode)} === "hold-and-spawn-sleeper") {
            process.exit(0);
          }
          process.stdin.resume();
          process.stdin.on("data", async () => {
            await acquired.release();
            console.log(JSON.stringify({ released: true }));
            process.exit(0);
          });
          `,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );

    // 1. Process A acquires; Process B (this process) and Process C are excluded.
    const procA = spawnHolder("hold-until-stdin");
    const infoA = await readFirstJsonLine(procA);
    expect(infoA.ready).toBe(true);

    await expect(
      acquireTwoLayerCheckoutLock(receiptPath, { command: "switch", intentId: "default" }),
    ).rejects.toMatchObject({ code: "T3_HANDOFF_LOCKED" });

    // Kill Process A with SIGKILL: Layer 1 kernel lock releases automatically, Layer 2 survives as owner-dead!
    procA.kill("SIGKILL");
    await new Promise<void>((resolve) => procA.once("exit", () => resolve()));

    const afterKill = await inspectLockState(receiptPath);
    expect(afterKill.kernelLockHeld).toBe(false);
    expect(afterKill.state).toBe("owner-dead");
    expect(afterKill.owner?.pid).toBe(infoA.pid);

    // Clear the dead lock file manually (simulating reset) and verify O_CLOEXEC non-inheritance:
    await rm(t3VisibleLockPath(receiptPath), { force: true });

    // 2. Process D acquires Layer 1, spawns a detached `sleep 30` child, then exits WITHOUT releasing.
    // Because Layer 1 uses O_CLOEXEC, the surviving `sleep` child MUST NOT inherit the flock!
    const procD = spawnHolder("hold-and-spawn-sleeper");
    const infoD = await readFirstJsonLine(procD);
    await new Promise<void>((resolve) => procD.once("exit", () => resolve()));
    const sleeperPid = typeof infoD.sleeperPid === "number" ? infoD.sleeperPid : null;
    try {
      const afterD = await inspectLockState(receiptPath);
      expect(afterD.kernelLockHeld).toBe(false);
      expect(afterD.state).toBe("owner-dead");
    } finally {
      if (sleeperPid) {
        try {
          process.kill(sleeperPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
    }
  });

  test("publication rollback verifies lock ownership and throws T3_LOCK_CLEANUP_FAILED if replaced or unremovable", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const receiptPath = receiptPathIn(root);
    const lockPath = t3VisibleLockPath(receiptPath);
    const foreignLockId = randomUUID();

    // Simulate external replacement right after publication (when lockPath exists) before post-publish syncDirectory fails -> must NOT unlink foreign lock!
    await expect(
      acquireTwoLayerCheckoutLock(
        receiptPath,
        { command: "create", intentId: null },
        {
          syncDirectory: async (dir: string) => {
            if (dir !== dirname(receiptPath)) return;
            const exists = await readFile(lockPath).then(
              () => true,
              () => false,
            );
            if (!exists) return;
            await rm(lockPath, { force: true });
            await writeFile(
              lockPath,
              JSON.stringify({
                version: 1,
                lockId: foreignLockId,
                pid: 4242,
                processStartTime: null,
                hostId: "b".repeat(64),
                bootId: null,
                command: "switch",
                intentId: "default",
                checkoutHash: t3CheckoutHashFromReceiptPath(receiptPath),
                createdAt: new Date().toISOString(),
              }),
              { mode: 0o600 },
            );
            throw new Error("EIO on dirSync");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "T3_LOCK_CLEANUP_FAILED" });
    const surviving = JSON.parse(await readFile(lockPath, "utf8")) as { lockId: string };
    expect(surviving.lockId).toBe(foreignLockId);
  });

  test("cross-platform 3-process race serializes release, concurrent runT3Reset, and live acquisition without split-brain", async () => {
    const { execFileSync } = await import("node:child_process");
    const root = await makeTempDir();
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    await writeFile(join(root, "README.md"), "ok\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

    const { t3ReceiptPath } = await import("../../src/lib/t3-handoff.ts");
    const receiptPath = await t3ReceiptPath(root);
    const lockModuleUrl = new URL("../../src/lib/t3-lock.ts", import.meta.url).href;
    const resetModuleUrl = new URL("../../src/lib/t3-reset.ts", import.meta.url).href;

    const spawnProcess = (code: string) =>
      spawn("bun", ["-e", code], { stdio: ["pipe", "pipe", "pipe"] });

    // Process A acquires and holds the checkout lock until signalled on stdin.
    const procA = spawnProcess(`
      import { acquireTwoLayerCheckoutLock } from ${JSON.stringify(lockModuleUrl)};
      const acquired = await acquireTwoLayerCheckoutLock(${JSON.stringify(receiptPath)}, {
        command: "create",
        intentId: null,
      });
      console.log(JSON.stringify({ ready: true, lockId: acquired.lockId }));
      process.stdin.resume();
      process.stdin.on("data", async () => {
        await acquired.release();
        console.log(JSON.stringify({ released: true }));
        process.exit(0);
      });
    `);
    const infoA = await readFirstJsonLine(procA);
    expect(infoA.ready).toBe(true);

    // Prepare Process B (concurrent `runT3Reset --lock --yes`) and Process C (concurrent live acquisition),
    // both synchronized to fire at the exact moment Process A releases!
    const procB = spawnProcess(`
      import { runT3Reset } from ${JSON.stringify(resetModuleUrl)};
      console.log(JSON.stringify({ armed: true }));
      process.stdin.resume();
      process.stdin.once("data", async () => {
        const res = await runT3Reset({
          path: ${JSON.stringify(root)},
          target: { kind: "lock" },
          dryRun: false,
          json: true,
          yes: true,
          interactive: false,
        });
        console.log(JSON.stringify({ ok: res.ok, code: res.ok ? res.data.action : res.error.code }));
        process.exit(0);
      });
    `);
    const procC = spawnProcess(`
      import { acquireTwoLayerCheckoutLock } from ${JSON.stringify(lockModuleUrl)};
      console.log(JSON.stringify({ armed: true }));
      process.stdin.resume();
      process.stdin.once("data", async () => {
        for (let attempt = 0; attempt < 25; attempt++) {
          try {
            const acquired = await acquireTwoLayerCheckoutLock(${JSON.stringify(receiptPath)}, {
              command: "switch",
              intentId: "default",
            });
            console.log(JSON.stringify({ acquired: true, lockId: acquired.lockId }));
            process.stdin.once("data", async () => {
              await acquired.release();
              process.exit(0);
            });
            return;
          } catch (e) {
            if (e?.code !== "T3_HANDOFF_LOCKED") {
              console.log(JSON.stringify({ acquired: false, code: e?.code ?? "ERR" }));
              process.exit(0);
            }
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        console.log(JSON.stringify({ acquired: false, code: "TIMEOUT" }));
        process.exit(0);
      });
    `);
    const readerB = createJsonLineReader(procB);
    const readerC = createJsonLineReader(procC);
    expect((await readerB.next()).armed).toBe(true);
    expect((await readerC.next()).armed).toBe(true);

    // Release barrier simultaneously across all 3 OS processes!
    const waitB = readerB.next();
    const waitC = readerC.next();
    procA.stdin?.write("go\n");
    procB.stdin?.write("go\n");
    procC.stdin?.write("go\n");

    const [resB, resC] = await Promise.all([waitB, waitC]);
    await waitForExit(procA);
    await waitForExit(procB);

    // Process B must either observe absent (noop-absent) or refuse live owner / state change —
    // it MUST NEVER clear Process C's newly acquired live lock!
    expect(["noop-absent", "T3_LOCK_OWNER_LIVE", "T3_RESET_STATE_CHANGED"]).toContain(resB.code);
    expect(resC.acquired).toBe(true);
    expect(resC.lockId).not.toBe(infoA.lockId);

    // Process C's live lock MUST still be intact and owned by C!
    const duringC = await inspectLockState(receiptPath);
    expect(duringC.state).toBe("owner-live");
    expect(duringC.kernelLockHeld).toBe(true);
    expect(duringC.lockId).toBe(resC.lockId);

    procC.stdin?.write("release\n");
    await waitForExit(procC);
    expect((await inspectLockState(receiptPath)).state).toBe("absent");
  });
});
