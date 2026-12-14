import { realpath } from "node:fs/promises";
import { readHandoffNamespace, revalidateSwitchGitIdentity } from "./switch-t3-handoff.ts";
import {
  standaloneCheckoutKey,
  projectUsesWorkspace,
  type T3HandoffDependencies,
} from "./t3-handoff.ts";
import { verifyProjection } from "./t3-launch.ts";
import {
  identifier,
  readT3HandoffState,
  withVerifiedT3Session,
  type T3NativeEnvironment,
} from "./t3-native.ts";

export async function inspectHandoffs(
  path: string,
  environment?: T3NativeEnvironment,
  dependencies: T3HandoffDependencies = {},
) {
  const workspace = await realpath(path);
  const { entries, identity, lockPath, locked } = await readHandoffNamespace(
    workspace,
    dependencies,
  );
  const evidence = new Map<string, string>();
  if (environment && entries.length) {
    await withVerifiedT3Session(environment, workspace, dependencies, async (request, token) => {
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
    });
  }
  const receipts = [];
  for (const { intent, receipt } of entries) {
    const ids = receipt.native;
    const phase = receipt.adapterVersion === "2" && ids ? ids.phase : "legacy";
    const proof = environment
      ? (evidence.get(receipt.receiptPath!) ?? "unverified")
      : "not-checked";
    const matches = await revalidateSwitchGitIdentity(workspace, identity, receipt.branch).then(
      () => true,
      () => false,
    );
    const checkoutMatches =
      !receipt.standaloneKey || receipt.standaloneKey === standaloneCheckoutKey(identity);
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
    });
  }
  return { workspace, lockPath, locked, receipts };
}
