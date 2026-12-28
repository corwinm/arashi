import { realpath } from "node:fs/promises";
import { readHandoffNamespace, revalidateSwitchGitIdentity } from "./switch-t3-handoff.ts";
import { projectUsesWorkspace, t3ReceiptPath, type T3HandoffDependencies } from "./t3-handoff.ts";
import { inspectLockState } from "./t3-lock.ts";
import { verifyProjection } from "./t3-launch.ts";
import {
  identifier,
  readT3HandoffState,
  withVerifiedT3Session,
  type T3NativeEnvironment,
} from "./t3-native.ts";
import {
  classifyValidReceipt,
  lockResetPolicy,
  type T3ReconciliationEvidence,
} from "./t3-reset.ts";

const shellQuotePath = (targetPath: string, platform: NodeJS.Platform): string =>
  platform === "win32"
    ? `'${targetPath.replaceAll("'", "''")}'`
    : `'${targetPath.replaceAll("'", String.raw`'\''`)}'`;

export async function inspectHandoffs(
  path: string,
  environment?: T3NativeEnvironment,
  dependencies: T3HandoffDependencies = {},
) {
  const workspace = await realpath(path);
  const createPath = await t3ReceiptPath(workspace, dependencies);
  const { entries, identity, lockPath } = await readHandoffNamespace(workspace, dependencies);
  const lockInfo = await inspectLockState(createPath, dependencies);
  const locked = lockInfo.state !== "absent";

  const evidence = new Map<string, T3ReconciliationEvidence>();
  if (environment && entries.length) {
    await withVerifiedT3Session(
      environment,
      workspace,
      dependencies,
      async (request, token) => {
        const { projects } = await readT3HandoffState(environment, dependencies, request, token);
        for (const { receipt } of entries) {
          const ids = receipt.native;
          if (
            !ids ||
            receipt.adapterVersion !== "2" ||
            ids.environmentId !== environment.environmentId
          )
            continue;
          const project = projects.find(
            (item) => item.id === ids.projectId && item.deletedAt === null,
          );
          if (!project || !(await projectUsesWorkspace(project.workspaceRoot, workspace))) continue;
          const key = receipt.receiptPath!;
          if (ids.phase === "preparing") {
            evidence.set(key, "project-confirmed");
            continue;
          }
          try {
            verifyProjection(await request("/api/orchestration/threads/" + ids.threadId), receipt);
            evidence.set(key, "message-confirmed");
          } catch {
            /* Missing or partial history cannot disprove acceptance. */
          }
        }
      },
      "reconciliation",
    );
  }

  const lockPolicy = lockResetPolicy(lockInfo.state);
  const quotedWorkspace = shellQuotePath(workspace, dependencies.platform ?? process.platform);
  const lock = {
    state: lockInfo.state,
    kernelLockHeld: lockInfo.kernelLockHeld,
    digest: lockInfo.digest,
    pidRecycled: lockInfo.pidRecycled,
    owner: lockInfo.owner,
    reset: {
      eligible: lockPolicy.eligible,
      requiredAcknowledge: lockPolicy.requiredAcknowledge,
      suggestedCommand: lockPolicy.eligible
        ? `aw t3 reset --path ${quotedWorkspace} --lock --dry-run`
        : null,
    },
  };

  const receipts = [];
  for (const { intent, receipt, digest, checkoutMatches } of entries) {
    const ids = receipt.native;
    const phase = receipt.adapterVersion === "2" && ids ? ids.phase : "legacy";
    const proof: T3ReconciliationEvidence = environment
      ? (evidence.get(receipt.receiptPath!) ?? "unverified")
      : "not-checked";
    const matches = await revalidateSwitchGitIdentity(workspace, identity, receipt.branch).then(
      () => true,
      () => false,
    );
    const action = locked
      ? "preserve-lock"
      : phase === "accepted" || proof === "message-confirmed"
        ? "do-not-resubmit"
        : phase === "preparing" &&
            matches &&
            checkoutMatches &&
            (!environment || ids?.environmentId === environment.environmentId)
          ? "retry-same-intent-only"
          : "manual-reconciliation";
    const classified = classifyValidReceipt({
      receipt,
      checkoutMatches,
      branchMatches: matches,
      evidence: proof,
    });
    receipts.push({
      intent,
      branch: receipt.branch,
      receiptPath: receipt.receiptPath,
      status: receipt.status,
      phase,
      action,
      evidence: proof,
      branchMatches: matches,
      checkoutMatches,
      environmentId: identifier(ids?.environmentId ?? receipt.environment.id),
      projectId: identifier(ids?.projectId ?? receipt.project.id),
      threadId: identifier(ids?.threadId ?? receipt.thread.id),
      messageId: identifier(ids?.messageId),
      digest,
      reset: {
        eligible: !locked,
        classification: classified.classification,
        requiredAcknowledge: classified.requiredAcknowledge,
        blockedByLock: locked,
      },
    });
  }
  return { workspace, lockPath, locked, lock, receipts };
}
