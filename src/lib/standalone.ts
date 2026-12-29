import { randomUUID } from "node:crypto";
import { access, realpath, rmdir } from "fs/promises";
import { dirname, join, relative, resolve } from "path";
import { standaloneIgnoreLayout } from "./worktree-location.ts";
import { exec } from "./git.ts";
import { parseGitIgnoreVerbose } from "./git-ignore.ts";
import {
  executeHook,
  buildRemoveHookOperationData,
  mapHookExecutionResult,
  mapHookSkippedOutcome,
  resolveScopedLifecycleHookLocations,
  validateHook,
} from "./hooks.ts";
import type { HookInputMode, LifecycleHookOutcome } from "./hooks.ts";
import type { StandaloneWorkspaceContext } from "./workspace-context.ts";
import type { CreateBaseResolutionPlan } from "./create-base.ts";

export class StandaloneDestinationNotIgnoredError extends Error {
  readonly code = "STANDALONE_DESTINATION_NOT_IGNORED";
  readonly destination: string;
  readonly details: {
    destination: string;
    effectiveIgnore: { ignored: false; pattern: null; source: null };
    mode: "standalone";
    mutation: { branch: false; config: false; ignore: false; worktree: false };
    repairCommands: string[];
  };
  constructor(destination: string, ignoreRule = ".worktrees/") {
    super(
      `Standalone worktree destination is not ignored: ${destination}. Run "aw init --zero-config" or add ${ignoreRule} to the repository-local exclude file.`,
    );
    this.destination = destination;
    this.details = {
      destination,
      effectiveIgnore: { ignored: false, pattern: null, source: null },
      mode: "standalone",
      mutation: { branch: false, config: false, ignore: false, worktree: false },
      repairCommands: ["aw init --zero-config"],
    };
    this.name = "StandaloneDestinationNotIgnoredError";
  }
}

export class StandaloneHookError extends Error {
  readonly code = "STANDALONE_HOOK_FAILED";
  readonly details: { hookName: string; hookOutcomes: LifecycleHookOutcome[]; scriptPath: string };

  constructor(hookName: string, scriptPath: string, hookOutcomes: LifecycleHookOutcome[]) {
    super(`Standalone ${hookName} hook failed: ${scriptPath}`);
    this.details = { hookName, hookOutcomes, scriptPath };
    this.name = "StandaloneHookError";
  }
}

export async function runStandaloneGlobalHooks(
  context: StandaloneWorkspaceContext,
  hookName: string,
  branch: string | null,
  worktreePath: string,
  skipHooks: boolean,
  quiet = false,
  continueOnFailure = false,
  hookInputMode: HookInputMode = "unavailable",
): Promise<LifecycleHookOutcome[]> {
  if (skipHooks) return [];
  const outcomes: LifecycleHookOutcome[] = [];
  const locations = await resolveScopedLifecycleHookLocations({
    globalOnly: true,
    hookName,
    targetRepositories: [context.repository],
    workspaceRoot: context.mainRoot,
  });
  for (const hook of locations.filter((candidate) => candidate.scope.startsWith("global-"))) {
    if (!hook.scriptPath) {
      const mapping = mapHookSkippedOutcome("not_found", "Hook script not found");
      outcomes.push({
        executionPath: hook.executionPath,
        hookName,
        hookStatus: mapping.hookStatus,
        message: mapping.message,
        reasonCode: mapping.reasonCode,
        repositoryId: context.repository.name,
        scope: hook.scope,
        sourceKind: "file",
        sourceOwnerKind: "user-global",
        sourceOwnerName: null,
        sourceScriptPath: null,
        targetRepositoryName: context.repository.name,
        targetRepositoryPath: context.mainRoot,
        targetWorktreePath: worktreePath,
        workspaceMode: "standalone",
      });
      continue;
    }

    const validation = await validateHook(hook.scriptPath);
    if (!validation.valid) {
      const outcome: LifecycleHookOutcome = {
        executionPath: hook.executionPath,
        hookName,
        hookStatus: "failure",
        message: validation.error ?? "Hook validation failed",
        reasonCode: validation.reasonCode ?? "validation_failed",
        repositoryId: context.repository.name,
        scope: hook.scope,
        sourceKind: "file",
        sourceOwnerKind: "user-global",
        sourceOwnerName: null,
        sourceScriptPath: hook.scriptPath,
        targetRepositoryName: context.repository.name,
        targetRepositoryPath: context.mainRoot,
        targetWorktreePath: worktreePath,
        workspaceMode: "standalone",
      };
      outcomes.push(outcome);
      if (!continueOnFailure) throw new StandaloneHookError(hookName, hook.scriptPath, outcomes);
      continue;
    }

    const operationData = hookName.endsWith("-remove")
      ? buildRemoveHookOperationData({
          mainRepoPath: context.mainRoot,
          targets: [
            {
              branchName: branch,
              repository: context.repository.name,
              worktreePath,
            },
          ],
        })
      : {
          BRANCH_NAME: branch ?? "",
          REPO_NAME: context.repository.name,
          WORKSPACE_MODE: "standalone",
          WORKTREE_PATH: worktreePath,
        };
    if (branch === null) delete operationData.BRANCH_NAME;
    operationData.REPO_NAME = context.repository.name;
    operationData.REPO_PATH = context.mainRoot;
    operationData.WORKTREE_PATH = worktreePath;
    const result = await executeHook({
      context: {
        hookName,
        hookScope: hook.scope,
        operationData,
        repoPath: context.mainRoot,
        sourceScriptPath: hook.scriptPath,
        mainRepoPath: context.mainRoot,
        targetRepoName: context.repository.name,
        targetRepoPath: context.mainRoot,
        targetWorktreePath: worktreePath,
        workspaceMode: "standalone",
      },
      hookName,
      hookInputMode,
      quiet,
      scriptPath: hook.scriptPath,
    });
    const mapping = mapHookExecutionResult(result);
    outcomes.push({
      durationMs: mapping.durationMs,
      executionPath: hook.executionPath,
      hookName,
      hookStatus: mapping.hookStatus,
      message:
        mapping.hookStatus === "failure" && result.stderr.trim()
          ? result.stderr.trim()
          : mapping.message,
      reasonCode: mapping.reasonCode,
      repositoryId: context.repository.name,
      scope: hook.scope,
      sourceKind: "file",
      sourceOwnerKind: "user-global",
      sourceOwnerName: null,
      sourceScriptPath: hook.scriptPath,
      targetRepositoryName: context.repository.name,
      targetRepositoryPath: context.mainRoot,
      targetWorktreePath: worktreePath,
      workspaceMode: "standalone",
    });
    if (!result.success && (!continueOnFailure || result.signalCode === "SIGINT")) {
      throw new StandaloneHookError(hookName, hook.scriptPath, outcomes);
    }
  }
  return outcomes;
}

export async function preflightStandaloneGlobalHooks(
  context: StandaloneWorkspaceContext,
  hookNames: string[],
  branch: string | null,
  worktreePath: string,
): Promise<void> {
  for (const hookName of hookNames) {
    let locations;
    try {
      locations = await resolveScopedLifecycleHookLocations({
        globalOnly: true,
        hookName,
        targetRepositories: [context.repository],
        workspaceRoot: context.mainRoot,
      });
    } catch (error) {
      const outcome: LifecycleHookOutcome = {
        executionPath: context.mainRoot,
        hookName,
        hookStatus: "failure",
        message: error instanceof Error ? error.message : String(error),
        reasonCode: "validation_failed",
        repositoryId: context.repository.name,
        scope: "global-shared",
        sourceKind: "file",
        sourceOwnerKind: "user-global",
        sourceOwnerName: null,
        sourceScriptPath: null,
        targetRepositoryName: context.repository.name,
        targetRepositoryPath: context.mainRoot,
        targetWorktreePath: worktreePath,
        workspaceMode: "standalone",
      };
      throw new StandaloneHookError(hookName, "", [outcome]);
    }
    for (const location of locations.filter((candidate) => candidate.scope.startsWith("global-"))) {
      if (!location.scriptPath) continue;
      const validation = await validateHook(location.scriptPath);
      if (validation.valid) continue;
      const outcome: LifecycleHookOutcome = {
        executionPath: location.executionPath,
        hookName,
        hookStatus: "failure",
        message: validation.error ?? "Hook validation failed",
        reasonCode: validation.reasonCode ?? "validation_failed",
        repositoryId: context.repository.name,
        scope: location.scope,
        sourceKind: "file",
        sourceOwnerKind: "user-global",
        sourceOwnerName: null,
        sourceScriptPath: location.scriptPath,
        targetRepositoryName: context.repository.name,
        targetRepositoryPath: context.mainRoot,
        targetWorktreePath: worktreePath,
        workspaceMode: "standalone",
      };
      throw new StandaloneHookError(hookName, location.scriptPath, [outcome]);
    }
  }
}

export async function standaloneWorktrees(context: StandaloneWorkspaceContext) {
  const result = await exec(
    ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"],
    context.mainRoot,
  );
  const records: Array<{
    branch: string | null;
    head: string;
    path: string;
    pruneReason?: string;
  }> = [];
  let current: (typeof records)[number] | null = null;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { branch: null, head: "", path: line.slice(9) };
      records.push(current);
    } else if (current && line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (current && line.startsWith("branch refs/heads/")) current.branch = line.slice(18);
    else if (current && line.startsWith("prunable")) {
      current.pruneReason = line.slice("prunable".length).trim() || "stale worktree metadata";
    }
  }
  return records;
}

export interface EffectiveIgnoreEvidence {
  ignored: boolean;
  line?: number;
  pattern: string | null;
  source: string | null;
}

export async function inspectStandaloneIgnore(
  context: StandaloneWorkspaceContext,
  destination: string,
): Promise<EffectiveIgnoreEvidence> {
  try {
    const result = await exec(
      ["check-ignore", "--no-index", "--verbose", destination],
      context.mainRoot,
    );
    const evidence = parseGitIgnoreVerbose(result.stdout);
    return {
      ignored: evidence.ignored,
      ...(evidence.line === undefined ? {} : { line: evidence.line }),
      pattern: evidence.pattern,
      source: evidence.source,
    };
  } catch {
    return { ignored: false, pattern: null, source: null };
  }
}

const missingDestinationParents = async (base: string, destination: string): Promise<string[]> => {
  const branchParent = dirname(destination);
  const branchRelative = relative(base, branchParent);
  if (!branchRelative || branchRelative.startsWith("..")) return [];
  const missing: string[] = [];
  let current = base;
  for (const segment of branchRelative.split(/[\\/]/)) {
    current = resolve(current, segment);
    try {
      await access(current);
    } catch {
      missing.push(current);
    }
  }
  return missing;
};

export function planStandaloneWorktreeDestination(
  context: StandaloneWorkspaceContext,
  branch: string,
): { worktreesBase: string; destination: string } {
  const worktreesBase =
    context.effective?.worktreesBase ??
    resolve(context.mainRoot, context.config.worktreesDir ?? ".worktrees");
  const branchComponent =
    context.config.worktreeNaming?.branchSlashes === "flatten"
      ? branch.replaceAll("/", "-")
      : branch;
  const namespace =
    context.config.worktreeNaming?.style === "repo-branch"
      ? `${context.repository.name}-${branchComponent}`
      : branchComponent;
  return {
    worktreesBase,
    destination: join(worktreesBase, ...namespace.split("/")),
  };
}

export async function createStandaloneWorktree(
  context: StandaloneWorkspaceContext,
  branch: string,
  dryRun = false,
  options: {
    createBasePlan?: CreateBaseResolutionPlan;
    onCheckoutPrepared?: (path: string) => Promise<void>;
    reuseDestination?: (path: string) => boolean;
    hookInputMode?: HookInputMode;
    quiet?: boolean;
    skipHooks?: boolean;
  } = {},
) {
  await exec(["check-ref-format", "--branch", branch], context.mainRoot);
  const canonicalRepositoryPath = options.createBasePlan
    ? await realpath(context.mainRoot)
    : undefined;
  const baseResolution = canonicalRepositoryPath
    ? options.createBasePlan?.byCanonicalPath.get(canonicalRepositoryPath)
    : undefined;
  if (options.createBasePlan && !baseResolution) {
    throw new Error(
      `Standalone repository is missing immutable create-base plan entry for '${context.mainRoot}'`,
    );
  }
  const { worktreesBase, destination } = planStandaloneWorktreeDestination(context, branch);
  const { applicable: baseIsInsideRepository, rule: ignoreRule } = standaloneIgnoreLayout(
    context.mainRoot,
    worktreesBase,
  );
  const effectiveIgnore = baseIsInsideRepository
    ? await inspectStandaloneIgnore(context, destination)
    : { ignored: true, pattern: null, source: null };
  if (!effectiveIgnore.ignored) {
    throw new StandaloneDestinationNotIgnoredError(destination, ignoreRule);
  }
  const maxPathLength = context.config.worktreeNaming?.maxPathLength;
  if (maxPathLength !== undefined && destination.length > maxPathLength) {
    throw new Error(
      `Standalone worktree path exceeds configured limit ${maxPathLength}: '${destination}'. Use a shorter worktreesDir, branch name, or a larger worktreeNaming.maxPathLength.`,
    );
  }
  let localBranchExists = true;
  try {
    await exec(["show-ref", "--verify", `refs/heads/${branch}`], context.mainRoot);
  } catch {
    localBranchExists = false;
  }
  let branchSource: string | null = localBranchExists ? branch : null;
  let reusedRemoteBranch = false;
  if (!localBranchExists && !baseResolution) {
    const remotes = await exec(
      ["for-each-ref", "--format=%(refname:short)", `refs/remotes/*/${branch}`],
      context.mainRoot,
    );
    const remoteBranches = remotes.stdout.split(/\r?\n/).filter(Boolean);
    branchSource =
      remoteBranches.find((candidate) => candidate === `origin/${branch}`) ??
      remoteBranches[0] ??
      null;
    reusedRemoteBranch = branchSource !== null;
  }
  const ownedParents = await missingDestinationParents(worktreesBase, destination);
  const hookOutcomes: LifecycleHookOutcome[] = [];
  const reusedCheckout = options.reuseDestination?.(destination) ?? false;
  if (!dryRun && !reusedCheckout) {
    if (options.skipHooks !== true) {
      await preflightStandaloneGlobalHooks(
        context,
        ["pre-create", "post-create"],
        branch,
        destination,
      );
    }
    try {
      hookOutcomes.push(
        ...(await runStandaloneGlobalHooks(
          context,
          "pre-create",
          branch,
          destination,
          options.skipHooks === true,
          options.quiet === true,
          false,
          options.hookInputMode,
        )),
      );
    } catch (error) {
      if (error instanceof StandaloneHookError) {
        error.details.hookOutcomes = [...hookOutcomes, ...error.details.hookOutcomes];
      }
      throw error;
    }
    // Git can register a worktree before a failing post-checkout hook returns.
    // The lock reason identifies this add even when the command rejects.
    const reason = "arashi-create-" + randomUUID();
    let unlocked = false;
    try {
      const start = baseResolution?.resolvedOid ?? branchSource;
      const target = localBranchExists
        ? [destination, branch]
        : ["-b", branch, destination, ...(start ? [start] : [])];
      await exec(["worktree", "add", "--lock", "--reason", reason, ...target], context.mainRoot);
      await options.onCheckoutPrepared?.(destination);
      await exec(["worktree", "unlock", destination], context.mainRoot);
      unlocked = true;
      hookOutcomes.push(
        ...(await runStandaloneGlobalHooks(
          context,
          "post-create",
          branch,
          destination,
          options.skipHooks === true,
          options.quiet === true,
          false,
          options.hookInputMode,
        )),
      );
    } catch (error) {
      try {
        if (!unlocked) {
          const physical = await realpath(destination);
          const list = await exec(["worktree", "list", "--porcelain", "-z"], context.mainRoot);
          const owned = list.stdout.split("\0\0").some((entry) => {
            const fields = entry.split("\0");
            return (
              fields[0] === "worktree " + physical &&
              fields.includes("locked " + reason) &&
              fields.includes("branch refs/heads/" + branch)
            );
          });
          if (owned) {
            await exec(["worktree", "unlock", destination], context.mainRoot);
            unlocked = true;
          }
        }
        if (unlocked) {
          await exec(["worktree", "remove", "--force", destination], context.mainRoot);
          if (!localBranchExists) await exec(["branch", "-D", branch], context.mainRoot);
        }
      } catch {
        // Preserve uncertain ownership and the original creation error.
      }
      for (const parent of ownedParents.toReversed()) {
        try {
          await rmdir(parent);
        } catch {
          // Preserve non-empty, pre-existing, or surviving-worktree parent paths.
        }
      }
      if (error instanceof StandaloneHookError) {
        error.details.hookOutcomes = [...hookOutcomes, ...error.details.hookOutcomes];
      }
      throw error;
    }
  }
  return {
    ...(reusedCheckout ? { reusedCheckout } : {}),
    branchName: branch,
    branchSource,
    targetAction: localBranchExists ? ("reused" as const) : ("created" as const),
    dryRun,
    mode: "standalone" as const,
    repositoryPath: context.mainRoot,
    reusedRemoteBranch,
    workspaceRoot: context.mainRoot,
    worktreePath: destination,
    effectiveIgnore,
    hookOutcomes,
  };
}
