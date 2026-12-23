import { Command } from "commander";
import { execFile } from "child_process";
import { promisify } from "util";
import { basename, isAbsolute, join, relative, resolve } from "path";
import { chmod, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { normalizeConfig } from "../lib/config.ts";
import { normalizeLifecyclePath } from "../lib/hooks.ts";
import type { Config } from "../lib/config.ts";
import {
  canonicalPhysicalPath,
  discoverAllWorktrees,
  isDescendantWorktreePath,
} from "../core/remove.ts";
import {
  createJsonErrorEnvelope,
  createJsonSuccessEnvelope,
  writeJsonEnvelope,
} from "../lib/json-output.ts";
import { confirm, input, select } from "../lib/prompts.ts";
import { executeRemove } from "./remove.ts";
import type { FinishRemoveGate } from "./remove.ts";
import type { RemovalSummary } from "../types/remove.ts";
import { isValidGitBranchNameLiteral, normalizeLogicalBranchName } from "../lib/git-branch-name.ts";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (
    await run("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "core.untrackedCache",
        GIT_CONFIG_VALUE_1: "false",
      },
    })
  ).stdout.replace(/\s+$/, "");
const gitValue = async (cwd: string, ...args: string[]) => (await git(cwd, ...args)).trim();
// Git status may execute clean/process filters for paths it inspects. Resolve the
// effective attributes without running a filter, including global and worktree attrs.
const assertNoExecutableFilters = async (cwd: string): Promise<void> => {
  let configured: string;
  try {
    configured = await git(
      cwd,
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|process)$",
    );
  } catch (error) {
    if (Number((error as NodeJS.ErrnoException).code) === 1) return;
    throw error; // config errors are unsafe too
  }
  const filters = new Set<string>();
  for (const key of configured.split("\0")) {
    const match = /^filter\.(.*)\.(?:clean|process)$/i.exec(key);
    if (match) filters.add(match[1]);
  }
  if (!filters.size) return;
  const paths = [
    ...new Set(
      (await git(cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"))
        .split("\0")
        .filter(Boolean),
    ),
  ];
  for (let offset = 0; offset < paths.length; offset += 64) {
    const attrs = (
      await git(cwd, "check-attr", "-z", "filter", "--", ...paths.slice(offset, offset + 64))
    ).split("\0");
    for (let index = 0; index + 2 < attrs.length; index += 3) {
      if (filters.has(attrs[index + 2])) throw new Error("EXECUTABLE_FILTER_UNSAFE");
    }
  }
};
const oid = (value: string): boolean => /^[a-f0-9]{40,64}$/.test(value);
const safeLabel = (value: string): string | null =>
  /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value) && !value.includes("..") ? value : null;
const displayLabel = (value: string): string => safeLabel(value) ?? "[redacted]";
const displayPath = (value: string): string => (value === "." ? "." : displayLabel(value));
const within = (ancestor: string, candidate: string): boolean =>
  ancestor === candidate || isDescendantWorktreePath(ancestor, candidate);
export const contextualFinishCandidates = <T extends { path: string }>(
  candidates: T[],
  context: string,
  canonicalize: (path: string) => string = canonicalPhysicalPath,
): T[] => candidates.filter((entry) => within(canonicalize(entry.path), canonicalize(context)));
export const validManualRemote = async (source: string, remote: string): Promise<boolean> =>
  remote.length > 0 &&
  !remote.startsWith("-") &&
  (await gitValue(source, "remote")).split("\n").includes(remote);
export const finishHookPath = (
  value: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  const normalized = normalizeLifecyclePath(value);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
};
const reason = (code: string) => code;
export const validManualBaseRef = (ref: string): boolean =>
  ref.startsWith("refs/heads/") && isValidGitBranchNameLiteral(ref.slice("refs/heads/".length));
// Carry presentation details through the screened copy without changing the JSON contract.
const localFiles = Symbol("localFiles");
export interface FinishRepository {
  [localFiles]?: { ignored: boolean; untracked: boolean };
  repository: string;
  path: string | null;
  head: string | null;
  branch: string | null;
  dirty: boolean | null;
  dirtyDetails: { staged: boolean; unstaged: boolean; untracked: boolean } | null;
  upstream: { oid: string | null; ahead: number | null; behind: number | null } | null;
  base: {
    mode: "local" | "remote";
    source: "repository-config" | "workspace-config" | "omitted" | "manual";
    remote: string | null;
    ref: string | null;
    oid: string | null;
  };
  integration: "proven" | "unknown" | "manually-confirmed" | "not-finished";
  integrationEvidence: {
    source: "git-ancestry" | "manual" | "none";
    fresh: boolean;
    correlation: "not-attempted" | "matched" | "unavailable";
  };
  reasons: string[];
}
export interface FinishReport {
  target: string;
  dryRun: boolean;
  readiness: "ready" | "blocked" | "unknown";
  repositories: FinishRepository[];
  nonparticipants: string[];
  blockers: string[];
  warnings: string[];
  confirmations: string[];
  cleanupPlan: {
    operations: {
      repository: string;
      type: "worktree_remove" | "branch_delete";
      path: string | null;
      branch: string | null;
      status: "pending";
    }[];
    hooks: unknown[];
    keepBranches: boolean;
  } | null;
  cleanupResult: unknown;
}
interface AssessmentOptions {
  dryRun?: boolean;
  keepBranches?: boolean;
  manualTargets?: Record<string, { remote: string | null; ref: string }>;
}
const assessedConfiguration = new WeakMap<FinishReport, string>();
const assessedBases = new WeakMap<FinishReport, string>();
const readFinishConfig = async (root: string): Promise<Config> =>
  normalizeConfig(JSON.parse(await readFile(join(root, ".arashi", "config.json"), "utf8")));
const registered = async (main: string, name: string) =>
  discoverAllWorktrees([{ name, path: main }], { strict: true });
// Only the disposable repository owns this configuration. Never pass expanded URLs to fetch.
const privateRemote = async (directory: string, url: string): Promise<void> => {
  const path = join(directory, "config");
  const config = await readFile(path, "utf8");
  const clean = config.replace(/\n\[remote "finish-source"\]\n\s*url = [^\n]*\n/g, "");
  await chmod(path, 0o600);
  await writeFile(path, `${clean}\n[remote "finish-source"]\n\turl = ${JSON.stringify(url)}\n`, {
    mode: 0o600,
  });
};
const gh = async (...args: string[]): Promise<string> =>
  (await run("gh", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 8000 })).stdout;
const githubIdentity = (url: string): string | null => {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url,
    );
  return match?.[1]?.toLowerCase() ?? null;
};
export async function correlateGithub(
  headUrl: string,
  branch: string,
  headOid: string,
  baseUrl: string,
  baseRef: string,
  _baseOid: string,
  reachable: (mergeOid: string) => Promise<boolean>,
  invoke: (...args: string[]) => Promise<string> = gh,
): Promise<FinishRepository["integrationEvidence"]["correlation"]> {
  const identity = githubIdentity(headUrl);
  if (!identity || identity !== githubIdentity(baseUrl) || !baseRef.startsWith("refs/heads/"))
    return "not-attempted";
  try {
    await invoke("auth", "status", "-h", "github.com");
    const candidates: unknown[] = [];
    for (let page = 1; page <= 3; page++) {
      const endpoint = `repos/${identity}/pulls?state=closed&head=${encodeURIComponent(identity.split("/")[0] + ":" + branch)}&base=${encodeURIComponent(baseRef.slice(11))}&per_page=100&page=${page}`;
      const entries: unknown = JSON.parse(await invoke("api", "-X", "GET", endpoint));
      if (!Array.isArray(entries) || entries.length > 100) return "unavailable";
      candidates.push(...entries);
      if (entries.length < 100) break;
      if (page === 3) return "unavailable";
    }
    const matching = candidates.filter((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const pr = entry as {
        merged_at?: string;
        head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
        base?: { ref?: string; repo?: { full_name?: string } };
        merge_commit_sha?: string;
      };
      return (
        pr.merged_at &&
        pr.head?.sha === headOid &&
        pr.head.ref === branch &&
        pr.head.repo?.full_name?.toLowerCase() === identity &&
        pr.base?.repo?.full_name?.toLowerCase() === identity &&
        pr.base.ref === baseRef.slice(11) &&
        pr.merge_commit_sha &&
        oid(pr.merge_commit_sha)
      );
    }) as { merge_commit_sha: string }[];
    return matching.length === 1 && (await reachable(matching[0].merge_commit_sha))
      ? "matched"
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

const remoteIdentity = async (source: string, remote: string): Promise<string> =>
  gitValue(source, "remote", "get-url", remote);
const baseSnapshot = async (root: string, report: FinishReport, config: Config): Promise<string> =>
  JSON.stringify(
    await Promise.all(
      report.repositories.map(async (repo) => {
        const source = repo.path === "." ? root : resolve(root, config.repos[repo.repository].path);
        const remotes = new Set<string>();
        if (repo.base.remote) remotes.add(repo.base.remote);
        if (repo.branch) {
          const upstream = await gitValue(
            source,
            "for-each-ref",
            "--format=%(upstream:remotename)",
            `refs/heads/${repo.branch}`,
          );
          if (upstream && upstream !== ".") remotes.add(upstream);
        }
        const available = new Set((await gitValue(source, "remote")).split("\n").filter(Boolean));
        if (repo.path === ".") {
          if (repo.base.mode === "local") {
            if (available.size) throw new Error("REMOTE_ADDED");
            if (repo.base.ref && repo.base.oid) {
              const current = await gitValue(
                source,
                "show-ref",
                "--verify",
                "--hash",
                repo.base.ref,
              );
              if (current !== repo.base.oid) throw new Error("LOCAL_BASE_CHANGED");
            }
          }
          for (const name of available) remotes.add(name);
        }
        return Promise.all(
          [...remotes]
            .toSorted()
            .map(async (name) => [
              name,
              available.has(name) ? await remoteIdentity(source, name) : null,
            ]),
        );
      }),
    ),
  );

/** Assess a registered coordinated parent. No managed Git state is written. */
export async function assessFinish(
  parent: string,
  invocationPath: string,
  options: AssessmentOptions = {},
): Promise<FinishReport> {
  const parentPath = canonicalPhysicalPath(await realpath(parent));
  const configurationRoot = await discoverFinishRoot(parentPath);
  const config = await readFinishConfig(configurationRoot);
  const mainRecords = await registered(configurationRoot, basename(configurationRoot));
  const parentRecords = mainRecords.filter(
    (entry) =>
      !entry.isMain && !entry.pruneReason && canonicalPhysicalPath(entry.path) === parentPath,
  );
  if (parentRecords.length !== 1 || !parentRecords[0].branch)
    throw new Error("TARGET_NOT_REGISTERED");
  if (
    !within(parentPath, canonicalPhysicalPath(await realpath(invocationPath))) &&
    canonicalPhysicalPath(invocationPath) !== canonicalPhysicalPath(configurationRoot)
  )
    throw new Error("TARGET_OUTSIDE_WORKSPACE");
  const report: FinishReport = {
    target: safeLabel(basename(parentPath)) ?? "[redacted]",
    dryRun: options.dryRun === true,
    readiness: "ready",
    repositories: [],
    nonparticipants: [],
    blockers: [],
    warnings: ["REMOTE_METADATA_REFRESH; NOT_ATOMIC; REVERTS_NOT_CHECKED"],
    confirmations: [],
    cleanupPlan: null,
    cleanupResult: null,
  };
  const entries = [
    {
      repository: basename(configurationRoot),
      source: configurationRoot,
      path: parentPath,
      policy: config.meta?.baseBranch,
      isParent: true,
    },
    ...Object.entries(config.repos).map(([repository, value]) => ({
      repository,
      source: resolve(configurationRoot, value.path),
      path: resolve(parentPath, value.path),
      policy: value.baseBranch,
      isParent: false,
    })),
  ];
  const operations: NonNullable<FinishReport["cleanupPlan"]>["operations"] = [];
  const paths = new Set<string>();
  for (const item of entries) {
    const basePolicy = item.policy ?? config.baseBranch;
    const manual = options.manualTargets?.[item.repository];
    const remoteList = item.isParent
      ? await gitValue(item.source, "remote").catch(() => null)
      : null;
    const local = item.isParent && remoteList === "";
    const base: FinishRepository["base"] = {
      mode: local ? "local" : "remote",
      source: manual
        ? "manual"
        : item.policy
          ? "repository-config"
          : config.baseBranch
            ? "workspace-config"
            : "omitted",
      remote: local ? null : manual ? manual.remote : basePolicy ? "origin" : null,
      ref:
        manual?.ref ?? (basePolicy ? `refs/heads/${normalizeLogicalBranchName(basePolicy)}` : null),
      oid: null,
    };
    if (!item.isParent) {
      let sourceExists = false;
      let exists = false;
      try {
        if (!within(parentPath, item.path) || !within(configurationRoot, item.source))
          throw new Error("PATH_IDENTITY_INVALID");
        await stat(item.source);
        sourceExists = true;
        await lstat(item.path);
        exists = true;
        await stat(item.path);
      } catch (error) {
        if (sourceExists && !exists && (error as NodeJS.ErrnoException).code === "ENOENT") {
          report.nonparticipants.push(safeLabel(item.repository) ?? "[redacted]");
          continue;
        }
        report.blockers.push("PARTICIPANT_INACCESSIBLE");
        continue;
      }
    }
    const repo: FinishRepository = {
      repository: item.repository,
      path: relative(parentPath, item.path) || ".",
      head: null,
      branch: null,
      dirty: null,
      dirtyDetails: null,
      upstream: null,
      base,
      integration: "unknown",
      integrationEvidence: { source: "none", fresh: false, correlation: "not-attempted" },
      reasons: [],
    };
    report.repositories.push(repo);
    try {
      const physical = canonicalPhysicalPath(await realpath(item.path));
      if (!within(parentPath, physical) || paths.has(physical))
        throw new Error("PATH_IDENTITY_INVALID");
      paths.add(physical);
      const records = await registered(item.source, item.repository);
      const matches = records.filter(
        (entry) => !entry.pruneReason && canonicalPhysicalPath(entry.path) === physical,
      );
      if (matches.length !== 1 || matches[0].isMain || !matches[0].branch)
        throw new Error("REGISTRATION_INVALID");
      repo.branch = matches[0].branch;
      if (!repo.branch) throw new Error("BRANCH_INVALID");
      repo.head = await gitValue(item.path, "rev-parse", "HEAD");
      if (!oid(repo.head)) throw new Error("HEAD_INVALID");
      await assertNoExecutableFilters(item.path);
      const status = await git(
        item.path,
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignored=matching",
        "--no-renames",
      );
      repo.dirty = status.length > 0;
      const entries = status.split("\n");
      const ignored = entries.some((line) => line.startsWith("!!"));
      const untracked = entries.some((line) => line.startsWith("??"));
      repo[localFiles] = { ignored, untracked };
      repo.dirtyDetails = {
        staged: entries.some((line) => line.length >= 2 && !" ?!".includes(line[0])),
        unstaged: entries.some((line) => line.length >= 2 && !" ?!".includes(line[1])),
        untracked: ignored || untracked,
      };
      const upstreamIdentity = await git(
        item.path,
        "for-each-ref",
        "--format=%(upstream:remotename)%00%(upstream:remoteref)",
        `refs/heads/${matches[0].branch}`,
      );
      const [upstreamRemote, upstreamRef] = upstreamIdentity.split("\0");
      if (!upstreamRemote || !upstreamRef) repo.reasons.push(reason("UPSTREAM_ABSENT"));
      if (repo.dirty) repo.reasons.push(reason("DIRTY"));
      if (!base.ref) repo.reasons.push(reason("BASE_OMITTED"));
      let privateRepo: string | null = null;
      try {
        privateRepo = await mkdtemp(join(tmpdir(), "arashi-finish-"));
        await git(privateRepo, "init", "--bare", "-q");
        await git(
          privateRepo,
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          item.source,
          `${repo.head}:refs/finish/head`,
        );
        if (
          upstreamRemote &&
          upstreamRef &&
          upstreamRemote !== "." &&
          upstreamRef.startsWith("refs/heads/")
        ) {
          try {
            const upstreamUrl = await remoteIdentity(item.source, upstreamRemote);
            await privateRemote(privateRepo, upstreamUrl);
            await git(
              privateRepo,
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "finish-source",
              `${upstreamRef}:refs/finish/upstream`,
            );
            const upstreamOid = await gitValue(privateRepo, "rev-parse", "refs/finish/upstream");
            const counts = (
              await git(
                privateRepo,
                "rev-list",
                "--left-right",
                "--count",
                `refs/finish/upstream...refs/finish/head`,
              )
            )
              .split(/\s+/)
              .map(Number);
            repo.upstream = {
              oid: oid(upstreamOid) ? upstreamOid : null,
              ahead: counts[1] ?? null,
              behind: counts[0] ?? null,
            };
          } catch {
            repo.reasons.push(reason("UPSTREAM_UNAVAILABLE"));
          }
        } else if (upstreamRemote || upstreamRef) repo.reasons.push(reason("UPSTREAM_UNAVAILABLE"));
        if ((local || base.remote) && base.ref) {
          try {
            if (item.isParent && remoteList === null) throw new Error("REMOTE_LOOKUP_FAILED");
            if (local) {
              const resolvedBase = await gitValue(
                item.source,
                "rev-parse",
                "--verify",
                "--symbolic-full-name",
                base.ref,
              );
              if (!resolvedBase || resolvedBase === `refs/heads/${repo.branch}`) {
                repo.reasons.push(reason("LOCAL_BASE_INVALID"));
                throw new Error("LOCAL_BASE_INVALID");
              }
            }
            const remoteUrl = local ? item.source : await remoteIdentity(item.source, base.remote!);
            await privateRemote(privateRepo, remoteUrl);
            await git(
              privateRepo,
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "finish-source",
              `${base.ref}:refs/finish/base`,
            );
            base.oid = await gitValue(privateRepo, "rev-parse", "refs/finish/base");
            const shallow = await gitValue(privateRepo, "rev-parse", "--is-shallow-repository");
            if (shallow === "true") throw new Error("HISTORY_INCOMPLETE");
            const missing = await git(
              privateRepo,
              "rev-list",
              "--objects",
              "--missing=print",
              "refs/finish/base",
              "refs/finish/head",
            );
            if (missing.split("\n").some((line) => line.startsWith("?")))
              throw new Error("HISTORY_INCOMPLETE");
            repo.integrationEvidence.fresh = true;
            try {
              await git(
                privateRepo,
                "merge-base",
                "--is-ancestor",
                "refs/finish/head",
                "refs/finish/base",
              );
              repo.integration = "proven";
              repo.integrationEvidence.source = "git-ancestry";
            } catch {
              repo.reasons.push(reason("ANCESTRY_NOT_PROVEN"));
              if (!local)
                repo.integrationEvidence.correlation = await correlateGithub(
                  await remoteIdentity(item.source, "origin").catch(() => ""),
                  repo.branch!,
                  repo.head!,
                  remoteUrl,
                  base.ref,
                  base.oid,
                  async (mergeOid) => {
                    try {
                      await git(
                        privateRepo!,
                        "merge-base",
                        "--is-ancestor",
                        mergeOid,
                        "refs/finish/base",
                      );
                      return true;
                    } catch {
                      return false;
                    }
                  },
                );
            }
          } catch {
            repo.reasons.push(reason("FRESH_EVIDENCE_UNAVAILABLE"));
            base.oid = null;
          }
        }
      } catch {
        repo.reasons.push(reason("FRESH_EVIDENCE_UNAVAILABLE"));
      } finally {
        if (privateRepo) await rm(privateRepo, { recursive: true, force: true });
      }
      const unpublished = repo.upstream
        ? repo.upstream.ahead !== 0
        : !(local && repo.integration === "proven" && !upstreamRemote && !upstreamRef);
      if (unpublished) repo.reasons.push(reason("DISCARD_REQUIRED"));
      operations.push({
        repository: repo.repository,
        type: "worktree_remove",
        path: repo.path,
        branch: repo.branch,
        status: "pending",
      });
      if (!options.keepBranches)
        operations.push({
          repository: repo.repository,
          type: "branch_delete",
          path: null,
          branch: repo.branch,
          status: "pending",
        });
    } catch (error) {
      const code =
        (error as Error).message === "EXECUTABLE_FILTER_UNSAFE"
          ? "EXECUTABLE_FILTER_UNSAFE"
          : "PARTICIPANT_INVALID";
      repo.reasons.push(reason(code));
      report.blockers.push(code);
    }
    repo.reasons.sort();
  }
  if (report.repositories.length === 0 || report.repositories[0].head === null)
    report.blockers.push("PARENT_INVALID");
  if (report.blockers.length) report.readiness = "blocked";
  else if (report.repositories.some((r) => r.integration === "unknown"))
    report.readiness = "unknown";
  if (!report.blockers.length) {
    const worktrees = operations
      .filter((o) => o.type === "worktree_remove")
      .toSorted((a, b) => {
        const aPath = resolve(parentPath, a.path!);
        const bPath = resolve(parentPath, b.path!);
        return isDescendantWorktreePath(aPath, bPath)
          ? 1
          : isDescendantWorktreePath(bPath, aPath)
            ? -1
            : 0;
      });
    // Remove seeds the selected parent's branch, then adds branch targets from
    // its descendant-ordered closed worktree plan.
    const branches = new Map<string, typeof worktrees>();
    for (const entry of [operations[0], ...worktrees]) {
      if (entry.type !== "worktree_remove" || !entry.branch) continue;
      const repositories = branches.get(entry.branch) ?? [];
      if (!repositories.some((target) => target.repository === entry.repository))
        repositories.push(entry);
      branches.set(entry.branch, repositories);
    }
    report.cleanupPlan = {
      operations: [
        ...worktrees,
        ...(options.keepBranches
          ? []
          : [...branches.values()].flatMap((repositories) =>
              repositories.map((entry) => ({
                repository: entry.repository,
                type: "branch_delete" as const,
                path: null,
                branch: entry.branch,
                status: "pending" as const,
              })),
            )),
      ],
      hooks: [],
      keepBranches: options.keepBranches === true,
    };
  }
  report.blockers.sort();
  assessedConfiguration.set(report, JSON.stringify(config));
  assessedBases.set(
    report,
    await baseSnapshot(configurationRoot, report, config).catch(() => "unavailable"),
  );
  return report;
}

export function projectFinishResult(
  summary: RemovalSummary,
  parent: string,
): FinishReport["cleanupResult"] {
  return {
    operations: summary.operations.map((operation) => ({
      repository: safeLabel(operation.repository) ?? "[redacted]",
      type: operation.type,
      branch: operation.branchName ? (safeLabel(operation.branchName) ?? "[redacted]") : null,
      path:
        operation.worktreePath && within(resolve(parent), resolve(operation.worktreePath))
          ? displayPath(relative(resolve(parent), resolve(operation.worktreePath)) || ".")
          : null,
      status: operation.status,
      reason: operation.status === "failed" ? "REMOVE_OPERATION_FAILED" : null,
    })),
    hooks: summary.hookOutcomes.map((hook) => ({
      name:
        hook.hookName === "pre-remove" || hook.hookName === "post-remove"
          ? hook.hookName
          : "[redacted]",
      status: hook.hookStatus,
      reason: hook.reasonCode,
    })),
    failures: summary.errors.map(() => "REMOVE_FAILED"),
  };
}

/** Keep raw identities in the gate; sanitize only the outbound report. */
export function projectFinishReport(report: FinishReport): FinishReport {
  const label = (value: string) => safeLabel(value) ?? "[redacted]";
  return {
    ...report,
    repositories: report.repositories.map((repo) => ({
      ...repo,
      repository: label(repo.repository),
      path: repo.path && displayPath(repo.path),
      branch: repo.branch && label(repo.branch),
      base: {
        ...repo.base,
        remote: repo.base.remote && label(repo.base.remote),
        ref: repo.base.ref && label(repo.base.ref),
      },
    })),
    nonparticipants: report.nonparticipants.map(label),
    confirmations: report.confirmations.map((entry) =>
      entry.startsWith("MANUAL_COMPLETION:")
        ? `MANUAL_COMPLETION:${label(entry.slice("MANUAL_COMPLETION:".length))}`
        : entry,
    ),
    cleanupPlan: report.cleanupPlan && {
      ...report.cleanupPlan,
      operations: report.cleanupPlan.operations.map((entry) => ({
        ...entry,
        repository: label(entry.repository),
        path: entry.path && displayPath(entry.path),
        branch: entry.branch && label(entry.branch),
      })),
    },
  };
}

/** Render only the screened presentation report, never the assessment used by the gate. */
const humanValue = (entry: string | number | boolean | null) =>
  entry === null ? "unknown" : String(entry);
const blockerLabels: Record<string, string> = {
  PARTICIPANT_INACCESSIBLE: "A repository could not be accessed",
  PARTICIPANT_INVALID: "A worktree could not be verified",
  EXECUTABLE_FILTER_UNSAFE: "A Git filter prevents safe inspection",
  PARENT_INVALID: "The parent worktree could not be verified",
  REMOVE_PLAN_UNAVAILABLE: "The cleanup plan could not be verified",
};

function finishFindings(repo: FinishRepository): string[] {
  const notes: string[] = [];
  if (!repo.base.ref) notes.push("Missing base branch");
  else if (repo.reasons.includes("LOCAL_BASE_INVALID")) notes.push("Invalid local base branch");
  else if (repo.integration === "unknown") notes.push("Integration could not be verified");
  else if (repo.integration === "not-finished") notes.push("Changes are not integrated");
  const files = repo[localFiles];
  if (repo.dirtyDetails?.staged || repo.dirtyDetails?.unstaged) notes.push("Uncommitted changes");
  if (files?.untracked) notes.push("Untracked files may be removed");
  if (files?.ignored) notes.push("Ignored files may be removed");
  if (
    repo.reasons.includes("UPSTREAM_UNAVAILABLE") ||
    (repo.reasons.includes("DISCARD_REQUIRED") && !repo.upstream)
  )
    notes.push("Could not verify whether all commits were pushed");
  else if (repo.reasons.includes("DISCARD_REQUIRED")) notes.push("Unpushed commits");
  for (const code of repo.reasons) if (blockerLabels[code]) notes.push(blockerLabels[code]);
  return notes;
}

// Assign ordinals before filtering so a subset prompt keeps the assessment labels.
function repositoryLabels(report: FinishReport) {
  const groups = new Map<string, FinishRepository[]>();
  for (const repo of report.repositories) {
    const label = displayLabel(repo.repository);
    const group = groups.get(label) ?? [];
    group.push(repo);
    groups.set(label, group);
  }
  const labels = new Map<FinishRepository, string>();
  for (const [label, group] of groups)
    group.forEach((repo, index) =>
      labels.set(repo, group.length === 1 ? label : `${label} #${index + 1}`),
    );
  return (repo: FinishRepository) => labels.get(repo) ?? displayLabel(repo.repository);
}

function renderHumanFinish(
  report: FinishReport,
  options: { verbose?: boolean; force?: boolean },
): string {
  const lines = [
    `Finish assessment: ${report.target}${report.dryRun ? " (dry run)" : ""} · Readiness: ${report.readiness}`,
  ];
  const plan = report.cleanupPlan;
  const discard = report.repositories.some(
    (repo) => repo.dirty || repo.reasons.includes("DISCARD_REQUIRED"),
  );
  if (report.readiness === "blocked" || !plan)
    lines.push("Cleanup blocked. Resolve the issues below and reassess.");
  else {
    const required = [];
    if (report.repositories.some((repo) => !repo.base.ref)) required.push("select missing bases");
    if (report.readiness === "unknown") required.push("verify completion");
    if (!options.force) {
      if (discard) required.push("confirm discard");
      required.push("confirm removal");
    }
    if (required.length) lines.push("Before cleanup: " + required.join(", "));
  }
  if (report.blockers.length) {
    const blockers = options.verbose
      ? report.blockers
      : [...new Set(report.blockers)]
          .filter((code) => !report.repositories.some((repo) => repo.reasons.includes(code)))
          .map((code) => blockerLabels[code] ?? "Unable to verify cleanup safety");
    if (blockers.length) lines.push("Blockers: " + blockers.join(", "));
  }
  if (report.confirmations.length)
    lines.push("Already confirmed: " + report.confirmations.join(", "));
  const findings = new Map<string, string[]>();
  const labelFor = repositoryLabels(report);
  lines.push("Repositories:");
  for (const repo of report.repositories) {
    if (!options.verbose) {
      const label = labelFor(repo);
      lines.push(`  ${label} (${humanValue(repo.branch)})`);
      for (const note of finishFindings(repo)) {
        const affected = findings.get(note) ?? [];
        affected.push(label);
        findings.set(note, affected);
      }
      continue;
    }
    lines.push(
      `  ${labelFor(repo)} (${humanValue(repo.path)}): ${humanValue(repo.branch)} at ${humanValue(repo.head)}`,
      `    Changes: ${humanValue(repo.dirty)} (staged ${humanValue(repo.dirtyDetails?.staged ?? null)}, unstaged ${humanValue(repo.dirtyDetails?.unstaged ?? null)}, untracked ${humanValue(repo[localFiles]?.untracked ?? null)}, ignored ${humanValue(repo[localFiles]?.ignored ?? null)})`,
      `    Upstream: ${humanValue(repo.upstream?.oid ?? null)} (ahead ${humanValue(repo.upstream?.ahead ?? null)}, behind ${humanValue(repo.upstream?.behind ?? null)})`,
      `    Base: ${repo.base.source}, ${repo.base.mode} ${repo.base.remote ? repo.base.remote + ":" : ""}${humanValue(repo.base.ref)} at ${humanValue(repo.base.oid)}`,
      `    Integration: ${repo.integration} (${repo.integrationEvidence.source}, fresh ${repo.integrationEvidence.fresh}, correlation ${repo.integrationEvidence.correlation})`,
      `    Reasons: ${repo.reasons.join(", ") || "none"}`,
    );
  }

  for (const [note, affected] of findings) {
    const scope =
      affected.length === report.repositories.length && affected.length > 1
        ? `all ${affected.length} repositories`
        : affected.join(", ");
    lines.push(`${note}: ${scope}`);
  }
  if (report.nonparticipants.length)
    lines.push("Not participating: " + report.nonparticipants.join(", "));
  for (const warning of report.warnings)
    lines.push(
      "Warning: " +
        warning.replace(
          "REMOTE_METADATA_REFRESH; NOT_ATOMIC; REVERTS_NOT_CHECKED",
          "Remote metadata may refresh. Cleanup is not atomic. Reverts are not checked.",
        ),
    );
  if (plan) {
    const count = plan.operations.filter((op) => op.type === "worktree_remove").length;
    const branches = plan.operations.length - count;
    lines.push(
      `Cleanup plan: remove ${count} worktree${count === 1 ? "" : "s"}, ${plan.keepBranches ? "keep local branches" : "delete " + branches + " local branch" + (branches === 1 ? "" : "es")}`,
    );
    if (options.verbose)
      for (const op of plan.operations)
        lines.push(
          "  " + [op.repository + ":", op.type, op.path, op.branch].filter(Boolean).join(" "),
        );
    const groups = new Map<string, string[]>();
    for (const hook of plan.hooks as {
      name: string;
      repository: string;
      scope: string;
      availability: string;
      reason: string | null;
    }[]) {
      const key = [hook.name, hook.scope, hook.availability, hook.reason]
        .filter(Boolean)
        .join(" · ");
      const names = groups.get(key) ?? [];
      names.push(hook.repository);
      groups.set(key, names);
    }
    for (const [key, names] of groups)
      lines.push(
        `  ${key} × ${names.length}${options.verbose || names.length !== count ? " (" + names.join(", ") + ")" : ""}`,
      );
  }
  if (!options.verbose) lines.push("Use --verbose for detailed evidence.");
  return lines.join("\n");
}

function renderOutcome(report: FinishReport, verbose: boolean, errorCode?: string): string {
  if (!report.cleanupResult) {
    if (errorCode === "FINISH_INSPECTION_FAILED")
      return "Inspection failed. Check workspace state before retrying.";
    return errorCode === "FINISH_EVIDENCE_INVALIDATED"
      ? "Workspace changed. Reassess before retrying."
      : "Nothing removed.";
  }
  const lines = [`Cleanup result: ${report.target}`];
  const result = report.cleanupResult as {
    operations: { repository: string; type: string; status: string; reason: string | null }[];
    hooks: { name: string; status: string; reason: string | null }[];
    failures: string[];
  };

  const counts = new Map<string, number>();
  for (const op of result.operations) {
    if (
      verbose ||
      op.status !== "success" ||
      !["worktree_remove", "branch_delete"].includes(op.type)
    )
      lines.push(
        `  ${op.repository}: ${op.type} ${op.status}${op.reason ? " (" + op.reason + ")" : ""}`,
      );
    else {
      const key = op.type === "worktree_remove" ? "Worktrees removed" : "Local branches deleted";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const hook of result.hooks) {
    const key = `Hook ${hook.name} ${hook.status}${hook.reason ? " (" + hook.reason + ")" : ""}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) lines.push(`  ${key}: ${count}`);
  if (result.failures.length || errorCode)
    lines.push("Cleanup incomplete. Check remaining worktrees and branches before retrying.");
  return lines.join("\n");
}

export async function runFinishRemoval(
  report: FinishReport,
  parent: string,
  options: {
    dryRun?: boolean;
    force?: boolean;
    json?: boolean;
    keepBranches?: boolean;
    hookInput?: boolean;
  },
  invocationPath: string,
  manualTargets: Record<string, { remote: string | null; ref: string }> = {},
): Promise<{ code: number; result: RemovalSummary | null; invalidated: boolean }> {
  if (!report.cleanupPlan || report.blockers.length)
    return { code: 1, result: null, invalidated: true };
  const physicalParent = canonicalPhysicalPath(await realpath(parent));
  const configurationRoot = await discoverFinishRoot(parent);
  const acceptedConfig = await readFinishConfig(configurationRoot);
  try {
    for (const repo of report.repositories) {
      await assertNoExecutableFilters(
        repo.path === "." ? physicalParent : resolve(physicalParent, repo.path!),
      );
    }
  } catch {
    return { code: 1, result: null, invalidated: true };
  }
  const acceptedConfigText = JSON.stringify(acceptedConfig);
  if (assessedConfiguration.get(report) !== acceptedConfigText)
    return { code: 1, result: null, invalidated: true };
  const acceptedBases = assessedBases.get(report);
  if (
    acceptedBases === "unavailable" ||
    (await baseSnapshot(configurationRoot, report, acceptedConfig).catch(() => "unavailable")) !==
      acceptedBases
  )
    return { code: 1, result: null, invalidated: true };
  const accepted = JSON.stringify(
    report.repositories.map((r) => ({
      ...r,
      integration: r.integration === "manually-confirmed" ? "unknown" : r.integration,
      integrationEvidence: {
        ...r.integrationEvidence,
        source: r.integrationEvidence.source === "manual" ? "none" : r.integrationEvidence.source,
      },
    })),
  );
  const expected = report.cleanupPlan.operations;
  let result: RemovalSummary | null = null;
  let invalidated = false;
  const gate: FinishRemoveGate = {
    roots: {
      configurationRoot,
      executionRoot: configurationRoot,
      config: acceptedConfig,
    },
    inspect: async (plan, phase) => {
      if (JSON.stringify(await readFinishConfig(configurationRoot)) !== acceptedConfigText) {
        invalidated = true;
        throw new Error("FINISH_CONFIG_INVALIDATED");
      }
      if (
        (await baseSnapshot(configurationRoot, report, acceptedConfig).catch(
          () => "unavailable",
        )) !== acceptedBases
      ) {
        invalidated = true;
        throw new Error("FINISH_REMOTE_INVALIDATED");
      }
      const actual = [
        ...plan.worktrees.map((entry) => ({
          repository: entry.repository,
          type: "worktree_remove",
          path: relative(physicalParent, canonicalPhysicalPath(entry.path)) || ".",
          branch: entry.branch,
          status: "pending",
        })),
        ...(options.keepBranches
          ? []
          : plan.branches.map((entry) => ({
              repository: entry.repository,
              type: "branch_delete",
              path: null,
              branch: entry.branch,
              status: "pending",
            }))),
      ];
      const expectedHooks = expected
        .filter((entry) => entry.type === "worktree_remove")
        .map((entry) => ({
          repository: entry.repository,
          branchName: entry.branch,
          worktreePath: finishHookPath(resolve(physicalParent, entry.path!)),
        }));
      const actualHooks = plan.hooks.map((entry) => ({
        repository: entry.repository,
        branchName: entry.branchName,
        worktreePath: entry.worktreePath && finishHookPath(entry.worktreePath),
      }));
      if (
        JSON.stringify(actual) !== JSON.stringify(expected) ||
        JSON.stringify(actualHooks) !== JSON.stringify(expectedHooks)
      ) {
        invalidated = true;
        throw new Error("FINISH_PLAN_INVALIDATED");
      }
      if (phase === "post-hook") {
        const refreshed = await assessFinish(parent, invocationPath, {
          keepBranches: options.keepBranches,
          manualTargets,
        });
        if (
          assessedBases.get(refreshed) !== acceptedBases ||
          JSON.stringify(refreshed.repositories) !== accepted ||
          JSON.stringify(refreshed.cleanupPlan?.operations) !== JSON.stringify(expected)
        ) {
          invalidated = true;
          throw new Error("FINISH_EVIDENCE_INVALIDATED");
        }
      }
    },
    report: (summary) => {
      result = summary;
      if (summary.errors.includes("FINISH_PLAN_INVALIDATED")) invalidated = true;
    },
  };
  const previous = process.cwd();
  try {
    process.chdir(configurationRoot);
    const code = await executeRemove(
      parent,
      {
        checkDirty: false,
        dryRun: options.dryRun,
        force: true,
        json: options.json,
        keepBranches: options.keepBranches,
        hookInput: options.hookInput,
      },
      undefined,
      gate,
    );
    return { code, result, invalidated };
  } catch {
    return { code: 1, result, invalidated: true };
  } finally {
    try {
      process.chdir(previous);
    } catch {
      process.chdir(configurationRoot);
    }
  }
}

export async function previewFinishPlan(
  report: FinishReport,
  parent: string,
  options: { keepBranches?: boolean; hookInput?: boolean },
): Promise<void> {
  if (!report.cleanupPlan) return;
  const preview = await runFinishRemoval(report, parent, { ...options, dryRun: true }, parent);
  if (preview.code || !preview.result || preview.result.errors.length) {
    report.blockers.push("REMOVE_PLAN_UNAVAILABLE");
    report.readiness = "blocked";
    report.cleanupPlan = null;
    return;
  }
  report.cleanupPlan.hooks = (preview.result.hookPreviews ?? []).map((hook) => ({
    name: hook.hookName,
    repository: safeLabel(hook.repository) ?? "[redacted]",
    scope: hook.scope,
    availability: hook.availability,
    reason: hook.reasonCode,
  }));
}

export async function discoverFinishRoot(invocation: string): Promise<string> {
  let cursor = resolve(invocation);
  while (true) {
    const common = await gitValue(cursor, "rev-parse", "--git-common-dir").catch(() => null);
    if (common) {
      const commonPath = resolve(cursor, common);
      if (await readFinishConfig(commonPath).catch(() => null)) return commonPath;
      if (
        (await gitValue(commonPath, "--git-dir=.", "rev-parse", "--is-bare-repository")) === "true"
      ) {
        // Git does not designate a main checkout for a bare repository.
        // Tracked config is duplicated, so only trust a unique enclosing checkout.
        const records = (await registered(cursor, basename(commonPath))).filter(
          (entry) => !entry.pruneReason,
        );
        const primary = records.find((entry) =>
          records.every((other) => within(entry.path, other.path)),
        );
        if (primary && (await readFinishConfig(primary.path).catch(() => null)))
          return primary.path;
        for (const entry of records) {
          if (await readFinishConfig(entry.path).catch(() => null))
            throw new Error("AMBIGUOUS_FINISH_ROOT");
        }
      } else {
        const checkout = resolve(commonPath, "..");
        if (await readFinishConfig(checkout).catch(() => null)) return checkout;
      }
    }
    try {
      await readFinishConfig(cursor);
      return cursor;
    } catch {
      /* continue to parent */
    }
    const next = resolve(cursor, "..");
    if (next === cursor) throw new Error("CONFIGURED_WORKSPACE_REQUIRED");
    cursor = next;
  }
}

export async function confirmUnknownCompletion(
  report: FinishReport,
  ask: (message: string) => Promise<{ status: string; value?: boolean }>,
): Promise<boolean> {
  const unknown = report.repositories.filter((entry) => entry.integration === "unknown");
  if (!unknown.length) return true;
  const labelFor = repositoryLabels(report);
  const message = unknown
    .map(
      (repo) =>
        `${labelFor(repo)} -> ${repo.base.remote ? displayLabel(repo.base.remote) : repo.base.mode}:${repo.base.ref && displayLabel(repo.base.ref)} (${repo.reasons.join(", ") || "UNKNOWN"})`,
    )
    .join("; ");
  const confirmation = await ask(`Manually confirm completion for ALL: ${message}?`);
  if (confirmation.status !== "ok" || !confirmation.value) return false;
  for (const repo of unknown) {
    repo.integration = "manually-confirmed";
    repo.integrationEvidence.source = "manual";
    report.confirmations.push(`MANUAL_COMPLETION:${repo.repository}`);
  }
  return true;
}

export function createCommand(): Command {
  return new Command("finish")
    .description("Assess and retire one coordinated workspace")
    .argument("[target]", "Registered parent path or unique branch")
    .option("-v, --verbose", "Show repository evidence and individual cleanup operations")
    .option("-n, --dry-run", "Assess without cleanup prompts or mutation")
    .option("-j, --json", "Emit one JSON envelope without prompts")
    .option("-f, --force", "Authorize discard and remove confirmation (not completion)")
    .option("--keep-branches", "Retain local branches")
    .option("--no-hook-input", "Run hooks with input disabled")
    .action(
      async (
        target: string | undefined,
        options: {
          verbose?: boolean;
          dryRun?: boolean;
          json?: boolean;
          force?: boolean;
          keepBranches?: boolean;
          hookInput?: boolean;
        },
      ) => {
        let shown = false;
        const done = (code: number, report?: FinishReport, errorCode?: string) => {
          const visible = report && projectFinishReport(report);
          if (options.json)
            writeJsonEnvelope(
              errorCode
                ? createJsonErrorEnvelope("finish", {
                    code: errorCode,
                    message: errorCode,
                    details: visible as unknown as Record<string, unknown>,
                  })
                : createJsonSuccessEnvelope(
                    "finish",
                    visible as unknown as Record<string, unknown>,
                  ),
            );
          else if (visible) {
            if (!shown) console.log(renderHumanFinish(visible, options));
            if (!visible.dryRun) console.log(renderOutcome(visible, !!options.verbose, errorCode));
            if (errorCode) console.error(errorCode);
          } else console.error(errorCode);
          process.exitCode = code;
        };
        let selectedReport: FinishReport | undefined;
        try {
          const configurationRoot = await discoverFinishRoot(process.cwd());
          const records = (await registered(configurationRoot, basename(configurationRoot))).filter(
            (entry) => !entry.isMain && !entry.pruneReason && entry.branch,
          );
          let candidates = records;
          if (target) {
            const explicitPath =
              isAbsolute(target) || target.startsWith(".") || /^~[/\\]/.test(target);
            const targetPath = /^~[/\\]/.test(target)
              ? resolve(homedir(), target.slice(2))
              : target;
            const exact = records.filter((entry) => {
              try {
                return canonicalPhysicalPath(entry.path) === canonicalPhysicalPath(targetPath);
              } catch {
                return false;
              }
            });
            candidates =
              exact.length || explicitPath
                ? exact
                : records.filter((entry) => entry.branch.includes(target));
          } else if (options.json || !process.stdin.isTTY)
            return done(2, undefined, "TARGET_REQUIRED");
          if (!target && candidates.length) {
            const context = await realpath(process.cwd());
            const contextual = contextualFinishCandidates(candidates, context);
            if (contextual.length === 1) candidates = contextual;
            else {
              const choice = await select(
                "Choose coordinated workspace",
                candidates.map((entry) => ({
                  name: safeLabel(entry.branch) ?? "[redacted]",
                  value: entry.path,
                })),
              );
              if (choice.status !== "ok") return done(2, undefined, "SELECTION_DECLINED");
              candidates = candidates.filter((entry) => entry.path === choice.value);
            }
          }
          if (candidates.length !== 1)
            return done(2, undefined, candidates.length ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND");
          let report = await assessFinish(candidates[0].path, candidates[0].path, {
            dryRun: options.dryRun,
            keepBranches: options.keepBranches,
          });
          selectedReport = report;
          await previewFinishPlan(report, candidates[0].path, options);
          if (options.dryRun) return done(0, report);
          if (report.readiness === "blocked") return done(1, report, "FINISH_INELIGIBLE");
          const manualTargets: Record<string, { remote: string | null; ref: string }> = {};
          if (!options.json && process.stdin.isTTY && !options.dryRun) {
            const labelFor = repositoryLabels(report);
            for (const repo of report.repositories.filter((entry) => !entry.base.ref)) {
              const chosen = await input(`Full base ref for ${labelFor(repo)} (refs/heads/...):`);
              if (chosen.status !== "ok" || !validManualBaseRef(chosen.value))
                return done(2, report, "CONFIRMATION_DECLINED");
              if (repo.base.mode === "local") {
                manualTargets[repo.repository] = { ref: chosen.value, remote: null };
                continue;
              }
              const remote = await input(`Remote for ${labelFor(repo)}:`);
              const source =
                repo.path === "."
                  ? configurationRoot
                  : resolve(
                      configurationRoot,
                      (await readFinishConfig(configurationRoot)).repos[repo.repository].path,
                    );
              if (remote.status !== "ok" || !(await validManualRemote(source, remote.value)))
                return done(2, report, "CONFIRMATION_DECLINED");
              manualTargets[repo.repository] = { ref: chosen.value, remote: remote.value };
            }
            if (Object.keys(manualTargets).length)
              report = await assessFinish(candidates[0].path, candidates[0].path, {
                keepBranches: options.keepBranches,
                manualTargets,
              });
            selectedReport = report;
          }
          if (Object.keys(manualTargets).length)
            await previewFinishPlan(report, candidates[0].path, options);
          if (report.readiness === "blocked") return done(1, report, "FINISH_INELIGIBLE");
          if (!options.json && process.stdin.isTTY) {
            console.log(renderHumanFinish(projectFinishReport(report), options));
            shown = true;
          }
          if (report.readiness === "unknown") {
            if (
              options.json ||
              !process.stdin.isTTY ||
              report.repositories.some((repo) => !repo.base.ref)
            )
              return done(2, report, "CONFIRMATION_REQUIRED");
            if (!(await confirmUnknownCompletion(report, (message) => confirm(message, false))))
              return done(2, report, "CONFIRMATION_DECLINED");
          }
          const discards = report.repositories.filter(
            (repo) => repo.dirty || repo.reasons.includes("DISCARD_REQUIRED"),
          );
          if (discards.length && !options.force) {
            if (options.json || !process.stdin.isTTY)
              return done(2, report, "DISCARD_CONFIRMATION_REQUIRED");
            const consent = await confirm(
              `Discard dirty or unpublished changes in ${discards.map(repositoryLabels(report)).join(", ")}?`,
              false,
            );
            if (consent.status !== "ok" || !consent.value)
              return done(2, report, "CONFIRMATION_DECLINED");
          }
          if (!options.force) {
            if (options.json || !process.stdin.isTTY)
              return done(2, report, "REMOVE_CONFIRMATION_REQUIRED");
            const consent = await confirm(`Remove coordinated workspace ${report.target}?`, false);
            if (consent.status !== "ok" || !consent.value)
              return done(2, report, "CONFIRMATION_DECLINED");
          }
          const reassessed = await assessFinish(candidates[0].path, candidates[0].path, {
            keepBranches: options.keepBranches,
            manualTargets,
          });
          if (
            assessedBases.get(reassessed) !== assessedBases.get(report) ||
            JSON.stringify(reassessed.repositories) !==
              JSON.stringify(
                report.repositories.map((repo) => ({
                  ...repo,
                  integration:
                    repo.integration === "manually-confirmed" ? "unknown" : repo.integration,
                  integrationEvidence: {
                    ...repo.integrationEvidence,
                    source:
                      repo.integrationEvidence.source === "manual"
                        ? "none"
                        : repo.integrationEvidence.source,
                  },
                })),
              )
          )
            return done(1, report, "FINISH_EVIDENCE_INVALIDATED");
          const removal = await runFinishRemoval(
            report,
            candidates[0].path,
            options,
            candidates[0].path,
            manualTargets,
          );
          if (removal.result)
            report.cleanupResult = projectFinishResult(removal.result, candidates[0].path);
          return done(
            removal.code,
            report,
            removal.code
              ? removal.invalidated
                ? "FINISH_EVIDENCE_INVALIDATED"
                : "REMOVE_FAILED"
              : undefined,
          );
        } catch {
          return done(1, selectedReport, "FINISH_INSPECTION_FAILED");
        }
      },
    );
}
