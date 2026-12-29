import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createResetCommand,
  executeT3Reset,
  parseAndExecuteT3ResetArgv,
} from "../../src/commands/t3.ts";
import { switchT3Admission } from "../../src/lib/switch-t3-handoff.ts";
import { T3HandoffError } from "../../src/lib/t3-error.ts";
import {
  captureAdmissionSnapshot,
  dispatchT3Handoff,
  t3ReceiptPath,
} from "../../src/lib/t3-handoff.ts";
import {
  acquireTwoLayerCheckoutLock,
  incrementCheckoutGeneration,
  t3CheckoutHashFromReceiptPath,
  t3CoordLockPath,
  t3VisibleLockPath,
  type T3KernelLockAdapter,
} from "../../src/lib/t3-lock.ts";
import { currentHostProvenance } from "../../src/lib/t3-process-identity.ts";
import { classifyMalformedReceiptBytes, runT3Reset } from "../../src/lib/t3-reset.ts";
import { switchFixture } from "../helpers/switch-t3-intent.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sha256Hex = (buf: Buffer | string): string => createHash("sha256").update(buf).digest("hex");

const winFastDeps =
  process.platform === "win32"
    ? {
        assertWindowsOwnerOnly: async () => true,
        setWindowsOwnerOnly: async () => undefined,
      }
    : {};

const runJsonReset = async (
  options: Parameters<typeof executeT3Reset>[0],
  args: readonly unknown[] = [],
  hooks: Omit<
    NonNullable<Parameters<typeof executeT3Reset>[2]>,
    "writeStdout" | "writeStderr"
  > = {},
) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await executeT3Reset({ ...options, json: true }, args, {
    ...hooks,
    dependencies: { ...winFastDeps, ...hooks.dependencies },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    writeStdout: (line) => stdout.push(line),
    writeStderr: (line) => stderr.push(line),
  });
  expect(stderr).toEqual([]);
  expect(stdout).toHaveLength(1);
  return {
    exitCode,
    envelope: JSON.parse(stdout[0]!) as Record<string, unknown>,
  };
};

describe("aw t3 reset CLI & option validation", () => {
  test("rejects missing path, missing/multiple targets, positional args, and duplicate options with exit 2 JSON", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;

    const missingPath = await runJsonReset({ lock: true });
    expect(missingPath.exitCode).toBe(2);
    expect(missingPath.envelope).toMatchObject({
      ok: false,
      command: "t3 reset",
      error: { code: "INVALID_OPTIONS" },
    });

    const multiTarget = await runJsonReset({ path, lock: true, create: true });
    expect(multiTarget.exitCode).toBe(2);
    expect((multiTarget.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const positional = await runJsonReset({ path, lock: true }, ["extra-arg"]);
    expect(positional.exitCode).toBe(2);
    expect((positional.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const dupPath = await runJsonReset({ path: [path, path], lock: true });
    expect(dupPath.exitCode).toBe(2);
    expect((dupPath.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const dupLock = await runJsonReset({ path, lock: 2 });
    expect(dupLock.exitCode).toBe(2);
    expect((dupLock.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const lockIdOnCreate = await runJsonReset({
      path,
      create: true,
      expectedLockId: randomUUID(),
    });
    expect(lockIdOnCreate.exitCode).toBe(2);
    expect((lockIdOnCreate.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const reconcileOnLock = await runJsonReset({ path, lock: true, t3Reconcile: true });
    expect(reconcileOnLock.exitCode).toBe(2);
    expect((reconcileOnLock.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const cliWithoutReconcile = await runJsonReset({
      path,
      create: true,
      t3Cli: "/usr/bin/t3",
    });
    expect(cliWithoutReconcile.exitCode).toBe(2);
    expect((cliWithoutReconcile.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    const badAck = await runJsonReset({ path, lock: true, acknowledge: "made-up-CANARY" });
    expect(badAck.exitCode).toBe(2);
    expect((badAck.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");
    expect(JSON.stringify(badAck.envelope)).not.toContain("CANARY");

    // Unknown options and missing option values via CLI parser return exit 2 screened JSON envelopes!
    const unknownOut: string[] = [];
    const unknownExit = await parseAndExecuteT3ResetArgv(
      ["--path", path, "-nj", "--unknown-CANARY"],
      { writeStdout: (s) => unknownOut.push(s), writeStderr: () => undefined },
    );
    expect(unknownExit).toBe(2);
    expect(JSON.parse(unknownOut[0]!)).toMatchObject({
      ok: false,
      command: "t3 reset",
      error: { code: "INVALID_OPTIONS" },
    });
    expect(unknownOut[0]).not.toContain("CANARY");

    const missingValOut: string[] = [];
    const missingValExit = await parseAndExecuteT3ResetArgv(
      ["--path", path, "--json", "--intent"],
      { writeStdout: (s) => missingValOut.push(s), writeStderr: () => undefined },
    );
    expect(missingValExit).toBe(2);
    expect(JSON.parse(missingValOut[0]!)).toMatchObject({
      ok: false,
      command: "t3 reset",
      error: { code: "INVALID_OPTIONS" },
    });
  });

  test("Commander parser accepts combined canonical boolean aliases (-j --json, -n --dry-run, -y --yes) and captures duplicate options cleanly", () => {
    const cmd = createResetCommand();
    cmd.exitOverride();
    let capturedOpts: Record<string, unknown> = {};
    cmd.action((opts) => {
      capturedOpts = opts as Record<string, unknown>;
    });
    cmd.parse(
      [
        "node",
        "reset",
        "--path",
        "/tmp/a",
        "--lock",
        "-j",
        "--json",
        "-n",
        "--dry-run",
        "-y",
        "--yes",
      ],
      { from: "node" },
    );
    expect(capturedOpts.json).toBe(true);
    expect(capturedOpts.dryRun).toBe(true);
    expect(capturedOpts.yes).toBe(true);
    expect(capturedOpts.lock).toBe(1);
    expect(capturedOpts.path).toEqual(["/tmp/a"]);

    const cmdDup = createResetCommand();
    cmdDup.action((opts) => {
      capturedOpts = opts as Record<string, unknown>;
    });
    cmdDup.parse(["node", "reset", "--path", "/tmp/a", "--path", "/tmp/b", "--lock", "--json"], {
      from: "node",
    });
    expect(capturedOpts.path).toEqual(["/tmp/a", "/tmp/b"]);
    expect(capturedOpts.json).toBe(true);
  });
});

describe("aw t3 reset --lock matrix", () => {
  test("absent lock is idempotent noop-absent, while pinned absent lock fails with T3_RESET_STATE_CHANGED", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;

    const noop = await runJsonReset({ path, lock: true });
    expect(noop.exitCode).toBe(0);
    expect(noop.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "absent",
        action: "noop-absent",
        mutationOutcome: "unchanged",
        changed: false,
      },
    });

    const pinnedAbsent = await runJsonReset({
      path,
      lock: true,
      expectedDigest: "a".repeat(64),
    });
    expect(pinnedAbsent.exitCode).toBe(1);
    expect(pinnedAbsent.envelope).toMatchObject({
      ok: false,
      error: {
        code: "T3_RESET_STATE_CHANGED",
        details: { classification: "absent", changed: false },
      },
    });
  });

  test("held kernel lock with absent .json.lock blocks as owner-live (dry-run exit 0, apply exit 1), and pin mismatch wins first", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    const coordPath = t3CoordLockPath(await t3ReceiptPath(path));
    await mkdir(dirname(coordPath), { recursive: true, mode: 0o700 });
    await writeFile(coordPath, "", { mode: 0o600 });
    const heldAdapter: T3KernelLockAdapter = {
      acquireExclusive: async () => {
        throw new T3HandoffError("T3_HANDOFF_LOCKED", "locked");
      },
      probeHeld: async () => true,
    };

    // Pin mismatch evaluated at Step 3 BEFORE Step 4 live-lock classification!
    const pinFirst = await runJsonReset(
      { path, lock: true, dryRun: true, expectedDigest: "b".repeat(64) },
      [],
      { dependencies: { kernelLock: heldAdapter } },
    );
    expect(pinFirst.exitCode).toBe(1);
    expect((pinFirst.envelope.error as { code: string }).code).toBe("T3_RESET_STATE_CHANGED");

    // Without conflicting pins, dry-run returns exit 0 blocked!
    const dryBlocked = await runJsonReset({ path, lock: true, dryRun: true }, [], {
      dependencies: { kernelLock: heldAdapter },
    });
    expect(dryBlocked.exitCode).toBe(0);
    expect(dryBlocked.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "owner-live",
        action: "blocked",
        blocker: "T3_LOCK_OWNER_LIVE",
        eligible: false,
        readyToApply: false,
        changed: false,
        lock: { state: "owner-live", kernelLockHeld: true, digest: null },
      },
    });

    // Apply fails with T3_LOCK_OWNER_LIVE exit 1 even with --acknowledge no-live-owner --yes!
    const applyBlocked = await runJsonReset(
      { path, lock: true, acknowledge: "no-live-owner", yes: true },
      [],
      { dependencies: { kernelLock: heldAdapter } },
    );
    expect(applyBlocked.exitCode).toBe(1);
    expect((applyBlocked.envelope.error as { code: string }).code).toBe("T3_LOCK_OWNER_LIVE");
  });

  test("owner-dead lock enforces standard eligibility, rejects unexpected --acknowledge even in dry-run, clears with --yes, and reports surviving receipts", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    await dispatchT3Handoff(f.input);
    const createPath = await t3ReceiptPath(path);
    const lockPath = t3VisibleLockPath(createPath);
    const hash = t3CheckoutHashFromReceiptPath(createPath);
    const host = await currentHostProvenance();

    const lockId = randomUUID();
    const lockPayload = JSON.stringify({
      version: 1,
      lockId,
      pid: 999999,
      processStartTime: null,
      hostId: host.hostId,
      bootId: host.bootId,
      command: "switch",
      intentId: "default",
      checkoutHash: hash,
      createdAt: "2026-12-28T10:00:00.000Z",
    });
    await writeFile(lockPath, lockPayload, { mode: 0o600 });
    const deadDeps = {
      ...winFastDeps,
      probeProcessAlive: () => "dead" as const,
    };

    // Unexpected --acknowledge on standard-eligible target fails with exit 2 INVALID_OPTIONS even in dry-run!
    const badAck = await runJsonReset(
      { path, lock: true, dryRun: true, acknowledge: "no-live-owner" },
      [],
      { dependencies: deadDeps },
    );
    expect(badAck.exitCode).toBe(2);
    expect((badAck.envelope.error as { code: string }).code).toBe("INVALID_OPTIONS");

    // Non-interactive without --yes fails with T3_RESET_CONFIRMATION_REQUIRED (exit 2).
    const needYes = await runJsonReset({ path, lock: true }, [], { dependencies: deadDeps });
    expect(needYes.exitCode).toBe(2);
    expect((needYes.envelope.error as { code: string }).code).toBe(
      "T3_RESET_CONFIRMATION_REQUIRED",
    );

    // Interactive decline returns exit 2 T3_RESET_CANCELLED without deleting lock.
    const declined = await runT3Reset({
      path,
      target: { kind: "lock" },
      dryRun: false,
      json: false,
      yes: false,
      interactive: true,
      confirm: async () => false,
      dependencies: deadDeps,
    });
    expect(declined.ok).toBe(false);
    if (!declined.ok) {
      expect(declined.exitCode).toBe(2);
      expect(declined.error.code).toBe("T3_RESET_CANCELLED");
    }

    // Apply with --yes + --expected-lock-id succeeds and reports survivingReceipts!
    const cleared = await runJsonReset(
      { path, lock: true, yes: true, expectedLockId: lockId },
      [],
      { dependencies: deadDeps },
    );
    expect(cleared.exitCode).toBe(0);
    expect(cleared.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "owner-dead",
        action: "cleared",
        mutationOutcome: "committed",
        changed: true,
        cleanup: { coordLockReleased: true, dirSynced: true },
      },
    });
    const surviving = (cleared.envelope.data as { survivingReceipts: unknown[] }).survivingReceipts;
    expect(surviving).toHaveLength(1);
    await expect(readFile(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("corrupt sibling receipt after lock removal returns ok: true with T3_SURVIVING_RECEIPTS_UNREADABLE warning", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    const createPath = await t3ReceiptPath(path);
    await mkdir(dirname(createPath), { recursive: true, mode: 0o700 });
    await writeFile(createPath, "{corrupt-sibling-CANARY", { mode: 0o600 });
    const lockPath = t3VisibleLockPath(createPath);
    await writeFile(lockPath, "", { mode: 0o600 });
    const digest = sha256Hex("");

    const res = await runJsonReset({
      path,
      lock: true,
      acknowledge: "no-live-owner",
      expectedDigest: digest,
      yes: true,
    });
    expect(res.exitCode).toBe(0);
    expect(res.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "legacy-empty",
        action: "cleared",
        changed: true,
        survivingReceipts: null,
      },
      warnings: [{ code: "T3_SURVIVING_RECEIPTS_UNREADABLE" }],
    });
    expect(JSON.stringify(res.envelope)).not.toContain("CANARY");
  });

  test("unreadable lock requires --acknowledge no-live-owner and --expected-digest in JSON mode and never discloses secret canary", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    const createPath = await t3ReceiptPath(path);
    await mkdir(dirname(createPath), { recursive: true, mode: 0o700 });
    const lockPath = t3VisibleLockPath(createPath);
    const raw = "RAW-SECRET-LOCK-CANARY";
    await writeFile(lockPath, raw, { mode: 0o600 });
    const digest = sha256Hex(raw);

    const noAck = await runJsonReset({ path, lock: true, yes: true });
    expect(noAck.exitCode).toBe(2);
    expect((noAck.envelope.error as { code: string }).code).toBe("T3_RESET_ACKNOWLEDGE_REQUIRED");
    expect(JSON.stringify(noAck.envelope)).not.toContain("CANARY");

    const noDigest = await runJsonReset({
      path,
      lock: true,
      acknowledge: "no-live-owner",
      yes: true,
    });
    expect(noDigest.exitCode).toBe(2);
    expect((noDigest.envelope.error as { code: string }).code).toBe("T3_RESET_DIGEST_REQUIRED");

    const cleared = await runJsonReset({
      path,
      lock: true,
      acknowledge: "no-live-owner",
      expectedDigest: digest,
      yes: true,
    });
    expect(cleared.exitCode).toBe(0);
    expect(cleared.envelope).toMatchObject({
      ok: true,
      data: { classification: "unreadable", action: "cleared", changed: true },
    });
    expect(JSON.stringify(cleared.envelope)).not.toContain("CANARY");
  });
});

describe("aw t3 reset receipt matrix, risk floor, failure accounting, and ABA protection", () => {
  test("conservative malformed receipt risk floor enforces uncertain > legacy > accepted (incl. preparation.thread confirmed) > invalid-receipt", () => {
    // Truncated JSON / invalid UTF-8 / oversized -> corrupt-uncertain
    expect(
      classifyMalformedReceiptBytes(Buffer.from('{"native":{"phase":"accepted"'), false),
    ).toEqual({
      classification: "corrupt-uncertain",
      requiredAcknowledge: "reconciled-uncertain",
    });
    expect(classifyMalformedReceiptBytes(Buffer.from([0xff, 0xfe, 0xfd]), false)).toEqual({
      classification: "corrupt-uncertain",
      requiredAcknowledge: "reconciled-uncertain",
    });
    expect(classifyMalformedReceiptBytes(null, true)).toEqual({
      classification: "corrupt-uncertain",
      requiredAcknowledge: "reconciled-uncertain",
    });

    // Conflicting markers: uncertain beats legacy and accepted
    expect(
      classifyMalformedReceiptBytes(
        Buffer.from(
          JSON.stringify({
            version: 1,
            status: "succeeded",
            native: { phase: "submitting" },
            preparation: { thread: "confirmed" },
          }),
        ),
        false,
      ),
    ).toEqual({
      classification: "corrupt-uncertain",
      requiredAcknowledge: "reconciled-uncertain",
    });

    // Legacy beats accepted
    expect(
      classifyMalformedReceiptBytes(
        Buffer.from(JSON.stringify({ version: 1, status: "succeeded" })),
        false,
      ),
    ).toEqual({
      classification: "legacy",
      requiredAcknowledge: "legacy-reconciled",
    });

    // preparation.thread === "confirmed" alone qualifies as accepted (duplicate-risk)!
    expect(
      classifyMalformedReceiptBytes(
        Buffer.from(JSON.stringify({ broken: true, preparation: { thread: "confirmed" } })),
        false,
      ),
    ).toEqual({
      classification: "accepted",
      requiredAcknowledge: "duplicate-risk",
    });

    // No higher-risk markers -> corrupt-invalid
    expect(
      classifyMalformedReceiptBytes(Buffer.from(JSON.stringify({ random: "garbage" })), false),
    ).toEqual({
      classification: "corrupt-invalid",
      requiredAcknowledge: "invalid-receipt",
    });
  });

  test("receipt reset blocks when locked, isolates sibling intents, and reconciles submitting receipts with verified session cleanup", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    // Create a submitting receipt on intent "default" and an accepted receipt on intent "sibling".
    f.fail("orchestration.launchThread", "after");
    await expect(dispatchT3Handoff(f.input)).rejects.toThrow();

    const siblingFixture = await switchFixture(roots);
    // Write a second intent in the SAME checkout!
    const siblingInput = { ...f.input, intentId: "sibling" };
    // Clear failure hook on f by dispatching a clean run? Use f.fail only applied once? Let's verify.
    const defaultReceipt = await f.receipt();
    const defaultDigest = sha256Hex(await readFile(defaultReceipt.receiptPath!));

    // Create a manual sibling receipt in the same switch dir so we verify sibling isolation.
    const siblingPath = join(
      dirname(defaultReceipt.receiptPath!),
      `i-${Buffer.from("sibling", "utf8").toString("hex")}.json`,
    );
    await writeFile(
      siblingPath,
      JSON.stringify({ ...defaultReceipt, intentId: "sibling", receiptPath: siblingPath }),
      { mode: 0o600 },
    );
    void siblingFixture;
    void siblingInput;

    // 1. When locked, receipt reset dry-run returns blocked (exit 0) and apply fails with T3_HANDOFF_LOCKED (exit 1).
    const createPath = await t3ReceiptPath(path);
    const lockPath = t3VisibleLockPath(createPath);
    await writeFile(lockPath, "", { mode: 0o600 });

    const lockedDry = await runJsonReset({ path, intent: "default", dryRun: true });
    expect(lockedDry.exitCode).toBe(0);
    expect(lockedDry.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "submitting-uncertain",
        action: "blocked",
        blocker: "T3_HANDOFF_LOCKED",
      },
    });
    const lockedApply = await runJsonReset({
      path,
      intent: "default",
      acknowledge: "reconciled-uncertain",
      expectedDigest: defaultDigest,
      yes: true,
    });
    expect(lockedApply.exitCode).toBe(1);
    expect((lockedApply.envelope.error as { code: string }).code).toBe("T3_HANDOFF_LOCKED");
    await rm(lockPath, { force: true });

    // 2. With --t3-reconcile, message-confirmed upgrades submitting-uncertain -> accepted-reconciled (duplicate-risk)!
    const reconciledDry = await runJsonReset(
      { path, intent: "default", dryRun: true, t3Reconcile: true },
      [],
      {
        preflightT3Native: async () => f.input.environment,
        dependencies: f.dependencies,
      },
    );
    expect(reconciledDry.exitCode).toBe(0);
    expect(reconciledDry.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "accepted-reconciled",
        requiredAcknowledge: "duplicate-risk",
        reconciliation: { checked: true, evidence: "message-confirmed" },
        cleanup: { sessionCleaned: true },
      },
    });

    // 3. If reconciliation session cleanup fails, abort with T3_AUTH_CLEANUP_FAILED and mutate NOTHING.
    const origRun = f.dependencies.runProcess!;
    const brokenCleanupDeps = {
      ...f.dependencies,
      runProcess: async (command: readonly string[], options: Parameters<typeof origRun>[1]) =>
        command.includes("list")
          ? { exitCode: 0, stdout: "invalid", stderr: "" }
          : origRun(command, options),
    };
    const cleanupFail = await runJsonReset(
      {
        path,
        intent: "default",
        t3Reconcile: true,
        acknowledge: "duplicate-risk",
        expectedDigest: defaultDigest,
        yes: true,
      },
      [],
      {
        preflightT3Native: async () => f.input.environment,
        dependencies: brokenCleanupDeps,
      },
    );
    expect(cleanupFail.exitCode).toBe(1);
    expect(cleanupFail.envelope).toMatchObject({
      ok: false,
      error: {
        code: "T3_AUTH_CLEANUP_FAILED",
        details: {
          mutationOutcome: "unchanged",
          changed: false,
          cleanup: { sessionCleaned: false },
        },
      },
    });

    // 4. Clear ONLY intent "default" with --acknowledge duplicate-risk --expected-digest --yes.
    const cleared = await runJsonReset(
      {
        path,
        intent: "default",
        t3Reconcile: true,
        acknowledge: "duplicate-risk",
        expectedDigest: defaultDigest,
        yes: true,
      },
      [],
      {
        preflightT3Native: async () => f.input.environment,
        dependencies: f.dependencies,
      },
    );
    expect(cleared.exitCode).toBe(0);
    expect(cleared.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "accepted-reconciled",
        action: "cleared",
        mutationOutcome: "committed",
        changed: true,
      },
    });
    // Default deleted, sibling preserved!
    await expect(readFile(defaultReceipt.receiptPath!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(siblingPath, "utf8")).toContain('"sibling"');
  });

  test("failure accounting distinguishes unchanged, committed, indeterminate, post-unlink cleanup failure, and retained reset lock", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    await dispatchT3Handoff(f.input);
    const receiptPath = (await f.receipt()).receiptPath!;
    const digest = sha256Hex(await readFile(receiptPath));

    // 1. Failed unlink where target still exists unchanged -> mutationOutcome: "unchanged", changed: false
    const unchanged = await runJsonReset(
      {
        path,
        intent: "default",
        acknowledge: "duplicate-risk",
        expectedDigest: digest,
        yes: true,
      },
      [],
      {
        dependencies: {
          unlinkTarget: async () => {
            throw new Error("EACCES");
          },
        },
      },
    );
    expect(unchanged.exitCode).toBe(1);
    expect(unchanged.envelope).toMatchObject({
      ok: false,
      error: {
        code: "T3_RESET_FAILED",
        details: {
          mutationOutcome: "unchanged",
          changed: false,
          cleanup: { visibleLockReleased: true, coordLockReleased: true },
        },
      },
    });

    // 2. Pre-unlink failure where reset's own visible lock fails to release -> retainedResetLockPath populated!
    const retained = await runJsonReset(
      {
        path,
        intent: "default",
        acknowledge: "duplicate-risk",
        expectedDigest: digest,
        yes: true,
      },
      [],
      {
        dependencies: {
          unlinkTarget: async () => {
            throw new Error("EACCES");
          },
          removeReceiptLock: async () => {
            throw new Error("EIO");
          },
        },
      },
    );
    expect(retained.exitCode).toBe(1);
    const retainedDetails = (retained.envelope.error as { details: Record<string, unknown> })
      .details;
    expect(retainedDetails.mutationOutcome).toBe("unchanged");
    expect(retainedDetails.changed).toBe(false);
    expect(retainedDetails.retainedResetLockPath).toBe(
      t3VisibleLockPath(await t3ReceiptPath(path)),
    );
    expect((retainedDetails.cleanup as { visibleLockReleased: boolean }).visibleLockReleased).toBe(
      false,
    );
    // Clean up the retained lock so the next sub-test can proceed.
    await rm(retainedDetails.retainedResetLockPath as string, { force: true });

    // 3. Failed unlink where target disappeared anyway -> mutationOutcome: "committed", changed: true
    const committedOnError = await runJsonReset(
      {
        path,
        intent: "default",
        acknowledge: "duplicate-risk",
        expectedDigest: digest,
        yes: true,
      },
      [],
      {
        dependencies: {
          unlinkTarget: async (p: string) => {
            await rm(p);
            throw new Error("EIO after unlink");
          },
        },
      },
    );
    expect(committedOnError.exitCode).toBe(1);
    expect(committedOnError.envelope).toMatchObject({
      ok: false,
      error: {
        code: "T3_RESET_FAILED",
        details: { mutationOutcome: "committed", changed: true },
      },
    });

    // 4. Failed unlink where target was replaced by different content -> mutationOutcome: "indeterminate", changed: null
    await writeFile(receiptPath, '{"version":1,"status":"succeeded"}', { mode: 0o600 });
    const legacyDigest = sha256Hex('{"version":1,"status":"succeeded"}');
    const indeterminate = await runJsonReset(
      {
        path,
        intent: "default",
        acknowledge: "legacy-reconciled",
        expectedDigest: legacyDigest,
        yes: true,
      },
      [],
      {
        dependencies: {
          unlinkTarget: async (p: string) => {
            await writeFile(p, '{"version":1,"status":"replaced"}', { mode: 0o600 });
            throw new Error("EIO");
          },
        },
      },
    );
    expect(indeterminate.exitCode).toBe(1);
    expect(indeterminate.envelope).toMatchObject({
      ok: false,
      error: {
        code: "T3_RESET_FAILED",
        details: { mutationOutcome: "indeterminate", changed: null },
      },
    });

    // 5. Post-unlink syncDirectory failure -> T3_RESET_CLEANUP_FAILED, mutationOutcome: "committed", changed: true
    if (process.platform !== "win32") {
      const currentDigest = sha256Hex(await readFile(receiptPath));
      let unlinked = false;
      const syncFail = await runJsonReset(
        {
          path,
          intent: "default",
          acknowledge: "legacy-reconciled",
          expectedDigest: currentDigest,
          yes: true,
        },
        [],
        {
          dependencies: {
            unlinkTarget: async (p: string) => {
              await rm(p);
              unlinked = true;
            },
            syncDirectory: async (dir: string) => {
              if (unlinked && dir === dirname(receiptPath)) {
                throw new Error("EIO on post-unlink fsync dir");
              }
            },
          },
        },
      );
      expect(syncFail.exitCode).toBe(1);
      expect(syncFail.envelope).toMatchObject({
        ok: false,
        error: {
          code: "T3_RESET_CLEANUP_FAILED",
          details: {
            mutationOutcome: "committed",
            changed: true,
            cleanup: { dirSynced: false },
          },
        },
      });
    }
  });

  test("concurrent reset during switch preflight aborts dispatch with T3_RECEIPT_CHANGED_CONCURRENTLY and zero remote commands", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    await dispatchT3Handoff(f.input);
    const initialCommands = f.commands.length;

    // 1. Switch captures admission snapshot BEFORE preflight (observing accepted receipt).
    const admission = await switchT3Admission(path, "default", f.dependencies);
    expect(admission.snapshot.receipt.exists).toBe(true);

    // 2. Operator runs `aw t3 reset --intent default` while switch is in preflight!
    const receiptPath = (await f.receipt()).receiptPath!;
    const digest = sha256Hex(await readFile(receiptPath));
    const resetRes = await runJsonReset({
      path,
      intent: "default",
      acknowledge: "duplicate-risk",
      expectedDigest: digest,
      yes: true,
    });
    expect(resetRes.exitCode).toBe(0);

    // 3. Switch finishes preflight and attempts dispatch -> MUST abort with T3_RECEIPT_CHANGED_CONCURRENTLY!
    await expect(
      dispatchT3Handoff({
        ...f.input,
        expectedSnapshot: admission.snapshot,
      }),
    ).rejects.toMatchObject({ code: "T3_RECEIPT_CHANGED_CONCURRENTLY" });
    expect(f.commands).toHaveLength(initialCommands);
  });

  test("absent-to-absent ABA race (B observes absent -> A dispatches -> reset deletes A -> B enters lock) aborts B with T3_RECEIPT_CHANGED_CONCURRENTLY", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;

    // 1. Process B captures admission snapshot while receipt is ABSENT (generation 0).
    const admissionB = await switchT3Admission(path, "default", f.dependencies);
    expect(admissionB.snapshot).toEqual({ generation: 0, receipt: { exists: false } });

    // 2. Process A dispatches and succeeds (increments generation to 1, creates receipt).
    await dispatchT3Handoff(f.input);
    const afterACommands = f.commands.length;

    // 3. Operator resets A's receipt (increments generation to 2, deletes receipt -> receipt is ABSENT again!).
    const receiptPath = (await f.receipt()).receiptPath!;
    const digest = sha256Hex(await readFile(receiptPath));
    const resetRes = await runJsonReset({
      path,
      intent: "default",
      acknowledge: "duplicate-risk",
      expectedDigest: digest,
      yes: true,
    });
    expect(resetRes.exitCode).toBe(0);

    // 4. Process B finishes preflight and acquires the lock: receipt is absent again,
    //    BUT checkout generation is 2 !== 0 -> MUST abort with T3_RECEIPT_CHANGED_CONCURRENTLY!
    await expect(
      dispatchT3Handoff({
        ...f.input,
        expectedSnapshot: admissionB.snapshot,
      }),
    ).rejects.toMatchObject({ code: "T3_RECEIPT_CHANGED_CONCURRENTLY" });
    expect(f.commands).toHaveLength(afterACommands);
  });

  test("create admission snapshot detects concurrent generation change even for initially absent receipt", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    const createPath = await t3ReceiptPath(path);

    const snapshot = await captureAdmissionSnapshot(createPath, createPath, f.dependencies);
    expect(snapshot).toEqual({ generation: 0, receipt: { exists: false } });

    // Intervening mutation bumps checkout generation under lock.
    const lock = await acquireTwoLayerCheckoutLock(
      createPath,
      {
        command: "create",
        intentId: null,
      },
      f.dependencies,
    );
    await incrementCheckoutGeneration(createPath, f.dependencies);
    await lock.release();

    await expect(
      dispatchT3Handoff({
        branch: "main",
        dryRun: false,
        workspacePath: path,
        request: f.input.request,
        environment: f.input.environment,
        dependencies: f.dependencies,
        expectedSnapshot: snapshot,
      }),
    ).rejects.toMatchObject({ code: "T3_RECEIPT_CHANGED_CONCURRENTLY" });
    expect(f.commands).toHaveLength(0);
  });

  test("contradictory switch receipt (preparing + dispatch.status succeeded) cannot bypass elevated duplicate-risk confirmation", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    await dispatchT3Handoff(f.input);
    const saved = await f.receipt();
    // Corrupt the switch receipt into a contradictory hybrid: native.phase=preparing + dispatch.status=succeeded!
    const contradictory = {
      ...saved,
      status: "failed",
      native: { ...saved.native, phase: "preparing" },
      preparation: { project: "confirmed", thread: "not-attempted" },
      dispatch: { status: "succeeded" },
    };
    await writeFile(saved.receiptPath!, JSON.stringify(contradictory, null, 2), { mode: 0o600 });

    const preview = await runJsonReset({ path, intent: "default", dryRun: true });
    expect(preview.exitCode).toBe(0);
    expect(preview.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "accepted",
        requiredAcknowledge: "duplicate-risk",
        requiresExpectedDigest: true,
      },
    });

    // Contradictory indeterminate hybrid (native.phase=preparing, status=failed, dispatch.status=indeterminate)
    // MUST NEVER be classified as standard-eligible definite-pre-dispatch!
    const contradictoryIndeterminate = {
      ...saved,
      status: "failed",
      native: { ...saved.native, phase: "preparing" },
      preparation: { project: "not-attempted", thread: "not-attempted" },
      dispatch: { status: "indeterminate" },
    };
    await writeFile(saved.receiptPath!, JSON.stringify(contradictoryIndeterminate, null, 2), {
      mode: 0o600,
    });
    const indetPreview = await runJsonReset({ path, intent: "default", dryRun: true });
    expect(indetPreview.exitCode).toBe(0);
    expect(indetPreview.envelope).toMatchObject({
      ok: true,
      data: {
        classification: "corrupt-uncertain",
        requiredAcknowledge: "reconciled-uncertain",
        requiresExpectedDigest: true,
      },
    });
  });

  test("reconciliation defers preflight until Step 6 and fails closed on HTTP 500 instead of downgrading to unverified", async () => {
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    let preflightCalled = 0;

    // 1. Absent target with --t3-reconcile MUST return noop-absent WITHOUT invoking preflightT3Native!
    const absentRes = await runJsonReset(
      { path, intent: "default", t3Reconcile: true, dryRun: true },
      [],
      {
        preflightT3Native: async () => {
          preflightCalled++;
          return f.input.environment;
        },
        dependencies: f.dependencies,
      },
    );
    expect(absentRes.exitCode).toBe(0);
    expect(preflightCalled).toBe(0);

    // 2. Pin mismatch with --t3-reconcile MUST fail T3_RESET_STATE_CHANGED WITHOUT invoking preflightT3Native!
    f.fail("orchestration.launchThread", "after");
    await expect(dispatchT3Handoff(f.input)).rejects.toThrow();
    const pinMismatch = await runJsonReset(
      { path, intent: "default", t3Reconcile: true, expectedDigest: "0".repeat(64), dryRun: true },
      [],
      {
        preflightT3Native: async () => {
          preflightCalled++;
          return f.input.environment;
        },
        dependencies: f.dependencies,
      },
    );
    expect(pinMismatch.exitCode).toBe(1);
    expect((pinMismatch.envelope.error as { code: string }).code).toBe("T3_RESET_STATE_CHANGED");
    expect(preflightCalled).toBe(0);

    // 3. HTTP 500 on thread read fails reconciliation with T3_RECONCILIATION_FAILED (never downgrades to unverified)!
    const origFetch = f.dependencies.fetch!;
    const failing500Deps = {
      ...f.dependencies,
      fetch: async (
        url: Parameters<typeof origFetch>[0],
        init?: Parameters<typeof origFetch>[1],
      ) => {
        if (String(url).includes("/api/orchestration/threads/")) {
          return new Response("server error", { status: 500 });
        }
        return origFetch(url, init);
      },
    };
    const err500 = await runJsonReset(
      { path, intent: "default", t3Reconcile: true, dryRun: true },
      [],
      {
        preflightT3Native: async () => f.input.environment,
        dependencies: failing500Deps,
      },
    );
    expect(err500.exitCode).toBe(1);
    expect((err500.envelope.error as { code: string }).code).toBe("T3_RECONCILIATION_FAILED");
  });

  test("post-release visible-lock dirSync failure reports T3_LOCK_CLEANUP_FAILED instead of false exit 0", async () => {
    if (process.platform === "win32") return;
    const f = await switchFixture(roots);
    const path = f.input.workspacePath;
    await dispatchT3Handoff(f.input);
    const receiptPath = (await f.receipt()).receiptPath!;
    const digest = sha256Hex(await readFile(receiptPath));
    const createDir = dirname(await t3ReceiptPath(path));
    let unlinked = false;

    const res = await runJsonReset(
      {
        path,
        intent: "default",
        acknowledge: "duplicate-risk",
        expectedDigest: digest,
        yes: true,
      },
      [],
      {
        dependencies: {
          unlinkTarget: async (p: string) => {
            await rm(p);
            unlinked = true;
          },
          syncDirectory: async (dir: string) => {
            // Succeed on target receipt dir sync, then fail on visible-lock release dirSync!
            if (unlinked && dir === createDir) {
              throw new Error("EIO on lock release dirSync");
            }
          },
        },
      },
    );
    expect(res.exitCode).toBe(1);
    expect(res.envelope).toMatchObject({
      ok: false,
      error: {
        code: "T3_LOCK_CLEANUP_FAILED",
        details: {
          mutationOutcome: "committed",
          changed: true,
          cleanup: { visibleLockReleased: true, coordLockReleased: true, dirSynced: false },
        },
      },
    });
  });

  test("standalone executeCreate captures admission snapshot before preflight for nonexistent destination and aborts on concurrent generation bump", async () => {
    const { resolveWorkspaceContext } = await import("../../src/lib/workspace-context.ts");
    const { executeCreate } = await import("../../src/commands/create.ts");
    const { canonicalizePlannedPath, t3ReceiptPathForCanonical } =
      await import("../../src/lib/t3-handoff.ts");
    const { planStandaloneWorktreeDestination } = await import("../../src/lib/standalone.ts");

    const f = await switchFixture(roots);
    const root = f.input.workspacePath;
    await mkdir(join(root, ".worktrees"));
    await writeFile(join(root, ".gitignore"), ".worktrees/\n");
    const context = await resolveWorkspaceContext(root);
    if (context.mode !== "standalone") throw new Error("standalone expected");

    const { destination } = planStandaloneWorktreeDestination(context, "aba-standalone");
    const plannedCanonical = await canonicalizePlannedPath(destination);
    const commonDir = dirname(dirname(await t3ReceiptPath(root)));
    const plannedReceipt = t3ReceiptPathForCanonical(plannedCanonical, commonDir);

    // During preflight (after snapshot was captured for the NOT-YET-EXISTING destination!),
    // bump the checkout generation to simulate a concurrent handoff + reset.
    await expect(
      executeCreate(
        "aba-standalone",
        { t3: "task", noHooks: true },
        {
          resolveWorkspaceContext: async () => context,
          preflightT3Native: async () => {
            await incrementCheckoutGeneration(plannedReceipt, f.dependencies);
            return f.input.environment;
          },
          t3: f.dependencies,
        },
      ),
    ).rejects.toMatchObject({ code: "T3_RECEIPT_CHANGED_CONCURRENTLY" });
    expect(f.commands).toHaveLength(0);
  });

  test("argvRequestsJson skips option values so --path -- still sees --json and --intent -j does not trigger JSON", async () => {
    const { argvRequestsJson } = await import("../../src/commands/t3.ts");
    expect(argvRequestsJson(["--path", "--", "--lock", "--json", "--unknown"])).toBe(true);
    expect(argvRequestsJson(["--path", "/repo", "--intent", "-j", "--unknown"])).toBe(false);
    expect(argvRequestsJson(["--path", "--json", "--lock", "--unknown"])).toBe(false);
    expect(argvRequestsJson(["--path", "/repo", "--lock", "-nj", "--unknown"])).toBe(true);
    expect(argvRequestsJson(["--path", "/repo", "--", "--json"])).toBe(false);
  });

  test("configured executeCreate captures admission snapshot for the final shortened parent path (matching child maxPathLength)", async () => {
    const { executeCreate } = await import("../../src/commands/create.ts");
    const { canonicalizePlannedPath, t3ReceiptPathForCanonical } =
      await import("../../src/lib/t3-handoff.ts");
    const { calculateWorktreePathPlan } = await import("../../src/core/worktree.ts");

    const f = await switchFixture(roots);
    const workspaceRoot = f.input.workspacePath;
    const childPath = join(workspaceRoot, "repos", "very-long-child-repository-name");
    await mkdir(childPath, { recursive: true });
    const branchName = "feature/very-long-branch-name-that-triggers-shortening";

    const parentRepo = {
      defaultBranch: "main",
      hasSetupScript: false,
      name: "meta",
      path: workspaceRoot,
    };
    const childRepo = {
      defaultBranch: "main",
      hasSetupScript: false,
      name: "very-long-child-repository-name",
      path: childPath,
    };
    const config = {
      repos: {
        "very-long-child-repository-name": {
          defaultBranch: "main",
          path: "./repos/very-long-child-repository-name",
        },
      },
      reposDir: "./repos",
      version: "1.0.0" as const,
      worktreeNaming: {
        maxPathLength: workspaceRoot.length + 90,
      },
    };
    // Verify the parent-only plan differs from the combined parent+child shortened plan!
    const parentOnlyPlan = await calculateWorktreePathPlan([parentRepo], branchName, config);
    const fullPlan = await calculateWorktreePathPlan(
      [parentRepo, childRepo],
      branchName,
      config,
      parentRepo,
    );
    const shortenedParentPath = fullPlan.get(parentRepo)!.path;
    expect(shortenedParentPath).not.toBe(parentOnlyPlan.get(parentRepo)!.path);

    const shortenedCanonical = await canonicalizePlannedPath(shortenedParentPath);
    const commonDir = dirname(dirname(await t3ReceiptPath(workspaceRoot)));
    const expectedReceiptPath = t3ReceiptPathForCanonical(shortenedCanonical, commonDir);
    // Give the shortened candidate a distinct checkout generation (1 vs 0 on parentOnlyPlan)
    // so the test fails if admission captures a snapshot from the unshortened parent-only path!
    await incrementCheckoutGeneration(expectedReceiptPath, f.dependencies);

    let capturedExpectedPath: string | null = null;
    await expect(
      executeCreate(
        branchName,
        { t3: "task", noHooks: true },
        {
          applyRepositoryFilter: async (_filter, repos) => repos,
          calculateWorktreePathPlan,
          createCoordinatedWorktrees: async () => {
            await mkdir(shortenedParentPath, { recursive: true });
            return {
              errorSummary: null,
              failureCount: 0,
              hookOutcomes: [],
              nextSteps: [],
              repositoryResults: [
                {
                  branchName,
                  duration: 1,
                  error: null,
                  hookOutcomes: [],
                  repository: parentRepo,
                  status: "success",
                  targetAction: "created",
                  warnings: [],
                  worktreePath: shortenedParentPath,
                },
              ],
              rolledBack: false,
              skippedCount: 0,
              successCount: 1,
              targetActionByRepositoryPath: new Map([[workspaceRoot, "created"]]),
              totalDuration: 1,
              totalRepositories: 1,
            };
          },
          discoverRepositories: async () => ({
            duration: 1,
            errors: [],
            repositories: [childRepo],
            scanDepth: 1,
            scannedDirectories: 1,
            workspacePath: join(workspaceRoot, "repos"),
          }),
          dispatchT3Handoff: async (input) => {
            capturedExpectedPath = input.workspacePath;
            expect(input.plannedCanonicalWorkspace).toBe(shortenedCanonical);
            expect(input.expectedSnapshot).toEqual({ generation: 1, receipt: { exists: false } });
            return {
              adapter: "native",
              adapterVersion: "2",
              dispatch: { status: "succeeded" },
              environment: { id: "environment-1", serverVersion: "0.1.15" },
              permission: input.request.permission,
              project: { created: true, id: "project-1", title: "Feature" },
              promptDigest: input.request.promptDigest,
              receiptPath: expectedReceiptPath,
              retry: { guidance: "already running", safe: false },
              status: "succeeded",
              thread: { id: "thread-1", title: "Task" },
              ui: { exactThread: false, kind: "none", mode: "none", status: "skipped" },
              workspacePath: input.workspacePath,
            };
          },
          isGitRepository: async () => true,
          listRegisteredWorktreePaths: async () => [],
          loadConfigWithFallback: async () => ({
            config,
            configPath: join(workspaceRoot, ".arashi", "config.json"),
            source: "local-file",
          }),
          preflightT3Native: async () => f.input.environment,
          reconcileManagedIgnore: async () => ({
            appliedRules: [],
            attempted: false,
            changed: false,
            fileChanges: { local: false, preference: false, tracked: false },
            localExcludePath: join(commonDir, "info", "exclude"),
            paths: [],
            plannedRules: [],
            restored: false,
            scope: "local",
            staleRules: [],
            storedPreference: null,
            trackedIgnorePath: join(workspaceRoot, ".gitignore"),
            warnings: [],
          }),
          resolveCreateInvocationContext: async () => ({
            executionPath: workspaceRoot,
            invocationPath: workspaceRoot,
            repositoryType: "non-bare",
            workspaceRoot,
          }),
          resolveCurrentBranch: async () => "main",
          t3: f.dependencies,
        },
      ),
    ).resolves.toBe(0);
    expect(capturedExpectedPath).toBe(shortenedParentPath);
  });

  test("emitT3ResetCliParseError maps only CommanderError to INVALID_OPTIONS and preserves non-Commander runtime failures as T3_RESET_FAILED", async () => {
    const { CommanderError } = await import("commander");
    const { emitT3ResetCliParseError } = await import("../../src/commands/t3.ts");

    const parseOut: string[] = [];
    const parseExit = emitT3ResetCliParseError(
      ["--path", "/repo", "--lock", "--json", "--unknown"],
      new CommanderError(1, "commander.unknownOption", "error: unknown option '--unknown'"),
      { writeStdout: (s) => parseOut.push(s), writeStderr: () => undefined },
    );
    expect(parseExit).toBe(2);
    expect(JSON.parse(parseOut.join("\n"))).toMatchObject({
      ok: false,
      error: { code: "INVALID_OPTIONS" },
    });

    const runtimeOut: string[] = [];
    const runtimeExit = emitT3ResetCliParseError(
      ["--path", "/repo", "--lock", "--json"],
      new Error("prompt stream broken"),
      { writeStdout: (s) => runtimeOut.push(s), writeStderr: () => undefined },
    );
    expect(runtimeExit).toBe(1);
    expect(JSON.parse(runtimeOut.join("\n"))).toMatchObject({
      ok: false,
      error: {
        code: "T3_RESET_FAILED",
        message: "prompt stream broken",
      },
    });
  });
});
