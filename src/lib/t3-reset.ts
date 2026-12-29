import { realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { JsonWarning } from "./json-output.ts";
import { T3HandoffError } from "./t3-error.ts";
import {
  parseReceiptBytes,
  projectUsesWorkspace,
  standaloneCheckoutKey,
  t3ReceiptPath,
  type T3HandoffDependencies,
  type T3HandoffReceipt,
} from "./t3-handoff.ts";
import {
  acquireCoordKernelLock,
  acquireTwoLayerCheckoutLock,
  assertSafePlainEntry,
  defaultSyncDirectory,
  ensureSafeSidecarDirectories,
  incrementCheckoutGeneration,
  inspectLockState,
  MAX_LOCK_PARSE_BYTES,
  MAX_RECEIPT_PARSE_BYTES,
  parseLockOwnerRecord,
  readCheckoutGeneration,
  readPlainFileBounded,
  t3CheckoutHashFromReceiptPath,
  t3CoordLockPath,
  t3VisibleLockPath,
  UUID_V4_RE,
  validateSidecarDirectoriesIfPresent,
  type InspectedLockInfo,
  type PublicLockOwner,
  type T3KernelLockHandle,
  type T3LockState,
} from "./t3-lock.ts";
import { verifyProjection } from "./t3-launch.ts";
import {
  identifier,
  readT3HandoffState,
  record,
  withVerifiedT3Session,
  type T3NativeEnvironment,
} from "./t3-native.ts";
import { SHA256_HEX_RE } from "./t3-process-identity.ts";
import {
  parseAndValidateSwitchReceiptBytes,
  readHandoffNamespace,
  revalidateSwitchGitIdentity,
  switchGitIdentity,
  validateReceiptRoot,
  validateSwitchT3Intent,
  type SwitchGitIdentity,
} from "./switch-t3-handoff.ts";

export const T3_RESET_ACKNOWLEDGE_REASONS = [
  "no-live-owner",
  "duplicate-risk",
  "reconciled-uncertain",
  "legacy-reconciled",
  "invalid-receipt",
] as const;

export type T3ResetAcknowledgeReason = (typeof T3_RESET_ACKNOWLEDGE_REASONS)[number];

export type T3ReceiptResetClassification =
  | "absent"
  | "definite-pre-dispatch"
  | "accepted"
  | "accepted-reconciled"
  | "submitting-uncertain"
  | "project-requesting-uncertain"
  | "unverified-checkout-or-branch"
  | "legacy"
  | "corrupt-uncertain"
  | "corrupt-invalid";

export type T3ResetClassification = T3LockState | T3ReceiptResetClassification;
export type T3ResetBlocker = null | "T3_LOCK_OWNER_LIVE" | "T3_HANDOFF_LOCKED";
export type T3ResetAction = "would-clear" | "cleared" | "noop-absent" | "blocked";
export type T3ResetMutationOutcome = "unchanged" | "committed" | "indeterminate";
export type T3ReconciliationEvidence =
  | "not-checked"
  | "project-confirmed"
  | "message-confirmed"
  | "unverified";

export interface T3ResetCleanupStatus {
  coordLockReleased: boolean | null;
  visibleLockReleased: boolean | null;
  dirSynced: boolean | null;
  sessionCleaned: boolean | null;
}

export interface T3ResetPublicLock {
  state: T3LockState;
  kernelLockHeld: boolean;
  digest: string | null;
  pidRecycled: boolean;
  owner: PublicLockOwner | null;
}

export interface T3ResetPublicReceipt {
  intent: string | null;
  branch: string;
  status: string;
  phase: "preparing" | "submitting" | "accepted" | "legacy";
  branchMatches: boolean;
  checkoutMatches: boolean | null;
  environmentId: string | null;
  projectId: string | null;
  threadId: string | null;
  messageId: string | null;
}

export interface T3ResetSurvivingReceipt {
  intent: string | null;
  branch: string;
  phase: "preparing" | "submitting" | "accepted" | "legacy";
  status: string;
  digest: string;
}

export interface T3ResetData {
  dryRun: boolean;
  workspace: string;
  target: {
    kind: "lock" | "create" | "intent";
    intentId: string | null;
    path: string;
  };
  classification: T3ResetClassification;
  digest: string | null;
  eligible: boolean;
  readyToApply: boolean;
  blocker: T3ResetBlocker;
  requiredAcknowledge: T3ResetAcknowledgeReason | null;
  acknowledged: T3ResetAcknowledgeReason | null;
  requiresExpectedDigest: boolean;
  reconciliation: {
    checked: boolean;
    evidence: T3ReconciliationEvidence;
  };
  action: T3ResetAction;
  mutationOutcome: T3ResetMutationOutcome;
  changed: boolean | null;
  cleanup: T3ResetCleanupStatus;
  lock: T3ResetPublicLock | null;
  receipt: T3ResetPublicReceipt | null;
  survivingReceipts: T3ResetSurvivingReceipt[] | null;
}

export interface T3ResetErrorDetails {
  classification?: T3ResetClassification;
  requiredAcknowledge?: T3ResetAcknowledgeReason | null;
  providedAcknowledge?: T3ResetAcknowledgeReason | null;
  digest?: string | null;
  blocker?: T3ResetBlocker;
  retainedResetLockPath?: string | null;
  mutationOutcome: T3ResetMutationOutcome;
  changed: boolean | null;
  cleanup: T3ResetCleanupStatus;
}

export type T3ResetOutcome =
  | {
      ok: true;
      exitCode: 0;
      data: T3ResetData;
      warnings: JsonWarning[];
    }
  | {
      ok: false;
      exitCode: 1 | 2;
      error: {
        code: string;
        message: string;
        details: T3ResetErrorDetails;
      };
      warnings: JsonWarning[];
    };

export interface T3ResetRequest {
  path: string;
  target: { kind: "lock" } | { kind: "create" } | { kind: "intent"; intentId: string };
  dryRun: boolean;
  json: boolean;
  yes: boolean;
  interactive: boolean;
  acknowledge?: T3ResetAcknowledgeReason;
  expectedDigest?: string;
  expectedLockId?: string;
  reconcileEnvironment?: T3NativeEnvironment;
  prepareReconcileEnvironment?: () => Promise<T3NativeEnvironment>;
  confirm?: (summary: {
    workspace: string;
    targetKind: "lock" | "create" | "intent";
    intentId: string | null;
    classification: T3ResetClassification;
    requiredAcknowledge: T3ResetAcknowledgeReason | null;
    digest: string | null;
  }) => Promise<boolean>;
  dependencies?: T3ResetDependencies;
}

export interface T3ResetDependencies extends T3HandoffDependencies {
  unlinkTarget?: (path: string) => Promise<void>;
}

const emptyCleanup = (): T3ResetCleanupStatus => ({
  coordLockReleased: null,
  visibleLockReleased: null,
  dirSynced: null,
  sessionCleaned: null,
});

const encodeIntentKey = (intent: string): string =>
  `i-${Buffer.from(intent, "utf8").toString("hex")}`;

export const lockResetPolicy = (
  state: T3LockState,
): {
  eligible: boolean;
  blocker: T3ResetBlocker;
  requiredAcknowledge: T3ResetAcknowledgeReason | null;
} => {
  switch (state) {
    case "absent":
      return { eligible: false, blocker: null, requiredAcknowledge: null };
    case "owner-live":
      return { eligible: false, blocker: "T3_LOCK_OWNER_LIVE", requiredAcknowledge: null };
    case "owner-dead":
      return { eligible: true, blocker: null, requiredAcknowledge: null };
    case "foreign-host":
    case "legacy-empty":
    case "unreadable":
    case "owner-unverified":
      return { eligible: true, blocker: null, requiredAcknowledge: "no-live-owner" };
  }
};

export const classifyValidReceipt = (input: {
  receipt: T3HandoffReceipt;
  checkoutMatches: boolean | null;
  branchMatches: boolean;
  evidence: T3ReconciliationEvidence;
}): {
  classification: T3ReceiptResetClassification;
  requiredAcknowledge: T3ResetAcknowledgeReason | null;
} => {
  const { receipt, checkoutMatches, branchMatches, evidence } = input;
  if (receipt.version === 1 || receipt.adapterVersion !== "2" || !receipt.native) {
    return { classification: "legacy", requiredAcknowledge: "legacy-reconciled" };
  }
  const phase = receipt.native.phase;
  if (
    phase === "accepted" ||
    receipt.status === "succeeded" ||
    receipt.preparation?.thread === "confirmed"
  ) {
    return { classification: "accepted", requiredAcknowledge: "duplicate-risk" };
  }
  if (phase === "submitting") {
    if (evidence === "message-confirmed") {
      return { classification: "accepted-reconciled", requiredAcknowledge: "duplicate-risk" };
    }
    return { classification: "submitting-uncertain", requiredAcknowledge: "reconciled-uncertain" };
  }
  if (receipt.preparation?.project === "requesting") {
    if (evidence === "project-confirmed" && checkoutMatches === true && branchMatches === true) {
      return { classification: "definite-pre-dispatch", requiredAcknowledge: null };
    }
    return {
      classification: "project-requesting-uncertain",
      requiredAcknowledge: "reconciled-uncertain",
    };
  }
  if (receipt.status === "indeterminate" || receipt.dispatch.status === "indeterminate") {
    return { classification: "submitting-uncertain", requiredAcknowledge: "reconciled-uncertain" };
  }
  if (
    receipt.preparation?.thread === "not-attempted" &&
    checkoutMatches === true &&
    branchMatches === true
  ) {
    return { classification: "definite-pre-dispatch", requiredAcknowledge: null };
  }
  return {
    classification: "unverified-checkout-or-branch",
    requiredAcknowledge: "reconciled-uncertain",
  };
};

/**
 * Conservative risk-floor inspection for malformed/unparseable receipt files.
 * Never echoes raw bytes or untrusted field values.
 * Precedence: uncertain > legacy > accepted (incl. preparation.thread === "confirmed") > invalid-receipt.
 */
export const classifyMalformedReceiptBytes = (
  bytes: Buffer | null,
  oversized: boolean,
): {
  classification: "corrupt-uncertain" | "legacy" | "accepted" | "corrupt-invalid";
  requiredAcknowledge: T3ResetAcknowledgeReason;
} => {
  if (oversized || !bytes) {
    return { classification: "corrupt-uncertain", requiredAcknowledge: "reconciled-uncertain" };
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return { classification: "corrupt-uncertain", requiredAcknowledge: "reconciled-uncertain" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { classification: "corrupt-uncertain", requiredAcknowledge: "reconciled-uncertain" };
  }
  const obj = parsed as Record<string, unknown>;
  const native = record(obj.native);
  const preparation = record(obj.preparation);
  const dispatch = record(obj.dispatch);

  const hasUncertainMarker =
    native.phase === "submitting" ||
    preparation.thread === "requesting" ||
    preparation.project === "requesting" ||
    obj.status === "indeterminate" ||
    dispatch.status === "indeterminate";
  if (hasUncertainMarker) {
    return { classification: "corrupt-uncertain", requiredAcknowledge: "reconciled-uncertain" };
  }

  const hasLegacyMarker = obj.version === 1 || "bridgeVersion" in obj || obj.adapterVersion === "1";
  if (hasLegacyMarker) {
    return { classification: "legacy", requiredAcknowledge: "legacy-reconciled" };
  }

  const hasAcceptedMarker =
    native.phase === "accepted" ||
    preparation.thread === "confirmed" ||
    obj.status === "succeeded" ||
    dispatch.status === "succeeded";
  if (hasAcceptedMarker) {
    return { classification: "accepted", requiredAcknowledge: "duplicate-risk" };
  }

  return { classification: "corrupt-invalid", requiredAcknowledge: "invalid-receipt" };
};

const toPublicLock = (info: InspectedLockInfo): T3ResetPublicLock => ({
  state: info.state,
  kernelLockHeld: info.kernelLockHeld,
  digest: info.digest,
  pidRecycled: info.pidRecycled,
  owner: info.owner,
});

const toPublicReceipt = (
  receipt: T3HandoffReceipt,
  intent: string | null,
  branchMatches: boolean,
  checkoutMatches: boolean | null,
): T3ResetPublicReceipt => {
  const ids = receipt.native;
  const phase = receipt.adapterVersion === "2" && ids ? ids.phase : "legacy";
  return {
    intent,
    branch: receipt.branch,
    status: receipt.status,
    phase,
    branchMatches,
    checkoutMatches,
    environmentId: identifier(ids?.environmentId ?? receipt.environment.id),
    projectId: identifier(ids?.projectId ?? receipt.project.id),
    threadId: identifier(ids?.threadId ?? receipt.thread.id),
    messageId: identifier(ids?.messageId),
  };
};

interface ObservedReceiptTarget {
  exists: boolean;
  identity: string | null;
  digest: string | null;
  validReceipt: T3HandoffReceipt | null;
  branchMatches: boolean;
  checkoutMatches: boolean | null;
  malformedClassification: {
    classification: "corrupt-uncertain" | "legacy" | "accepted" | "corrupt-invalid";
    requiredAcknowledge: T3ResetAcknowledgeReason;
  } | null;
}

const sameGitIdentity = (left: SwitchGitIdentity, right: SwitchGitIdentity): boolean =>
  left.commonDirectory === right.commonDirectory &&
  left.gitDirectory === right.gitDirectory &&
  left.device === right.device &&
  left.inode === right.inode;

const observeReceiptTarget = async (input: {
  workspace: string;
  gitIdentity: SwitchGitIdentity;
  createPath: string;
  target: { kind: "create" } | { kind: "intent"; intentId: string };
  deps: T3ResetDependencies;
}): Promise<ObservedReceiptTarget> => {
  const { workspace, gitIdentity, createPath, target, deps } = input;
  const targetFileName = target.kind === "intent" ? `${encodeIntentKey(target.intentId)}.json` : "";
  const targetPath =
    target.kind === "create"
      ? createPath
      : join(`${createPath.slice(0, -5)}.switch`, targetFileName);

  if (target.kind === "intent") {
    await assertSafePlainEntry(`${createPath.slice(0, -5)}.switch`, "directory", true, deps);
  }

  const file = await readPlainFileBounded(targetPath, MAX_RECEIPT_PARSE_BYTES, true, deps);
  if (!file) {
    return {
      exists: false,
      identity: null,
      digest: null,
      validReceipt: null,
      branchMatches: false,
      checkoutMatches: null,
      malformedClassification: null,
    };
  }

  if (file.oversized || !file.bytes) {
    return {
      exists: true,
      identity: file.identity,
      digest: file.digest,
      validReceipt: null,
      branchMatches: false,
      checkoutMatches: null,
      malformedClassification: classifyMalformedReceiptBytes(null, true),
    };
  }

  if (target.kind === "create") {
    const parsed = parseReceiptBytes(file.bytes, targetPath);
    if (!parsed || parsed.workspacePath !== workspace) {
      return {
        exists: true,
        identity: file.identity,
        digest: file.digest,
        validReceipt: null,
        branchMatches: false,
        checkoutMatches: null,
        malformedClassification: classifyMalformedReceiptBytes(file.bytes, false),
      };
    }
    const checkoutMatches = parsed.standaloneKey
      ? parsed.standaloneKey === standaloneCheckoutKey(gitIdentity)
      : null;
    const branchMatches = await revalidateSwitchGitIdentity(
      workspace,
      gitIdentity,
      parsed.branch,
    ).then(
      () => true,
      () => false,
    );
    return {
      exists: true,
      identity: file.identity,
      digest: file.digest,
      validReceipt: parsed,
      branchMatches,
      checkoutMatches,
      malformedClassification: null,
    };
  }

  let parsedSwitch: ReturnType<typeof parseAndValidateSwitchReceiptBytes> | null = null;
  try {
    parsedSwitch = parseAndValidateSwitchReceiptBytes(file.bytes, {
      path: targetPath,
      fileName: targetFileName,
      workspace,
      identity: gitIdentity,
      mode: "inspection",
    });
  } catch {
    parsedSwitch = null;
  }
  if (!parsedSwitch || parsedSwitch.intentId !== target.intentId) {
    return {
      exists: true,
      identity: file.identity,
      digest: file.digest,
      validReceipt: null,
      branchMatches: false,
      checkoutMatches: null,
      malformedClassification: classifyMalformedReceiptBytes(file.bytes, false),
    };
  }
  const checkoutMatches = sameGitIdentity(parsedSwitch.selectedGitIdentity, gitIdentity);
  const branchMatches = await revalidateSwitchGitIdentity(
    workspace,
    gitIdentity,
    parsedSwitch.branch,
  ).then(
    () => true,
    () => false,
  );
  return {
    exists: true,
    identity: file.identity,
    digest: file.digest,
    validReceipt: parsedSwitch,
    branchMatches,
    checkoutMatches,
    malformedClassification: null,
  };
};

const reconcileSingleReceipt = async (
  workspace: string,
  receipt: T3HandoffReceipt | null,
  environment: T3NativeEnvironment,
  deps: T3ResetDependencies,
): Promise<{ evidence: T3ReconciliationEvidence; sessionCleaned: boolean }> => {
  if (!receipt || receipt.adapterVersion !== "2" || !receipt.native) {
    return { evidence: "unverified", sessionCleaned: true };
  }
  const ids = receipt.native;
  if (ids.environmentId !== environment.environmentId) {
    return { evidence: "unverified", sessionCleaned: true };
  }
  let evidence: T3ReconciliationEvidence = "unverified";
  await withVerifiedT3Session(
    environment,
    workspace,
    deps,
    async (request, token) => {
      let projects: Awaited<ReturnType<typeof readT3HandoffState>>["projects"];
      try {
        ({ projects } = await readT3HandoffState(environment, deps, request, token));
      } catch {
        throw new T3HandoffError(
          "T3_RECONCILIATION_FAILED",
          "Failed to read T3 project state during reconciliation; preserve all receipts and retry.",
        );
      }
      const project = projects.find((item) => item.id === ids.projectId && item.deletedAt === null);
      if (!project || !(await projectUsesWorkspace(project.workspaceRoot, workspace))) {
        return;
      }
      if (ids.phase === "preparing") {
        evidence = "project-confirmed";
        return;
      }
      let threadResponse: Record<string, unknown>;
      try {
        threadResponse = await request(`/api/orchestration/threads/${ids.threadId}`);
      } catch (error) {
        // Only a clean 404 thread-not-found indicates missing history (`unverified`).
        // Transport, auth, timeout, or server errors MUST fail reconciliation closed.
        if (
          error instanceof T3HandoffError &&
          error.code === "T3_HTTP_FAILED" &&
          error.details.status === 404
        ) {
          evidence = "unverified";
          return;
        }
        throw new T3HandoffError(
          "T3_RECONCILIATION_FAILED",
          "Failed to read T3 thread state during reconciliation; preserve all receipts and retry.",
        );
      }
      try {
        verifyProjection(threadResponse, receipt);
        evidence = "message-confirmed";
      } catch (error) {
        if (error instanceof T3HandoffError && error.code === "T3_DISPATCH_UNCERTAIN") {
          evidence = "unverified";
          return;
        }
        throw new T3HandoffError(
          "T3_RECONCILIATION_FAILED",
          "T3 thread projection could not be verified during reconciliation; preserve all receipts.",
        );
      }
    },
    "reconciliation",
  );
  return { evidence, sessionCleaned: true };
};

const readSurvivingReceiptsSummary = async (
  workspace: string,
  deps: T3ResetDependencies,
  warnings: JsonWarning[],
): Promise<T3ResetSurvivingReceipt[] | null> => {
  try {
    const ns = await readHandoffNamespace(workspace, deps);
    const items: T3ResetSurvivingReceipt[] = [];
    for (const { intent, receipt, digest } of ns.entries) {
      const ids = receipt.native;
      const phase = receipt.adapterVersion === "2" && ids ? ids.phase : "legacy";
      items.push({
        intent,
        branch: receipt.branch,
        phase,
        status: receipt.status,
        digest,
      });
    }
    return items;
  } catch {
    warnings.push({
      code: "T3_SURVIVING_RECEIPTS_UNREADABLE",
      message:
        "Lock removal succeeded, but one or more surviving receipts could not be read. Inspect the checkout before retrying.",
    });
    return null;
  }
};

const probeFailedUnlink = async (
  targetPath: string,
  expectedIdentity: string,
  expectedDigest: string,
  maxBytes: number,
  deps: T3ResetDependencies,
): Promise<{ mutationOutcome: T3ResetMutationOutcome; changed: boolean | null }> => {
  try {
    const after = await readPlainFileBounded(targetPath, maxBytes, true, deps);
    if (!after) {
      return { mutationOutcome: "committed", changed: true };
    }
    if (after.identity === expectedIdentity && after.digest === expectedDigest) {
      return { mutationOutcome: "unchanged", changed: false };
    }
    return { mutationOutcome: "indeterminate", changed: null };
  } catch {
    return { mutationOutcome: "indeterminate", changed: null };
  }
};

export const runT3Reset = async (request: T3ResetRequest): Promise<T3ResetOutcome> => {
  const deps: T3ResetDependencies = request.dependencies ?? {};
  const warnings: JsonWarning[] = [];
  const cleanup = emptyCleanup();

  const fail = (
    exitCode: 1 | 2,
    code: string,
    message: string,
    extra: Partial<T3ResetErrorDetails> = {},
  ): T3ResetOutcome => ({
    ok: false,
    exitCode,
    error: {
      code,
      message,
      details: {
        mutationOutcome: extra.mutationOutcome ?? "unchanged",
        changed: extra.changed !== undefined ? extra.changed : false,
        cleanup: { ...cleanup },
        ...extra,
      },
    },
    warnings,
  });

  // Step 1: validate input constraints (intent / pins / acknowledge) defensively.
  if (request.target.kind === "intent") {
    try {
      validateSwitchT3Intent(request.target.intentId);
    } catch (error) {
      return fail(
        2,
        "INVALID_OPTIONS",
        error instanceof Error ? error.message : "Invalid T3 intent ID.",
      );
    }
  }
  if (
    request.acknowledge !== undefined &&
    !T3_RESET_ACKNOWLEDGE_REASONS.includes(request.acknowledge)
  ) {
    return fail(2, "INVALID_OPTIONS", `Invalid --acknowledge reason: ${request.acknowledge}.`);
  }
  if (request.expectedDigest !== undefined && !SHA256_HEX_RE.test(request.expectedDigest)) {
    return fail(
      2,
      "INVALID_OPTIONS",
      "--expected-digest must be a 64-character lowercase hexadecimal SHA-256 digest.",
    );
  }
  if (request.expectedLockId !== undefined) {
    if (request.target.kind !== "lock") {
      return fail(2, "INVALID_OPTIONS", "--expected-lock-id is only allowed with --lock.");
    }
    if (!UUID_V4_RE.test(request.expectedLockId)) {
      return fail(2, "INVALID_OPTIONS", "--expected-lock-id must be a valid canonical UUID v4.");
    }
  }
  if (
    (request.reconcileEnvironment || request.prepareReconcileEnvironment) &&
    request.target.kind === "lock"
  ) {
    return fail(2, "INVALID_OPTIONS", "--t3-reconcile is only allowed with --create or --intent.");
  }

  // Step 2: resolve checkout, validate storage & generation file & kernel lock availability.
  let workspace: string;
  let gitIdentity: SwitchGitIdentity;
  let createPath: string;
  try {
    workspace = await realpath(request.path);
    gitIdentity = await switchGitIdentity(workspace);
    createPath = await t3ReceiptPath(workspace, deps);
    await validateReceiptRoot(createPath, deps);
    await validateSidecarDirectoriesIfPresent(createPath, deps);
    await readCheckoutGeneration(createPath, deps);
  } catch (error) {
    const code = error instanceof T3HandoffError ? error.code : "T3_WORKSPACE_UNVERIFIED";
    const message =
      error instanceof T3HandoffError
        ? error.message
        : "Cannot verify selected checkout or T3 handoff storage.";
    return fail(1, code, message);
  }

  const targetPath =
    request.target.kind === "lock"
      ? t3VisibleLockPath(createPath)
      : request.target.kind === "create"
        ? createPath
        : join(
            `${createPath.slice(0, -5)}.switch`,
            `${encodeIntentKey(request.target.intentId)}.json`,
          );

  const targetDescriptor = {
    kind: request.target.kind,
    intentId: request.target.kind === "intent" ? request.target.intentId : null,
    path: targetPath,
  };

  // Observe initial lock state (non-creating read-only Layer 1 probe).
  let lockInfo: InspectedLockInfo;
  try {
    lockInfo = await inspectLockState(createPath, deps);
  } catch (error) {
    const code = error instanceof T3HandoffError ? error.code : "T3_RECEIPT_UNSAFE";
    const message =
      error instanceof T3HandoffError ? error.message : "Unable to inspect checkout lock state.";
    return fail(1, code, message);
  }

  // ==========================================================================
  // LOCK TARGET PATH (--lock)
  // ==========================================================================
  if (request.target.kind === "lock") {
    // Step 3: Pin evaluation (evaluated before live-lock preview and absent no-op).
    if (request.expectedDigest !== undefined) {
      if (!lockInfo.digest || lockInfo.digest !== request.expectedDigest) {
        return fail(
          1,
          "T3_RESET_STATE_CHANGED",
          "Observed lock digest does not match --expected-digest.",
          { classification: lockInfo.state, digest: lockInfo.digest },
        );
      }
    }
    if (request.expectedLockId !== undefined) {
      if (!lockInfo.lockId || lockInfo.lockId !== request.expectedLockId) {
        return fail(
          1,
          "T3_RESET_STATE_CHANGED",
          "Observed lock ID does not match --expected-lock-id.",
          { classification: lockInfo.state, digest: lockInfo.digest },
        );
      }
    }

    // Step 4: kernelLockHeld === true takes precedence over absent .json.lock!
    if (lockInfo.kernelLockHeld) {
      if (request.dryRun) {
        return {
          ok: true,
          exitCode: 0,
          data: {
            dryRun: true,
            workspace,
            target: targetDescriptor,
            classification: "owner-live",
            digest: lockInfo.digest,
            eligible: false,
            readyToApply: false,
            blocker: "T3_LOCK_OWNER_LIVE",
            requiredAcknowledge: null,
            acknowledged: request.acknowledge ?? null,
            requiresExpectedDigest: false,
            reconciliation: { checked: false, evidence: "not-checked" },
            action: "blocked",
            mutationOutcome: "unchanged",
            changed: false,
            cleanup,
            lock: toPublicLock(lockInfo),
            receipt: null,
            survivingReceipts: null,
          },
          warnings,
        };
      }
      return fail(
        1,
        "T3_LOCK_OWNER_LIVE",
        "A live Arashi process currently holds this checkout's kernel lock. Wait for it to finish or stop it before resetting.",
        {
          classification: "owner-live",
          digest: lockInfo.digest,
          blocker: "T3_LOCK_OWNER_LIVE",
        },
      );
    }

    // Step 5: Absent lock with no expected pins -> idempotent no-op.
    if (lockInfo.state === "absent") {
      return {
        ok: true,
        exitCode: 0,
        data: {
          dryRun: request.dryRun,
          workspace,
          target: targetDescriptor,
          classification: "absent",
          digest: null,
          eligible: false,
          readyToApply: false,
          blocker: null,
          requiredAcknowledge: null,
          acknowledged: request.acknowledge ?? null,
          requiresExpectedDigest: false,
          reconciliation: { checked: false, evidence: "not-checked" },
          action: "noop-absent",
          mutationOutcome: "unchanged",
          changed: false,
          cleanup,
          lock: toPublicLock(lockInfo),
          receipt: null,
          survivingReceipts: null,
        },
        warnings,
      };
    }

    const policy = lockResetPolicy(lockInfo.state);

    // Step 7: Live owner detected via Layer 2 PID/start-time.
    if (policy.blocker === "T3_LOCK_OWNER_LIVE") {
      if (request.dryRun) {
        return {
          ok: true,
          exitCode: 0,
          data: {
            dryRun: true,
            workspace,
            target: targetDescriptor,
            classification: lockInfo.state,
            digest: lockInfo.digest,
            eligible: false,
            readyToApply: false,
            blocker: "T3_LOCK_OWNER_LIVE",
            requiredAcknowledge: null,
            acknowledged: request.acknowledge ?? null,
            requiresExpectedDigest: false,
            reconciliation: { checked: false, evidence: "not-checked" },
            action: "blocked",
            mutationOutcome: "unchanged",
            changed: false,
            cleanup,
            lock: toPublicLock(lockInfo),
            receipt: null,
            survivingReceipts: null,
          },
          warnings,
        };
      }
      return fail(
        1,
        "T3_LOCK_OWNER_LIVE",
        "The lock owner process is still alive on this host. Wait for it to finish or stop it before resetting.",
        {
          classification: lockInfo.state,
          digest: lockInfo.digest,
          blocker: "T3_LOCK_OWNER_LIVE",
        },
      );
    }

    // Step 8: Unexpected --acknowledge on standard-eligible target (`owner-dead`).
    if (policy.requiredAcknowledge === null && request.acknowledge !== undefined) {
      return fail(
        2,
        "INVALID_OPTIONS",
        `--acknowledge ${request.acknowledge} is not valid for a standard-eligible ${lockInfo.state} lock.`,
        {
          classification: lockInfo.state,
          requiredAcknowledge: null,
          providedAcknowledge: request.acknowledge,
          digest: lockInfo.digest,
        },
      );
    }

    const elevated = policy.requiredAcknowledge !== null;
    const ackMatches = !elevated || request.acknowledge === policy.requiredAcknowledge;
    const nonInteractive = request.json || !request.interactive;
    const requiresExpectedDigest = elevated && nonInteractive;
    const digestPinned = !requiresExpectedDigest || request.expectedDigest === lockInfo.digest;
    const readyToApply = ackMatches && digestPinned && (!nonInteractive || request.yes);

    if (request.dryRun) {
      return {
        ok: true,
        exitCode: 0,
        data: {
          dryRun: true,
          workspace,
          target: targetDescriptor,
          classification: lockInfo.state,
          digest: lockInfo.digest,
          eligible: true,
          readyToApply,
          blocker: null,
          requiredAcknowledge: policy.requiredAcknowledge,
          acknowledged: request.acknowledge ?? null,
          requiresExpectedDigest,
          reconciliation: { checked: false, evidence: "not-checked" },
          action: "would-clear",
          mutationOutcome: "unchanged",
          changed: false,
          cleanup,
          lock: toPublicLock(lockInfo),
          receipt: null,
          survivingReceipts: null,
        },
        warnings,
      };
    }

    // Step 9: Missing/mismatched --acknowledge.
    if (elevated && !ackMatches) {
      return fail(
        2,
        "T3_RESET_ACKNOWLEDGE_REQUIRED",
        `Clearing a ${lockInfo.state} lock requires --acknowledge ${policy.requiredAcknowledge}.`,
        {
          classification: lockInfo.state,
          requiredAcknowledge: policy.requiredAcknowledge,
          providedAcknowledge: request.acknowledge ?? null,
          digest: lockInfo.digest,
        },
      );
    }

    // Step 10: Non-interactive/JSON elevated reset requires --expected-digest.
    if (requiresExpectedDigest && !request.expectedDigest) {
      return fail(
        2,
        "T3_RESET_DIGEST_REQUIRED",
        `Non-interactive elevated reset requires --expected-digest ${lockInfo.digest}.`,
        {
          classification: lockInfo.state,
          requiredAcknowledge: policy.requiredAcknowledge,
          providedAcknowledge: request.acknowledge ?? null,
          digest: lockInfo.digest,
        },
      );
    }

    // Step 11: Non-interactive/JSON requires -y/--yes.
    if (nonInteractive && !request.yes) {
      return fail(
        2,
        "T3_RESET_CONFIRMATION_REQUIRED",
        "Non-interactive reset requires --yes (-y) to confirm deletion.",
        {
          classification: lockInfo.state,
          requiredAcknowledge: policy.requiredAcknowledge,
          providedAcknowledge: request.acknowledge ?? null,
          digest: lockInfo.digest,
        },
      );
    }

    // Step 12: Interactive confirmation (default No) when -y omitted.
    if (!request.yes) {
      if (!request.confirm) {
        return fail(
          2,
          "T3_RESET_CONFIRMATION_REQUIRED",
          "Interactive confirmation is unavailable; rerun with --yes.",
          { classification: lockInfo.state, digest: lockInfo.digest },
        );
      }
      const confirmed = await request.confirm({
        workspace,
        targetKind: "lock",
        intentId: null,
        classification: lockInfo.state,
        requiredAcknowledge: policy.requiredAcknowledge,
        digest: lockInfo.digest,
      });
      if (!confirmed) {
        return fail(2, "T3_RESET_CANCELLED", "Reset cancelled by user; no files were modified.", {
          classification: lockInfo.state,
          digest: lockInfo.digest,
        });
      }
    }

    // Step 13: Acquire Layer 1, re-verify under our own held lock, unlink, fsync, release Layer 1.
    let coordHandle: T3KernelLockHandle;
    try {
      await ensureSafeSidecarDirectories(createPath, deps);
      const coordPath = t3CoordLockPath(createPath);
      coordHandle = await acquireCoordKernelLock(coordPath, deps);
    } catch (error) {
      const code =
        error instanceof T3HandoffError && error.code === "T3_HANDOFF_LOCKED"
          ? "T3_LOCK_OWNER_LIVE"
          : error instanceof T3HandoffError
            ? error.code
            : "T3_LOCK_UNSUPPORTED";
      const message =
        code === "T3_LOCK_OWNER_LIVE"
          ? "A live Arashi process acquired this checkout's kernel lock concurrently."
          : error instanceof Error
            ? error.message
            : "Unable to acquire coordination lock for reset.";
      return fail(1, code, message, {
        classification: lockInfo.state,
        digest: lockInfo.digest,
        blocker: code === "T3_LOCK_OWNER_LIVE" ? "T3_LOCK_OWNER_LIVE" : null,
      });
    }

    const releaseCoord = async (): Promise<void> => {
      try {
        await coordHandle.release();
        cleanup.coordLockReleased = true;
      } catch {
        cleanup.coordLockReleased = false;
      }
    };

    try {
      // Re-verify inside our own held Layer 1 lock (skipKernelProbe: true!).
      const rechecked = await inspectLockState(createPath, deps, { skipKernelProbe: true });
      if (rechecked.state === "owner-live") {
        await releaseCoord();
        return fail(
          1,
          "T3_LOCK_OWNER_LIVE",
          "The lock owner became live before removal; lock preserved.",
          {
            classification: "owner-live",
            digest: rechecked.digest,
            blocker: "T3_LOCK_OWNER_LIVE",
          },
        );
      }
      if (
        rechecked.state === "absent" ||
        rechecked.fileIdentity !== lockInfo.fileIdentity ||
        rechecked.digest !== lockInfo.digest ||
        rechecked.lockId !== lockInfo.lockId ||
        rechecked.state !== lockInfo.state
      ) {
        await releaseCoord();
        return fail(
          1,
          "T3_RESET_STATE_CHANGED",
          "Lock file changed concurrently before removal; preserved current state.",
          {
            classification: rechecked.state,
            digest: rechecked.digest,
          },
        );
      }

      const unlinkFn = deps.unlinkTarget ?? ((p: string) => rm(p));
      try {
        await unlinkFn(targetPath);
      } catch {
        const probed = await probeFailedUnlink(
          targetPath,
          lockInfo.fileIdentity!,
          lockInfo.digest!,
          MAX_LOCK_PARSE_BYTES,
          deps,
        );
        await releaseCoord();
        return fail(
          1,
          "T3_RESET_FAILED",
          probed.mutationOutcome === "committed"
            ? "Lock removal reported an error but the target lock is no longer present."
            : probed.mutationOutcome === "unchanged"
              ? "Failed to remove lock file; target lock remains unchanged."
              : "Failed to remove lock file and final lock state could not be verified.",
          {
            classification: lockInfo.state,
            digest: lockInfo.digest,
            mutationOutcome: probed.mutationOutcome,
            changed: probed.changed,
          },
        );
      }

      // Target lock is now committed deleted!
      let postUnlinkFailure: string | null = null;
      if ((deps.platform ?? process.platform) !== "win32") {
        try {
          await (deps.syncDirectory ?? defaultSyncDirectory)(dirname(targetPath));
          cleanup.dirSynced = true;
        } catch {
          cleanup.dirSynced = false;
          postUnlinkFailure = "T3_RESET_CLEANUP_FAILED";
        }
      } else {
        cleanup.dirSynced = true;
      }

      await releaseCoord();
      if (cleanup.coordLockReleased === false) {
        postUnlinkFailure = "T3_LOCK_CLEANUP_FAILED";
      }

      if (postUnlinkFailure) {
        return fail(
          1,
          postUnlinkFailure,
          "Target lock was removed, but post-unlink cleanup failed.",
          {
            classification: lockInfo.state,
            digest: lockInfo.digest,
            mutationOutcome: "committed",
            changed: true,
          },
        );
      }

      const survivingReceipts = await readSurvivingReceiptsSummary(workspace, deps, warnings);
      return {
        ok: true,
        exitCode: 0,
        data: {
          dryRun: false,
          workspace,
          target: targetDescriptor,
          classification: lockInfo.state,
          digest: lockInfo.digest,
          eligible: true,
          readyToApply: true,
          blocker: null,
          requiredAcknowledge: policy.requiredAcknowledge,
          acknowledged: request.acknowledge ?? null,
          requiresExpectedDigest,
          reconciliation: { checked: false, evidence: "not-checked" },
          action: "cleared",
          mutationOutcome: "committed",
          changed: true,
          cleanup,
          lock: toPublicLock(lockInfo),
          receipt: null,
          survivingReceipts,
        },
        warnings,
      };
    } catch (error) {
      await releaseCoord();
      const code = error instanceof T3HandoffError ? error.code : "T3_RESET_FAILED";
      const message =
        error instanceof Error ? error.message : "Failed while resetting checkout lock.";
      return fail(1, code, message, {
        classification: lockInfo.state,
        digest: lockInfo.digest,
      });
    }
  }

  // ==========================================================================
  // RECEIPT TARGET PATH (--create | --intent <id>)
  // ==========================================================================
  let observed: ObservedReceiptTarget;
  try {
    observed = await observeReceiptTarget({
      workspace,
      gitIdentity,
      createPath,
      target: request.target,
      deps,
    });
  } catch (error) {
    const code = error instanceof T3HandoffError ? error.code : "T3_RECEIPT_UNSAFE";
    const message =
      error instanceof T3HandoffError ? error.message : "Unable to inspect targeted T3 receipt.";
    return fail(1, code, message);
  }

  // Step 3: Pin evaluation (`--expected-digest`) before absent no-op, reconciliation, blockers, and flags.
  if (request.expectedDigest !== undefined) {
    if (!observed.exists || observed.digest !== request.expectedDigest) {
      const mismatchClassification: T3ReceiptResetClassification = !observed.exists
        ? "absent"
        : observed.validReceipt
          ? classifyValidReceipt({
              receipt: observed.validReceipt,
              checkoutMatches: observed.checkoutMatches,
              branchMatches: observed.branchMatches,
              evidence: "not-checked",
            }).classification
          : observed.malformedClassification!.classification;
      return fail(
        1,
        "T3_RESET_STATE_CHANGED",
        "Observed receipt digest does not match --expected-digest.",
        {
          classification: mismatchClassification,
          digest: observed.digest,
        },
      );
    }
  }

  // Step 5: Absent receipt with no expected pin -> idempotent no-op.
  if (!observed.exists) {
    return {
      ok: true,
      exitCode: 0,
      data: {
        dryRun: request.dryRun,
        workspace,
        target: targetDescriptor,
        classification: "absent",
        digest: null,
        eligible: false,
        readyToApply: false,
        blocker: null,
        requiredAcknowledge: null,
        acknowledged: request.acknowledge ?? null,
        requiresExpectedDigest: false,
        reconciliation: { checked: false, evidence: "not-checked" },
        action: "noop-absent",
        mutationOutcome: "unchanged",
        changed: false,
        cleanup,
        lock: lockInfo.state === "absent" ? null : toPublicLock(lockInfo),
        receipt: null,
        survivingReceipts: null,
      },
      warnings,
    };
  }

  // Step 6: Optional `--t3-reconcile` (deferred until after Steps 1–5; requires verified session cleanup!).
  let reconciliationChecked = false;
  let reconciliationEvidence: T3ReconciliationEvidence = "not-checked";
  if (request.reconcileEnvironment || request.prepareReconcileEnvironment) {
    reconciliationChecked = true;
    try {
      const env = request.reconcileEnvironment ?? (await request.prepareReconcileEnvironment!());
      const reconciled = await reconcileSingleReceipt(workspace, observed.validReceipt, env, deps);
      reconciliationEvidence = reconciled.evidence;
      cleanup.sessionCleaned = reconciled.sessionCleaned;
    } catch (error) {
      const code = error instanceof T3HandoffError ? error.code : "T3_RECONCILIATION_FAILED";
      cleanup.sessionCleaned = code === "T3_AUTH_CLEANUP_FAILED" ? false : null;
      const message =
        error instanceof T3HandoffError
          ? error.message
          : "T3 reconciliation failed; no receipt was modified.";
      return fail(1, code, message, { digest: observed.digest });
    }
  }

  const classified = observed.validReceipt
    ? classifyValidReceipt({
        receipt: observed.validReceipt,
        checkoutMatches: observed.checkoutMatches,
        branchMatches: observed.branchMatches,
        evidence: reconciliationEvidence,
      })
    : observed.malformedClassification!;

  const publicReceipt = observed.validReceipt
    ? toPublicReceipt(
        observed.validReceipt,
        request.target.kind === "intent" ? request.target.intentId : null,
        observed.branchMatches,
        observed.checkoutMatches,
      )
    : null;

  // Step 7: Checkout lock blocker (`T3_HANDOFF_LOCKED`) — receipt reset NEVER auto-clears locks!
  if (lockInfo.state !== "absent") {
    if (request.dryRun) {
      return {
        ok: true,
        exitCode: 0,
        data: {
          dryRun: true,
          workspace,
          target: targetDescriptor,
          classification: classified.classification,
          digest: observed.digest,
          eligible: false,
          readyToApply: false,
          blocker: "T3_HANDOFF_LOCKED",
          requiredAcknowledge: classified.requiredAcknowledge,
          acknowledged: request.acknowledge ?? null,
          requiresExpectedDigest:
            classified.requiredAcknowledge !== null && (request.json || !request.interactive),
          reconciliation: { checked: reconciliationChecked, evidence: reconciliationEvidence },
          action: "blocked",
          mutationOutcome: "unchanged",
          changed: false,
          cleanup,
          lock: toPublicLock(lockInfo),
          receipt: publicReceipt,
          survivingReceipts: null,
        },
        warnings,
      };
    }
    return fail(
      1,
      "T3_HANDOFF_LOCKED",
      "Checkout is locked. Inspect the lock owner and clear any verified stale lock with `aw t3 reset --path <checkout> --lock` first.",
      {
        classification: classified.classification,
        requiredAcknowledge: classified.requiredAcknowledge,
        digest: observed.digest,
        blocker: "T3_HANDOFF_LOCKED",
      },
    );
  }

  // Step 8: Unexpected --acknowledge on standard-eligible receipt (`definite-pre-dispatch`).
  if (classified.requiredAcknowledge === null && request.acknowledge !== undefined) {
    return fail(
      2,
      "INVALID_OPTIONS",
      `--acknowledge ${request.acknowledge} is not valid for a standard-eligible ${classified.classification} receipt.`,
      {
        classification: classified.classification,
        requiredAcknowledge: null,
        providedAcknowledge: request.acknowledge,
        digest: observed.digest,
      },
    );
  }

  const elevated = classified.requiredAcknowledge !== null;
  const ackMatches = !elevated || request.acknowledge === classified.requiredAcknowledge;
  const nonInteractive = request.json || !request.interactive;
  const requiresExpectedDigest = elevated && nonInteractive;
  const digestPinned = !requiresExpectedDigest || request.expectedDigest === observed.digest;
  const readyToApply = ackMatches && digestPinned && (!nonInteractive || request.yes);

  if (request.dryRun) {
    return {
      ok: true,
      exitCode: 0,
      data: {
        dryRun: true,
        workspace,
        target: targetDescriptor,
        classification: classified.classification,
        digest: observed.digest,
        eligible: true,
        readyToApply,
        blocker: null,
        requiredAcknowledge: classified.requiredAcknowledge,
        acknowledged: request.acknowledge ?? null,
        requiresExpectedDigest,
        reconciliation: { checked: reconciliationChecked, evidence: reconciliationEvidence },
        action: "would-clear",
        mutationOutcome: "unchanged",
        changed: false,
        cleanup,
        lock: null,
        receipt: publicReceipt,
        survivingReceipts: null,
      },
      warnings,
    };
  }

  // Step 9: Missing/mismatched --acknowledge.
  if (elevated && !ackMatches) {
    return fail(
      2,
      "T3_RESET_ACKNOWLEDGE_REQUIRED",
      `Clearing a ${classified.classification} receipt requires --acknowledge ${classified.requiredAcknowledge}.`,
      {
        classification: classified.classification,
        requiredAcknowledge: classified.requiredAcknowledge,
        providedAcknowledge: request.acknowledge ?? null,
        digest: observed.digest,
      },
    );
  }

  // Step 10: Non-interactive/JSON elevated reset requires --expected-digest.
  if (requiresExpectedDigest && !request.expectedDigest) {
    return fail(
      2,
      "T3_RESET_DIGEST_REQUIRED",
      `Non-interactive elevated reset requires --expected-digest ${observed.digest}.`,
      {
        classification: classified.classification,
        requiredAcknowledge: classified.requiredAcknowledge,
        providedAcknowledge: request.acknowledge ?? null,
        digest: observed.digest,
      },
    );
  }

  // Step 11: Non-interactive/JSON requires -y/--yes.
  if (nonInteractive && !request.yes) {
    return fail(
      2,
      "T3_RESET_CONFIRMATION_REQUIRED",
      "Non-interactive reset requires --yes (-y) to confirm deletion.",
      {
        classification: classified.classification,
        requiredAcknowledge: classified.requiredAcknowledge,
        providedAcknowledge: request.acknowledge ?? null,
        digest: observed.digest,
      },
    );
  }

  // Step 12: Interactive confirmation (default No) when -y omitted.
  if (!request.yes) {
    if (!request.confirm) {
      return fail(
        2,
        "T3_RESET_CONFIRMATION_REQUIRED",
        "Interactive confirmation is unavailable; rerun with --yes.",
        { classification: classified.classification, digest: observed.digest },
      );
    }
    const confirmed = await request.confirm({
      workspace,
      targetKind: request.target.kind,
      intentId: request.target.kind === "intent" ? request.target.intentId : null,
      classification: classified.classification,
      requiredAcknowledge: classified.requiredAcknowledge,
      digest: observed.digest,
    });
    if (!confirmed) {
      return fail(2, "T3_RESET_CANCELLED", "Reset cancelled by user; no files were modified.", {
        classification: classified.classification,
        digest: observed.digest,
      });
    }
  }

  // Step 13: Acquire Layer 1 + Layer 2 (`command: "reset"`), re-verify under our own held lock,
  // increment `.gen.json` BEFORE `unlink`, unlink target receipt, fsync dir, release locks.
  let acquiredLock: Awaited<ReturnType<typeof acquireTwoLayerCheckoutLock>>;
  try {
    acquiredLock = await acquireTwoLayerCheckoutLock(
      createPath,
      {
        command: "reset",
        intentId: request.target.kind === "intent" ? request.target.intentId : null,
      },
      deps,
    );
  } catch (error) {
    const code = error instanceof T3HandoffError ? error.code : "T3_HANDOFF_LOCKED";
    const message =
      error instanceof Error
        ? error.message
        : "Checkout became locked before receipt reset could proceed.";
    return fail(1, code, message, {
      classification: classified.classification,
      digest: observed.digest,
      blocker: code === "T3_HANDOFF_LOCKED" ? "T3_HANDOFF_LOCKED" : null,
    });
  }

  const releaseBothLocks = async (): Promise<{
    retainedLock: string | null;
    failed: boolean;
  }> => {
    const result = await acquiredLock.releaseDetailed();
    cleanup.visibleLockReleased = result.visibleLockReleased;
    cleanup.coordLockReleased = result.coordLockReleased;
    if (result.dirSynced === false) {
      cleanup.dirSynced = false;
    }
    if (!result.error) {
      return { retainedLock: null, failed: false };
    }
    if (!result.visibleLockReleased) {
      const visibleAfter = await readPlainFileBounded(
        acquiredLock.lockPath,
        MAX_LOCK_PARSE_BYTES,
        true,
        deps,
      ).catch(() => null);
      const stillOurs =
        visibleAfter &&
        !visibleAfter.oversized &&
        visibleAfter.bytes &&
        parseLockOwnerRecord(visibleAfter.bytes, t3CheckoutHashFromReceiptPath(createPath))
          ?.lockId === acquiredLock.lockId;
      return { retainedLock: stillOurs ? acquiredLock.lockPath : null, failed: true };
    }
    return { retainedLock: null, failed: true };
  };

  try {
    await validateReceiptRoot(createPath, deps);
    const recheckedIdentity = await switchGitIdentity(workspace);
    const rechecked = await observeReceiptTarget({
      workspace,
      gitIdentity: recheckedIdentity,
      createPath,
      target: request.target,
      deps,
    });
    const recheckedClassified = rechecked.exists
      ? rechecked.validReceipt
        ? classifyValidReceipt({
            receipt: rechecked.validReceipt,
            checkoutMatches: rechecked.checkoutMatches,
            branchMatches: rechecked.branchMatches,
            evidence: reconciliationEvidence,
          })
        : rechecked.malformedClassification!
      : null;

    if (
      !rechecked.exists ||
      rechecked.identity !== observed.identity ||
      rechecked.digest !== observed.digest ||
      rechecked.checkoutMatches !== observed.checkoutMatches ||
      rechecked.branchMatches !== observed.branchMatches ||
      !recheckedClassified ||
      recheckedClassified.classification !== classified.classification ||
      recheckedClassified.requiredAcknowledge !== classified.requiredAcknowledge
    ) {
      const { retainedLock } = await releaseBothLocks();
      return fail(
        1,
        "T3_RESET_STATE_CHANGED",
        "Target receipt or checkout state changed concurrently before removal; no receipt was deleted.",
        {
          classification: recheckedClassified?.classification ?? "absent",
          digest: rechecked.digest,
          mutationOutcome: "unchanged",
          changed: false,
          retainedResetLockPath: retainedLock,
        },
      );
    }

    // Atomically increment & fsync `.gen.json` BEFORE `unlink` so a generation write
    // failure aborts with zero receipt deletion, and any committed deletion is already ABA-protected.
    try {
      await incrementCheckoutGeneration(createPath, deps);
    } catch {
      const { retainedLock } = await releaseBothLocks();
      return fail(
        1,
        "T3_RESET_FAILED",
        "Failed to advance checkout generation before receipt removal; target receipt remains unchanged.",
        {
          classification: classified.classification,
          digest: observed.digest,
          mutationOutcome: "unchanged",
          changed: false,
          retainedResetLockPath: retainedLock,
        },
      );
    }

    const unlinkFn = deps.unlinkTarget ?? ((p: string) => rm(p));
    try {
      await unlinkFn(targetPath);
    } catch {
      const probed = await probeFailedUnlink(
        targetPath,
        observed.identity!,
        observed.digest!,
        MAX_RECEIPT_PARSE_BYTES,
        deps,
      );
      const { retainedLock } = await releaseBothLocks();
      return fail(
        1,
        "T3_RESET_FAILED",
        probed.mutationOutcome === "committed"
          ? "Receipt removal reported an error but the target receipt is no longer present."
          : probed.mutationOutcome === "unchanged"
            ? "Failed to remove receipt file; target receipt remains unchanged."
            : "Failed to remove receipt file and final receipt state could not be verified.",
        {
          classification: classified.classification,
          digest: observed.digest,
          mutationOutcome: probed.mutationOutcome,
          changed: probed.changed,
          retainedResetLockPath: retainedLock,
        },
      );
    }

    // Receipt deletion is committed!
    let postUnlinkFailure: string | null = null;
    if ((deps.platform ?? process.platform) !== "win32") {
      try {
        await (deps.syncDirectory ?? defaultSyncDirectory)(dirname(targetPath));
        cleanup.dirSynced = true;
      } catch {
        cleanup.dirSynced = false;
        postUnlinkFailure = "T3_RESET_CLEANUP_FAILED";
      }
    } else {
      cleanup.dirSynced = true;
    }

    const lockRelease = await releaseBothLocks();
    if (
      lockRelease.failed ||
      lockRelease.retainedLock ||
      cleanup.visibleLockReleased === false ||
      cleanup.coordLockReleased === false
    ) {
      postUnlinkFailure = "T3_LOCK_CLEANUP_FAILED";
    }

    if (postUnlinkFailure) {
      return fail(
        1,
        postUnlinkFailure,
        "Target receipt was removed, but post-unlink cleanup failed.",
        {
          classification: classified.classification,
          digest: observed.digest,
          mutationOutcome: "committed",
          changed: true,
          retainedResetLockPath: lockRelease.retainedLock,
        },
      );
    }

    return {
      ok: true,
      exitCode: 0,
      data: {
        dryRun: false,
        workspace,
        target: targetDescriptor,
        classification: classified.classification,
        digest: observed.digest,
        eligible: true,
        readyToApply: true,
        blocker: null,
        requiredAcknowledge: classified.requiredAcknowledge,
        acknowledged: request.acknowledge ?? null,
        requiresExpectedDigest,
        reconciliation: { checked: reconciliationChecked, evidence: reconciliationEvidence },
        action: "cleared",
        mutationOutcome: "committed",
        changed: true,
        cleanup,
        lock: null,
        receipt: publicReceipt,
        survivingReceipts: null,
      },
      warnings,
    };
  } catch (error) {
    const { retainedLock } = await releaseBothLocks();
    const code = error instanceof T3HandoffError ? error.code : "T3_RESET_FAILED";
    const message =
      error instanceof Error ? error.message : "Failed while resetting targeted T3 receipt.";
    return fail(1, code, message, {
      classification: classified.classification,
      digest: observed.digest,
      mutationOutcome: "unchanged",
      changed: false,
      retainedResetLockPath: retainedLock,
    });
  }
};
