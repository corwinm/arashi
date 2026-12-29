import type { Config, LoadedConfig } from "../../src/lib/config.ts";
import { describe, expect, test, vi } from "vitest";
import type { OperationSummary } from "../../src/core/worktree.ts";
import {
  executeCreate,
  isNormalizingDarwinFilesystemType,
  resolveCreateDefaults,
} from "../../src/commands/create.ts";
import { T3HandoffError, type T3HandoffResult } from "../../src/lib/t3-handoff.ts";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
type CreateCommandDependencies = NonNullable<Parameters<typeof executeCreate>[2]>;

const workspaceRoot = "/workspace";
const branchName = "feature/defaults";

function createLaunchCalls(): { sesh?: boolean; tmux?: boolean }[] {
  return [];
}

function createLoadedConfig(configOverrides: Partial<Config> = {}): LoadedConfig {
  return {
    config: {
      repos: {},
      reposDir: "./repos",
      version: "1.0.0",
      ...configOverrides,
    },
    configPath: "/workspace/.arashi/config.json",
    source: "local-file",
  };
}

function createSummary(worktreePath = `${workspaceRoot}/${branchName}`): OperationSummary {
  return {
    errorSummary: null,
    failureCount: 0,
    hookOutcomes: [],
    nextSteps: [],
    repositoryResults: [
      {
        branchName,
        duration: 10,
        error: null,
        hookOutcomes: [],
        repository: {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "workspace",
          path: workspaceRoot,
        },
        status: "success",
        targetAction: "created",
        warnings: [],
        worktreePath,
      },
    ],
    targetActionByRepositoryPath: new Map([[workspaceRoot, "created"]]),
    rolledBack: false,
    skippedCount: 0,
    successCount: 1,
    totalDuration: 20,
    totalRepositories: 1,
  };
}

function baseDeps(overrides: Partial<CreateCommandDependencies> = {}): CreateCommandDependencies {
  return {
    applyRepositoryFilter: async (_filter, repositories) => repositories,
    calculateWorktreePathPlan: async (repositories) =>
      new Map(
        repositories.map((repository) => [
          repository,
          {
            path: `${workspaceRoot}/${repository.name}/${branchName}`,
            repositoryType: "meta-repo" as const,
            strategy: "sibling" as const,
          },
        ]),
      ),
    createCoordinatedWorktrees: async () => createSummary(),
    discoverRepositories: async () => ({
      duration: 1,
      errors: [],
      repositories: [],
      scanDepth: 0,
      scannedDirectories: 0,
      workspacePath: `${workspaceRoot}/repos`,
    }),
    isGitRepository: async () => true,
    listRegisteredWorktreePaths: async () => [],
    loadConfigWithFallback: async () => createLoadedConfig(),
    reconcileManagedIgnore: async () => ({
      appliedRules: [],
      attempted: false,
      changed: false,
      fileChanges: { local: false, preference: false, tracked: false },
      localExcludePath: "/workspace/.git/info/exclude",
      paths: [],
      plannedRules: [],
      restored: false,
      scope: "local",
      staleRules: [],
      storedPreference: null,
      trackedIgnorePath: "/workspace/.gitignore",
      warnings: [],
    }),
    resolveCreateInvocationContext: async () => ({
      executionPath: workspaceRoot,
      invocationPath: workspaceRoot,
      repositoryType: "non-bare",
      workspaceRoot,
    }),
    resolveCurrentBranch: async () => "main",
    t3: {
      resolveGitCommonDirectory: async () => "/workspace/.git",
    },
    ...overrides,
  };
}

describe("create defaults integration", () => {
  test("classifies APFS and HFS+ as Darwin Unicode-normalizing filesystems", () => {
    expect(isNormalizingDarwinFilesystemType(25, "darwin")).toBe(true);
    expect(isNormalizingDarwinFilesystemType(26, "darwin")).toBe(true);
    expect(isNormalizingDarwinFilesystemType(25, "linux")).toBe(false);
    expect(isNormalizingDarwinFilesystemType(42, "darwin")).toBe(false);
  });

  test.each([
    { interactive: true },
    { launch: true },
    { tmux: true },
    { sesh: true },
    { herdr: true },
    { switch: true },
    { tab: true },
    { sesh: true, tmux: true },
  ])("direct JSON rejection precedes validation and creation for %#", async (launchOptions) => {
    let creationCalled = false;
    const stdout: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });

    const result = await executeCreate(
      branchName,
      { json: true, ...launchOptions },
      baseDeps({
        createCoordinatedWorktrees: async () => {
          creationCalled = true;
          return createSummary();
        },
        env: { TMUX: "  " },
      }),
    );

    expect(result).toBe(1);
    expect(creationCalled).toBe(false);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      command: "create",
      error: {
        code: "JSON_UNSUPPORTED_FOR_MODE",
        details: { mode: "interactive-or-launch" },
      },
      ok: false,
    });
    write.mockRestore();
  });

  test("tab implies launch and switch and wins over negative flags", () => {
    expect(
      resolveCreateDefaults(
        { launch: false, switch: false, tab: true },
        createLoadedConfig().config,
      ),
    ).toEqual({
      disposition: "tab",
      launchMode: "auto",
      shouldLaunch: true,
      shouldSwitch: true,
    });
  });

  test.each([{}, { TERM_PROGRAM: "rex" }])(
    "dry-run previews tab without requiring runtime target evidence %j",
    async (env) => {
      let reconciled = false;
      let created = false;
      await expect(
        executeCreate(
          branchName,
          { dryRun: true, tab: true },
          baseDeps({
            env,
            runProcess: async () => {
              throw new Error("unexpected process");
            },
            reconcileManagedIgnore: async (options) => {
              reconciled = true;
              return baseDeps().reconcileManagedIgnore!(options);
            },
            createCoordinatedWorktrees: async (...args) => {
              created = true;
              const summary = await baseDeps().createCoordinatedWorktrees!(...args);
              return {
                ...summary,
                dryRunOutcome: {
                  conflicts: [],
                  overallStatus: "actionable" as const,
                  plannedWorktrees: [],
                  targetActionByRepositoryPath: summary.targetActionByRepositoryPath,
                  summaryCounts: { blockingTotal: 0, conflictTotal: 0, plannedTotal: 0 },
                },
                isDryRun: true,
              };
            },
          }),
        ),
      ).resolves.toBe(0);
      expect(reconciled).toBe(true);
      expect(created).toBe(true);
    },
  );

  test("rejects a destination collision before managed-ignore or create mutation", async () => {
    const events: string[] = [];
    await expect(
      executeCreate(
        branchName,
        {},
        baseDeps({
          calculateWorktreePathPlan: async (repositories) =>
            new Map(
              repositories.map((repository) => [
                repository,
                {
                  path: `${workspaceRoot}/${repository.name}/${branchName}`,
                  repositoryType: "meta-repo" as const,
                  strategy: "sibling" as const,
                },
              ]),
            ),
          createCoordinatedWorktrees: async (...args) => {
            events.push("create");
            return baseDeps().createCoordinatedWorktrees!(...args);
          },
          destinationPathExists: () => true,
          reconcileManagedIgnore: async (...args) => {
            events.push("managed-ignore");
            return baseDeps().reconcileManagedIgnore!(...args);
          },
        } as Partial<CreateCommandDependencies>),
      ),
    ).rejects.toThrow(/Worktree path already exists/);
    expect(events).toEqual([]);
  });

  test("reports the first selected repository when multiple planned destinations collide", async () => {
    const selected = [
      {
        defaultBranch: "main",
        hasSetupScript: false,
        name: "workspace",
        path: workspaceRoot,
      },
      {
        defaultBranch: "main",
        hasSetupScript: false,
        name: "child",
        path: `${workspaceRoot}/repos/child`,
      },
    ];

    await expect(
      executeCreate(
        branchName,
        {},
        baseDeps({
          calculateWorktreePathPlan: async (repositories) =>
            new Map(
              repositories.map((repository) => [
                repository,
                {
                  path: `${workspaceRoot}/${repository.name}/${branchName}`,
                  repositoryType: "meta-repo" as const,
                  strategy: "sibling" as const,
                },
              ]),
            ),
          destinationPathExists: () => true,
          discoverRepositories: async () => ({
            duration: 1,
            errors: [],
            repositories: selected,
            scanDepth: 1,
            scannedDirectories: 2,
            workspacePath: `${workspaceRoot}/repos`,
          }),
        }),
      ),
    ).rejects.toMatchObject({ details: { conflict: { repositoryName: "workspace" } } });
  });

  test.each([
    ["human", { dryRun: true }],
    ["JSON", { dryRun: true, json: true }],
  ])(
    "rejects duplicate absent planned destinations in %s dry-run before mutation",
    async (_mode, options) => {
      const selected = [
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "workspace",
          path: workspaceRoot,
        },
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "child",
          path: `${workspaceRoot}/repos/child`,
        },
      ];
      const events: string[] = [];
      const duplicateDestination = `${workspaceRoot}/shared/${branchName}`;

      await expect(
        executeCreate(
          branchName,
          options,
          baseDeps({
            calculateWorktreePathPlan: async (repositories) =>
              new Map(
                repositories.map((repository) => [
                  repository,
                  {
                    path: duplicateDestination,
                    repositoryType: "meta-repo" as const,
                    strategy: "sibling" as const,
                  },
                ]),
              ),
            createCoordinatedWorktrees: async (...args) => {
              events.push("create");
              return baseDeps().createCoordinatedWorktrees!(...args);
            },
            discoverRepositories: async () => ({
              duration: 1,
              errors: [],
              repositories: selected,
              scanDepth: 1,
              scannedDirectories: 2,
              workspacePath: `${workspaceRoot}/repos`,
            }),
            isGitRepository: async () => false,
            reconcileManagedIgnore: async (...args) => {
              events.push("managed-ignore");
              return baseDeps().reconcileManagedIgnore!(...args);
            },
          }),
        ),
      ).rejects.toMatchObject({ details: { conflict: { repositoryName: "child" } } });
      expect(events).toEqual([]);
    },
  );

  test.each([
    ["human", { dryRun: true }],
    ["JSON", { dryRun: true, json: true }],
  ])(
    "rejects symlink-equivalent absent planned destinations in %s dry-run before mutation",
    async (_mode, options) => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "arashi-duplicate-plan-alias-"));
      const realParent = join(fixtureRoot, "real");
      const aliasParent = join(fixtureRoot, "alias");
      await mkdir(realParent);
      await symlink(realParent, aliasParent, process.platform === "win32" ? "junction" : "dir");
      const selected = [
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "workspace",
          path: workspaceRoot,
        },
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "child",
          path: `${workspaceRoot}/repos/child`,
        },
      ];
      const events: string[] = [];

      try {
        await expect(
          executeCreate(
            branchName,
            options,
            baseDeps({
              calculateWorktreePathPlan: async (repositories) =>
                new Map(
                  repositories.map((repository, index) => [
                    repository,
                    {
                      path: join(index === 0 ? realParent : aliasParent, "shared", branchName),
                      repositoryType: "meta-repo" as const,
                      strategy: "sibling" as const,
                    },
                  ]),
                ),
              createCoordinatedWorktrees: async (...args) => {
                events.push("create");
                return baseDeps().createCoordinatedWorktrees!(...args);
              },
              discoverRepositories: async () => ({
                duration: 1,
                errors: [],
                repositories: selected,
                scanDepth: 1,
                scannedDirectories: 2,
                workspacePath: `${workspaceRoot}/repos`,
              }),
              isGitRepository: async () => false,
              reconcileManagedIgnore: async (...args) => {
                events.push("managed-ignore");
                return baseDeps().reconcileManagedIgnore!(...args);
              },
            }),
          ),
        ).rejects.toMatchObject({ details: { conflict: { repositoryName: "child" } } });
        expect(events).toEqual([]);
      } finally {
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
  );

  test.each([
    ["human", { dryRun: true }],
    ["JSON", { dryRun: true, json: true }],
  ])(
    "rejects case-equivalent absent planned destinations in %s dry-run on case-insensitive filesystems",
    async (_mode, options) => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "arashi-duplicate-plan-case-"));
      const existingParent = join(fixtureRoot, "existing");
      await mkdir(existingParent);
      const caseAliasResolves = await realpath(join(fixtureRoot, "EXISTING"))
        .then(() => true)
        .catch(() => false);
      if (!caseAliasResolves) {
        await rm(fixtureRoot, { force: true, recursive: true });
        return;
      }
      const selected = [
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "workspace",
          path: workspaceRoot,
        },
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "child",
          path: `${workspaceRoot}/repos/child`,
        },
      ];
      const events: string[] = [];

      try {
        await expect(
          executeCreate(
            branchName,
            options,
            baseDeps({
              calculateWorktreePathPlan: async (repositories) =>
                new Map(
                  repositories.map((repository, index) => [
                    repository,
                    {
                      path: join(existingParent, "missing", index === 0 ? "LEAF" : "leaf"),
                      repositoryType: "meta-repo" as const,
                      strategy: "sibling" as const,
                    },
                  ]),
                ),
              createCoordinatedWorktrees: async (...args) => {
                events.push("create");
                return baseDeps().createCoordinatedWorktrees!(...args);
              },
              discoverRepositories: async () => ({
                duration: 1,
                errors: [],
                repositories: selected,
                scanDepth: 1,
                scannedDirectories: 2,
                workspacePath: `${workspaceRoot}/repos`,
              }),
              isGitRepository: async () => false,
              reconcileManagedIgnore: async (...args) => {
                events.push("managed-ignore");
                return baseDeps().reconcileManagedIgnore!(...args);
              },
            }),
          ),
        ).rejects.toMatchObject({ details: { conflict: { repositoryName: "child" } } });
        expect(events).toEqual([]);
      } finally {
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
  );

  test.each([
    ["human", { dryRun: true }],
    ["JSON", { dryRun: true, json: true }],
  ])(
    "rejects normalization-equivalent absent planned destinations in %s dry-run on normalizing filesystems",
    async (_mode, options) => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "arashi-duplicate-plan-normalization-"));
      const composed = "é";
      const decomposed = "e\u0301";
      const probe = join(fixtureRoot, composed);
      await mkdir(probe);
      const normalizationAliases = await Promise.all([
        lstat(probe),
        lstat(join(fixtureRoot, decomposed)),
      ])
        .then(([first, second]) => first.dev === second.dev && first.ino === second.ino)
        .catch(() => false);
      await rm(probe, { force: true, recursive: true });
      if (!normalizationAliases) {
        await rm(fixtureRoot, { force: true, recursive: true });
        return;
      }
      const selected = [
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "workspace",
          path: workspaceRoot,
        },
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "child",
          path: `${workspaceRoot}/repos/child`,
        },
      ];
      const events: string[] = [];

      try {
        await expect(
          executeCreate(
            branchName,
            options,
            baseDeps({
              calculateWorktreePathPlan: async (repositories) =>
                new Map(
                  repositories.map((repository, index) => [
                    repository,
                    {
                      path: join(
                        fixtureRoot,
                        "planned",
                        index === 0 ? composed : decomposed,
                        "leaf",
                      ),
                      repositoryType: "meta-repo" as const,
                      strategy: "sibling" as const,
                    },
                  ]),
                ),
              createCoordinatedWorktrees: async (...args) => {
                events.push("create");
                return baseDeps().createCoordinatedWorktrees!(...args);
              },
              discoverRepositories: async () => ({
                duration: 1,
                errors: [],
                repositories: selected,
                scanDepth: 1,
                scannedDirectories: 2,
                workspacePath: `${workspaceRoot}/repos`,
              }),
              isGitRepository: async () => false,
              reconcileManagedIgnore: async (...args) => {
                events.push("managed-ignore");
                return baseDeps().reconcileManagedIgnore!(...args);
              },
            }),
          ),
        ).rejects.toMatchObject({ details: { conflict: { repositoryName: "child" } } });
        expect(events).toEqual([]);
      } finally {
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
  );

  test.each([
    ["human", { dryRun: true }],
    ["JSON", { dryRun: true, json: true }],
  ])(
    "rejects planned destinations traversing dangling aliases in %s dry-run before mutation",
    async (_mode, options) => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "arashi-duplicate-plan-dangling-"));
      const absentTarget = join(fixtureRoot, "absent-target");
      const firstAlias = join(fixtureRoot, "first-alias");
      const secondAlias = join(fixtureRoot, "second-alias");
      const symlinkType = process.platform === "win32" ? "junction" : "dir";
      await symlink(absentTarget, firstAlias, symlinkType);
      await symlink(absentTarget, secondAlias, symlinkType);
      const selected = [
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "workspace",
          path: workspaceRoot,
        },
        {
          defaultBranch: "main",
          hasSetupScript: false,
          name: "child",
          path: `${workspaceRoot}/repos/child`,
        },
      ];
      const events: string[] = [];

      try {
        await expect(
          executeCreate(
            branchName,
            options,
            baseDeps({
              calculateWorktreePathPlan: async (repositories) =>
                new Map(
                  repositories.map((repository, index) => [
                    repository,
                    {
                      path: join(index === 0 ? firstAlias : secondAlias, "shared", branchName),
                      repositoryType: "meta-repo" as const,
                      strategy: "sibling" as const,
                    },
                  ]),
                ),
              createCoordinatedWorktrees: async (...args) => {
                events.push("create");
                return baseDeps().createCoordinatedWorktrees!(...args);
              },
              discoverRepositories: async () => ({
                duration: 1,
                errors: [],
                repositories: selected,
                scanDepth: 1,
                scannedDirectories: 2,
                workspacePath: `${workspaceRoot}/repos`,
              }),
              isGitRepository: async () => false,
              reconcileManagedIgnore: async (...args) => {
                events.push("managed-ignore");
                return baseDeps().reconcileManagedIgnore!(...args);
              },
            }),
          ),
        ).rejects.toMatchObject({ details: { conflict: { repositoryName: "workspace" } } });
        expect(events).toEqual([]);
      } finally {
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
  );

  test.each([true, false])(
    "preflights explicit or configured Rex sessions before mutation (explicit %s)",
    async (explicit) => {
      const events: string[] = [];
      await expect(
        executeCreate(
          branchName,
          explicit ? { rex: true } : {},
          baseDeps({
            env: { REX_BLOCK: "block:01a267f7-d981-74b7-bb8e-ad6b371d9776" },
            platform: "darwin",
            loadConfigWithFallback: async () =>
              createLoadedConfig({ defaults: { create: { launch: explicit ? "none" : "rex" } } }),
            runProcess: async (command) => {
              events.push(command.join(" "));
              return { exitCode: 1, stderr: "missing", stdout: "" };
            },
            reconcileManagedIgnore: async (...args) => {
              events.push("ignore");
              return baseDeps().reconcileManagedIgnore!(...args);
            },
            createCoordinatedWorktrees: async () => {
              events.push("create");
              return createSummary();
            },
          }),
        ),
      ).rejects.toThrow("Rex CLI missing");
      expect(events).toEqual(["which rex"]);
    },
  );

  const rexBlock = "block:01a267f7-d981-74b7-bb8e-ad6b371d9776";
  test.each([
    ["blank", " ", 0],
    ["partial", "371d9776", 0],
    ["missing CLI", rexBlock, 1],
    ["stale", rexBlock, 2],
    ["malformed", rexBlock, 2],
    ["different session", rexBlock, 2],
    ["live", rexBlock, 3],
    ["unavailable auto IDE", rexBlock, 3],
  ] as const)(
    "preflights Rex before create hooks and mutations (%s)",
    async (scenario, block, count) => {
      const events: string[] = [];
      const result = executeCreate(
        branchName,
        { tab: true },
        baseDeps({
          createCoordinatedWorktrees: async () => {
            events.push("create");
            return createSummary(resolve("/workspace/rex & spaces"));
          },
          env: {
            REX_BLOCK: block,
            TERM_PROGRAM: "rex",
            ...(scenario === "unavailable auto IDE" ? { VSCODE_GIT_IPC_HANDLE: "inherited" } : {}),
          },
          platform: "darwin",
          reconcileManagedIgnore: async (...args) => {
            events.push("ignore");
            return baseDeps().reconcileManagedIgnore!(...args);
          },
          runProcess: async (command) => {
            events.push(command.join(" "));
            if (command[0] === "which") {
              return {
                exitCode: command[1] === "code" || scenario === "missing CLI" ? 1 : 0,
                stderr: "",
                stdout: "",
              };
            }
            if (command[2] === "window") {
              return { exitCode: 0, stderr: "", stdout: '{"window_id":"created"}' };
            }
            const pane = { block_id: scenario === "different session" ? "other" : block };
            return {
              exitCode: scenario === "stale" ? 3 : 0,
              stderr: "",
              stdout:
                scenario === "malformed"
                  ? "bad"
                  : JSON.stringify({ windows: [{ layers: [{ blocks: [pane] }] }] }),
            };
          },
        }),
      );
      const checks = ["which rex", `rex --autostart=false session inspect ${block} --json`];
      if (scenario === "unavailable auto IDE") {
        checks.unshift("which code");
      }
      if (scenario === "live" || scenario === "unavailable auto IDE") {
        await expect(result).resolves.toBe(0);
        expect(events).toEqual([
          ...checks,
          "ignore",
          "create",
          `rex --autostart=false window new -s ${block} --cwd ${resolve("/workspace/rex & spaces")} --json`,
        ]);
      } else {
        await expect(result).rejects.toMatchObject({ code: "TAB_DISPOSITION_UNSUPPORTED" });
        expect(events).toEqual(checks.slice(0, count));
      }
    },
  );

  test("preflights a knowably unsupported tab before managed ignore or creation", async () => {
    let reconciled = false;
    let created = false;
    await expect(
      executeCreate(
        branchName,
        { tab: true },
        baseDeps({
          env: {},
          platform: "linux",
          reconcileManagedIgnore: async (...args) => {
            reconciled = true;
            return baseDeps().reconcileManagedIgnore!(...args);
          },
          createCoordinatedWorktrees: async (...args) => {
            created = true;
            return baseDeps().createCoordinatedWorktrees!(...args);
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "TAB_DISPOSITION_UNSUPPORTED" });
    expect(reconciled).toBe(false);
    expect(created).toBe(false);
  });

  test("rejects an available auto IDE tab before managed ignore, hooks, branches, or worktrees", async () => {
    const events: string[] = [];
    await expect(
      executeCreate(
        branchName,
        { tab: true },
        baseDeps({
          env: { TERM_PROGRAM: "vscode" },
          platform: "darwin",
          runProcess: async (command) => {
            events.push(command.join(" "));
            return { exitCode: 0, stderr: "", stdout: "/usr/bin/code\n" };
          },
          reconcileManagedIgnore: async (...args) => {
            events.push("MUTATION managed-ignore");
            return baseDeps().reconcileManagedIgnore!(...args);
          },
          createCoordinatedWorktrees: async (...args) => {
            events.push("MUTATION create");
            return baseDeps().createCoordinatedWorktrees!(...args);
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "TAB_DISPOSITION_UNSUPPORTED" });
    expect(events).toEqual(["which code"]);
  });

  test("lets an unavailable auto IDE fall through to the canonical platform tab mapping", async () => {
    const events: string[] = [];
    await expect(
      executeCreate(
        branchName,
        { tab: true },
        baseDeps({
          env: { TERM_PROGRAM: "vscode", WT_SESSION: "session" },
          platform: "win32",
          runProcess: async (command) => {
            events.push(command.join(" "));
            return { exitCode: 1, stderr: "missing", stdout: "" };
          },
          reconcileManagedIgnore: async (...args) => {
            events.push("MUTATION managed-ignore");
            return baseDeps().reconcileManagedIgnore!(...args);
          },
          createCoordinatedWorktrees: async (...args) => {
            events.push("MUTATION create");
            return baseDeps().createCoordinatedWorktrees!(...args);
          },
          launchSwitchTarget: async (_candidate, options) => ({
            command: ["wt.exe"],
            disposition: options.disposition,
            mode: "fallback",
          }),
        }),
      ),
    ).resolves.toBe(0);
    expect(events[0]).toBe("where code");
    expect(events).toContain("MUTATION managed-ignore");
    expect(events).toContain("MUTATION create");
  });

  test("keeps configured create mutation-free when Terminal.app tabs are unsupported", async () => {
    const events: string[] = [];
    await expect(
      executeCreate(
        branchName,
        { tab: true },
        baseDeps({
          env: { SHELL: "/bin/zsh", TERM_PROGRAM: "Apple_Terminal" },
          platform: "darwin",
          runProcess: async (command) => {
            events.push(command[0] ?? "unknown");
            return { exitCode: 0, stderr: "", stdout: "" };
          },
          reconcileManagedIgnore: async (...args) => {
            events.push("MUTATION managed-ignore");
            return baseDeps().reconcileManagedIgnore!(...args);
          },
          createCoordinatedWorktrees: async (...args) => {
            events.push("MUTATION create");
            return baseDeps().createCoordinatedWorktrees!(...args);
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "TAB_DISPOSITION_UNSUPPORTED",
      context: { disposition: "tab", launcher: "terminal" },
      message: expect.stringContaining("Command-T"),
    });
    expect(events).toEqual([]);
  });

  test.each([undefined, "", "   "])(
    "rejects explicit tmux context %s before configured creation",
    async (tmuxValue) => {
      let creationCalled = false;
      await expect(
        executeCreate(
          branchName,
          { tmux: true },
          baseDeps({
            createCoordinatedWorktrees: async () => {
              creationCalled = true;
              return createSummary();
            },
            env: { TMUX: tmuxValue },
          }),
        ),
      ).rejects.toMatchObject({ code: "TMUX_CONTEXT_REQUIRED" });
      expect(creationCalled).toBe(false);
    },
  );

  test.each([
    {
      code: "SESH_REQUIRES_TMUX",
      env: { TMUX: "   " },
      expectedEvents: [],
      lookupExitCode: 0,
    },
    {
      code: "SESH_NOT_FOUND",
      env: { TMUX: "/tmp/tmux" },
      expectedEvents: [`${process.platform === "win32" ? "where" : "which"} sesh`],
      lookupExitCode: 1,
    },
  ])("rejects sesh $code before managed-ignore, hooks, branches, or worktrees", async (fixture) => {
    const events: string[] = [];
    await expect(
      executeCreate(
        branchName,
        { sesh: true },
        baseDeps({
          env: fixture.env,
          runProcess: async (command) => {
            events.push(command.join(" "));
            return { exitCode: fixture.lookupExitCode, stderr: "missing", stdout: "" };
          },
          reconcileManagedIgnore: async (...args) => {
            events.push("MUTATION managed-ignore");
            return baseDeps().reconcileManagedIgnore!(...args);
          },
          createCoordinatedWorktrees: async (...args) => {
            events.push("MUTATION branch-worktree-hooks");
            return baseDeps().createCoordinatedWorktrees!(...args);
          },
        }),
      ),
    ).rejects.toMatchObject({ code: fixture.code });
    expect(events).toEqual(fixture.expectedEvents);
  });

  test.each(["sesh", "rex"] as const)(
    "dry-run %s skips runtime prerequisite execution",
    async (launcher) => {
      const commands: string[][] = [];
      await expect(
        executeCreate(
          branchName,
          { dryRun: true, [launcher]: true },
          baseDeps({
            env: {},
            runProcess: async (command) => {
              commands.push(command);
              return { exitCode: 1, stderr: "missing", stdout: "" };
            },
            createCoordinatedWorktrees: async () => ({
              ...createSummary(),
              dryRunOutcome: {
                conflicts: [],
                overallStatus: "actionable",
                plannedWorktrees: [],
                targetActionByRepositoryPath: createSummary().targetActionByRepositoryPath,
                summaryCounts: { blockingTotal: 0, conflictTotal: 0, plannedTotal: 0 },
              },
              isDryRun: true,
            }),
          }),
        ),
      ).resolves.toBe(0);
      expect(commands).toEqual([]);
    },
  );

  test("explicit tmux overrides configured create mode", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      { tmux: true },
      baseDeps({
        env: { TMUX: "/tmp/tmux/default" },
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["tmux"], disposition: "window", mode: "tmux" };
        },
        loadConfigWithFallback: async () =>
          createLoadedConfig({
            defaults: { create: { launch: "sesh", switch: true } },
          }),
      }),
    );

    expect(launchCalls).toEqual([{ disposition: "window", sesh: false, tmux: true }]);
  });

  test("preserves configured worktrees when explicit tmux process launch fails", async () => {
    let creationCompleted = false;
    const commands: string[][] = [];

    await expect(
      executeCreate(
        branchName,
        { tmux: true },
        baseDeps({
          createCoordinatedWorktrees: async () => {
            creationCompleted = true;
            return createSummary();
          },
          env: { TMUX: "/tmp/tmux/default" },
          runProcess: async (command) => {
            commands.push(command);
            return { exitCode: 23, stderr: "tmux failed after create", stdout: "" };
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "LAUNCH_FAILED" });

    expect(creationCompleted).toBe(true);
    expect(commands).toEqual([["tmux", "new-window", "-c", `${workspaceRoot}/${branchName}`]]);
  });

  test("applies configured create launch defaults", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      {},
      baseDeps({
        env: { TMUX: "/tmp/tmux/default" },
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["tmux"], disposition: "window", mode: "sesh" };
        },
        loadConfigWithFallback: async () =>
          createLoadedConfig({
            defaults: {
              create: {
                launch: "sesh",
                switch: true,
              },
            },
          }),
        runProcess: async () => ({ exitCode: 0, stderr: "", stdout: "/usr/bin/sesh\n" }),
      }),
    );

    expect(launchCalls).toEqual([{ disposition: "window", sesh: true }]);
  });

  test("preserves cmux launch mode for configured post-create launch", async () => {
    const launchCandidates: string[] = [];

    await executeCreate(
      branchName,
      {},
      baseDeps({
        launchSwitchTarget: async (candidate) => {
          launchCandidates.push(candidate.worktreePath);
          return { command: ["cmux", "workspace", "create"], disposition: "window", mode: "cmux" };
        },
        loadConfigWithFallback: async () =>
          createLoadedConfig({
            defaults: {
              create: {
                launch: "auto",
                switch: true,
              },
            },
          }),
      }),
    );

    expect(launchCandidates).toEqual([`${workspaceRoot}/${branchName}`]);
  });

  test("reports cmux launch failure after preserving created worktrees", async () => {
    let creationCompleted = false;

    await expect(
      executeCreate(
        branchName,
        { launch: true },
        baseDeps({
          createCoordinatedWorktrees: async () => {
            creationCompleted = true;
            return createSummary();
          },
          launchSwitchTarget: async () => {
            throw new Error("cmux socket access denied");
          },
        }),
      ),
    ).rejects.toThrow("cmux socket access denied");

    expect(creationCompleted).toBe(true);
  });

  test("applies editor-scoped create defaults for editor-hosted invocations", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      { editorHost: "vscode" },
      baseDeps({
        env: { TMUX: "/tmp/tmux/default" },
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["tmux"], disposition: "window", mode: "sesh" };
        },
        loadConfigWithFallback: async () =>
          createLoadedConfig({
            defaults: {
              create: {
                launch: "auto",
                switch: true,
              },
              editors: {
                vscode: {
                  create: {
                    launch: "sesh",
                  },
                },
              },
            },
          }),
        runProcess: async () => ({ exitCode: 0, stderr: "", stdout: "/usr/bin/sesh\n" }),
      }),
    );

    expect(launchCalls).toEqual([{ disposition: "window", sesh: true }]);
  });

  test("allows one-off opt-out from configured create launch defaults", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      { launch: false },
      baseDeps({
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["tmux"], disposition: "window", mode: "sesh" };
        },
        loadConfigWithFallback: async () =>
          createLoadedConfig({
            defaults: {
              create: {
                launch: "sesh",
                switch: true,
              },
            },
          }),
      }),
    );

    expect(launchCalls).toHaveLength(0);
  });

  test("preserves backward compatibility when create defaults are absent", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      {},
      baseDeps({
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["open"], disposition: "window", mode: "fallback" };
        },
      }),
    );

    expect(launchCalls).toHaveLength(0);
  });

  test("omitted base keeps the parent current branch and child detected default", async () => {
    let selectedRepositories: Parameters<
      NonNullable<CreateCommandDependencies["createCoordinatedWorktrees"]>
    >[1] = [];

    await executeCreate(
      branchName,
      {},
      baseDeps({
        createCoordinatedWorktrees: async (_branch, repositories) => {
          selectedRepositories = repositories;
          return createSummary();
        },
        discoverRepositories: async () => ({
          duration: 1,
          errors: [],
          repositories: [
            {
              defaultBranch: "develop",
              hasSetupScript: false,
              name: "child",
              path: "/workspace/repos/child",
            },
          ],
          scanDepth: 0,
          scannedDirectories: 1,
          workspacePath: `${workspaceRoot}/repos`,
        }),
        resolveCurrentBranch: async () => "feature/current-parent",
      }),
    );

    expect(
      selectedRepositories.map(({ defaultBranch, name }) => ({ defaultBranch, name })),
    ).toEqual([
      { defaultBranch: "feature/current-parent", name: "workspace" },
      { defaultBranch: "develop", name: "child" },
    ]);
  });

  test("omitted base keeps the configured JSON output shape base-free", async () => {
    const stdout: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });

    try {
      expect(await executeCreate(branchName, { json: true }, baseDeps())).toBe(0);
    } finally {
      write.mockRestore();
    }

    expect(stdout).toHaveLength(1);
    const envelope = JSON.parse(stdout[0]!) as { data: Record<string, unknown> };
    expect(envelope.data).not.toHaveProperty("base");
    expect(envelope.data.repositories).toEqual([
      expect.not.objectContaining({ base: expect.anything() }),
    ]);
  });

  test.each(["sesh", "rex"] as const)("T3 suppresses configured %s launch", async (launch) => {
    const stdout: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    let launchCalls = 0;
    let dispatchedWorkspace = "";
    try {
      expect(
        await executeCreate(
          branchName,
          { json: true, t3: "Implement the accepted design" },
          baseDeps({
            dispatchT3Handoff: async (input) => {
              dispatchedWorkspace = input.workspacePath;
              return {
                adapter: "native",
                adapterVersion: "2",
                dispatch: { status: "succeeded" },
                environment: { id: "environment-1", serverVersion: "0.1.15" },
                permission: input.request.permission,
                project: { created: true, id: "project-1", title: "Feature" },
                promptDigest: input.request.promptDigest,
                receiptPath: "/workspace/.git/.arashi-t3-handoffs/receipt.json",
                retry: { guidance: "already running", safe: false },
                status: "succeeded",
                thread: { id: "thread-1", title: "Task" },
                ui: { exactThread: false, kind: "none", mode: "none", status: "skipped" },
                workspacePath: input.workspacePath,
              };
            },
            launchSwitchTarget: async () => {
              launchCalls += 1;
              return { command: [], disposition: "window", mode: "fallback" };
            },
            loadConfigWithFallback: async () =>
              createLoadedConfig({ defaults: { create: { launch, switch: true } } }),
            preflightT3Native: async () => ({
              baseDir: "/t3",
              cli: "t3",
              origin: "http://127.0.0.1:3773",
              environmentId: "environment-1",
              serverVersion: "0.1.15",
              settings: {},
              config: {},
            }),
          }),
        ),
      ).toBe(0);
    } finally {
      write.mockRestore();
    }

    expect(launchCalls).toBe(0);
    expect(dispatchedWorkspace).toBe("/workspace/workspace/feature/defaults");
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: true,
      data: {
        t3Handoff: {
          permission: "full-access",
          project: { id: "project-1" },
          thread: { id: "thread-1" },
          ui: { mode: "none" },
        },
      },
    });
  });

  test("does not dispatch T3 after moving changes fails", async () => {
    const stdout: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    const dispatch = vi.fn();
    const repository = {
      repositoryName: "workspace",
      path: "/workspace",
      branch: "main",
      isMain: true,
      dirty: true,
      dirtyDetails: {
        modifiedFiles: 1,
        stagedFiles: 0,
        untrackedFiles: 0,
        deletedFiles: 0,
        totalFiles: 1,
        summary: "modified",
      },
    };
    const workspace = {
      label: "workspace",
      ref: "main",
      primaryPath: "/workspace",
      branch: "main",
      repositories: [repository],
      dirtyRepositories: [repository],
    };
    try {
      expect(
        await executeCreate(
          branchName,
          { json: true, t3: "task", moveChanges: true },
          baseDeps({
            preflightT3Native: async () => ({
              baseDir: "/t3",
              cli: "t3",
              origin: "http://127.0.0.1:3773",
              environmentId: "environment-1",
              serverVersion: "0.1.15",
              settings: {},
              config: {},
            }),
            dispatchT3Handoff: dispatch,
            resolvePostCreateDirtyGuidance: async () => ({
              guidance: null,
              source: workspace,
              target: {
                ...workspace,
                primaryPath: "/target",
                repositories: [{ ...repository, path: "/target", dirty: false }],
                dirtyRepositories: [],
              },
            }),
            executeMovePlan: async () => ({
              source: workspace,
              target: workspace,
              movedCount: 0,
              skippedCount: 0,
              failedCount: 1,
              results: [
                {
                  repositoryName: "workspace",
                  status: "manual-recovery",
                  message: "apply failed",
                  recoveryCommand: "git stash apply",
                },
              ],
            }),
          }),
        ),
      ).toBe(1);
    } finally {
      write.mockRestore();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: {
        code: "T3_WORKSPACE_PREPARATION_FAILED",
        details: {
          t3Handoff: { adapterVersion: "2", status: "failed", receiptPath: null },
          moveSummary: { failedCount: 1 },
        },
      },
    });
  });

  test("uncertain T3 launch reports saved IDs without claiming the thread was never created", async () => {
    const logs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((message) => {
      logs.push(String(message));
    });
    try {
      expect(
        await executeCreate(
          branchName,
          { t3: "Check the workspace" },
          baseDeps({
            preflightT3Native: async () => ({
              baseDir: "/t3",
              cli: "t3",
              origin: "http://127.0.0.1:3773",
              environmentId: "environment-1",
              serverVersion: "0.1.15",
              settings: {},
              config: {},
            }),
            dispatchT3Handoff: async (input) => {
              throw new T3HandoffError(
                "T3_DISPATCH_UNCERTAIN",
                "Lost acknowledgement",
                {},
                {
                  adapter: "native",
                  adapterVersion: "2",
                  status: "indeterminate",
                  dispatch: { status: "indeterminate" },
                  environment: { id: "environment-1", serverVersion: "0.1.15" },
                  permission: input.request.permission,
                  project: { id: "project-1", created: false, title: null },
                  thread: { id: null, title: null },
                  native: {
                    environmentId: "environment-1",
                    projectId: "project-1",
                    threadId: "saved-thread",
                    messageId: "saved-message",
                    phase: "submitting",
                  },
                  promptDigest: input.request.promptDigest,
                  receiptPath: "/workspace/receipt.json",
                  retry: { safe: false, guidance: "Reconcile first." },
                  ui: { exactThread: false, kind: "none", mode: "none", status: "skipped" },
                  workspacePath: input.workspacePath,
                },
              );
            },
          }),
        ),
      ).toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(logs.join("\n")).toContain("saved-thread");
    expect(logs.join("\n")).toContain("saved-message");
    expect(logs.join("\n")).not.toContain("T3 thread: not created");
  });

  test("preserves successful creation details when T3 dispatch definitely fails", async () => {
    const stdout: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    let created = false;
    try {
      expect(
        await executeCreate(
          branchName,
          { json: true, t3: "Implement the accepted design" },
          baseDeps({
            createCoordinatedWorktrees: async () => {
              created = true;
              return createSummary();
            },
            dispatchT3Handoff: async (input) => {
              const result: T3HandoffResult = {
                adapter: "native",
                adapterVersion: "2",
                dispatch: { status: "failed" },
                environment: { id: null, serverVersion: null },
                error: { code: "T3_AUTH_FAILED", message: "not paired" },
                permission: input.request.permission,
                project: { created: null, id: null, title: null },
                promptDigest: input.request.promptDigest,
                receiptPath: "/workspace/.git/.arashi-t3-handoffs/receipt.json",
                retry: { guidance: "pair T3, then retry", safe: true },
                status: "failed",
                thread: { id: null, title: null },
                ui: { exactThread: null, kind: null, mode: "none", status: "skipped" },
                workspacePath: input.workspacePath,
              };
              throw new T3HandoffError(
                "T3_AUTH_FAILED",
                "not paired",
                { status: "failed" },
                result,
              );
            },
            preflightT3Native: async () => ({
              baseDir: "/t3",
              cli: "t3",
              origin: "http://127.0.0.1:3773",
              environmentId: "environment-1",
              serverVersion: "0.1.15",
              settings: {},
              config: {},
            }),
          }),
        ),
      ).toBe(1);
    } finally {
      write.mockRestore();
    }

    expect(created).toBe(true);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: {
        code: "T3_AUTH_FAILED",
        details: {
          failureCount: 0,
          repositories: [{ status: "success" }],
          rolledBack: false,
          t3Handoff: {
            dispatch: { status: "failed" },
            retry: { safe: true },
            status: "failed",
            ui: { mode: "none", status: "skipped" },
          },
        },
      },
    });
  });

  test("keeps T3 optional and reports human dry-run stages", async () => {
    let preflightCalls = 0;
    await expect(
      executeCreate(
        branchName,
        {},
        baseDeps({
          preflightT3Native: async () => {
            preflightCalls += 1;
            throw new Error("ordinary create must not require t3code");
          },
        }),
      ),
    ).resolves.toBe(0);
    expect(preflightCalls).toBe(0);

    const logs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((message) => {
      logs.push(String(message));
    });
    try {
      await expect(
        executeCreate(
          branchName,
          { dryRun: true, t3: "Plan the accepted task" },
          baseDeps({
            createCoordinatedWorktrees: async () => {
              const summary = createSummary();
              return {
                ...summary,
                dryRunOutcome: {
                  conflicts: [],
                  overallStatus: "actionable" as const,
                  plannedWorktrees: [],
                  summaryCounts: { blockingTotal: 0, conflictTotal: 0, plannedTotal: 1 },
                  targetActionByRepositoryPath: summary.targetActionByRepositoryPath,
                },
                isDryRun: true,
              };
            },
            dispatchT3Handoff: async (input) => {
              expect(input.dryRun).toBe(true);
              return {
                adapter: "native",
                adapterVersion: "2",
                dispatch: { status: "planned" },
                environment: { id: null, serverVersion: null },
                permission: input.request.permission,
                project: { created: null, id: null, title: null },
                promptDigest: input.request.promptDigest,
                receiptPath: null,
                retry: { guidance: "Dry-run only", safe: false },
                status: "planned",
                thread: { id: null, title: null },
                ui: { exactThread: null, kind: null, mode: "none", status: "skipped" },
                workspacePath: input.workspacePath,
              };
            },
            preflightT3Native: async (_cwd, _dependencies, _settings, dryRun) => {
              expect(dryRun).toBe(true);
              preflightCalls += 1;
              return {
                baseDir: "/t3",
                cli: "t3",
                origin: "http://127.0.0.1:3773",
                environmentId: "environment-1",
                serverVersion: "0.1.15",
                settings: {},
                config: {},
              };
            },
          }),
        ),
      ).resolves.toBe(0);
    } finally {
      log.mockRestore();
    }

    expect(preflightCalls).toBe(1);
    expect(logs.join("\n")).toContain("T3 permission: full-access");
    expect(logs.join("\n")).toContain("T3 dispatch: planned");
    expect(logs.join("\n")).toContain("T3 UI: skipped (none)");
  });

  test("rejects invalid T3 input and explicit launch before workspace resolution", async () => {
    let resolved = false;
    const dependencies = baseDeps({
      resolveWorkspaceContext: async () => {
        resolved = true;
        throw new Error("must not resolve");
      },
    });

    await expect(executeCreate(branchName, { t3: true }, dependencies)).rejects.toMatchObject({
      code: "T3_PROMPT_SOURCE_REQUIRED",
    });
    await expect(
      executeCreate(branchName, { launch: true, t3: "task" }, dependencies),
    ).rejects.toMatchObject({ code: "T3_LAUNCH_CONFLICT" });
    await expect(
      executeCreate(branchName, { rex: true, t3: "task" }, dependencies),
    ).rejects.toMatchObject({ code: "T3_LAUNCH_CONFLICT" });
    expect(resolved).toBe(false);
  });

  test("rejects T3 handoff when repository selection omits the parent", async () => {
    let created = false;
    await expect(
      executeCreate(
        branchName,
        { t3: "task" },
        baseDeps({
          applyRepositoryFilter: async () => [],
          createCoordinatedWorktrees: async () => {
            created = true;
            return createSummary();
          },
          preflightT3Native: async () => ({
            baseDir: "/t3",
            cli: "t3",
            origin: "http://127.0.0.1:3773",
            environmentId: "environment-1",
            serverVersion: "0.1.15",
            settings: {},
            config: {},
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "T3_PARENT_WORKSPACE_REQUIRED" });
    expect(created).toBe(false);
  });

  test("does not apply terminal defaults to editor-hosted create without editor overrides", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      { editorHost: "cursor" },
      baseDeps({
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["tmux"], disposition: "window", mode: "sesh" };
        },
        loadConfigWithFallback: async () =>
          createLoadedConfig({
            defaults: {
              create: {
                launch: "sesh",
                switch: true,
              },
            },
          }),
      }),
    );

    expect(launchCalls).toHaveLength(0);
  });

  test("allows explicit create launch override without config defaults", async () => {
    const launchCalls = createLaunchCalls();

    await executeCreate(
      branchName,
      { launch: true },
      baseDeps({
        launchSwitchTarget: async (_candidate, options) => {
          launchCalls.push(options);
          return { command: ["open"], disposition: "window", mode: "fallback" };
        },
      }),
    );

    expect(launchCalls).toEqual([{ disposition: "window", sesh: false }]);
  });

  test("rejects configured launch in JSON mode before repository discovery", async () => {
    let discoveryCalls = 0;
    const originalWrite = process.stdout.write;
    let stdout = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      const exitCode = await executeCreate(
        branchName,
        { json: true },
        baseDeps({
          discoverRepositories: async () => {
            discoveryCalls += 1;
            throw new Error("repository discovery must not run");
          },
          loadConfigWithFallback: async () =>
            createLoadedConfig({ defaults: { create: { launch: "auto" } } }),
        }),
      );
      expect(exitCode).toBe(1);
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(discoveryCalls).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      command: "create",
      error: { code: "JSON_UNSUPPORTED_FOR_MODE", details: { mode: "interactive-or-launch" } },
      ok: false,
    });
  });

  test("retains managed ignore state when rollback leaves a residual worktree", async () => {
    let restoreCalls = 0;
    const managedIgnore = {
      appliedRules: ["repos/"],
      attempted: true,
      changed: true,
      fileChanges: { local: true, preference: false, tracked: false },
      localExcludePath: "/workspace/.git/info/exclude",
      paths: [],
      plannedRules: ["repos/"],
      restored: false,
      scope: "local" as const,
      staleRules: [],
      storedPreference: null,
      trackedIgnorePath: "/workspace/.gitignore",
      warnings: [],
    };
    const failedSummary = {
      ...createSummary(),
      rolledBack: true,
    };

    await expect(
      executeCreate(
        branchName,
        {},
        baseDeps({
          createCoordinatedWorktrees: async () => failedSummary,
          pathExists: () => true,
          reconcileManagedIgnore: async () => managedIgnore,
          restoreManagedIgnore: async () => {
            restoreCalls += 1;
          },
        }),
      ),
    ).rejects.toThrow('process.exit unexpectedly called with "1"');

    expect(restoreCalls).toBe(0);
    expect(managedIgnore.changed).toBe(true);
  });

  test("restores managed ignore state after a complete worktree rollback", async () => {
    let restoreCalls = 0;
    const managedIgnore = {
      appliedRules: ["repos/"],
      attempted: true,
      changed: true,
      fileChanges: { local: true, preference: false, tracked: false },
      localExcludePath: "/workspace/.git/info/exclude",
      paths: [],
      plannedRules: ["repos/"],
      restored: false,
      scope: "local" as const,
      staleRules: [],
      storedPreference: null,
      trackedIgnorePath: "/workspace/.gitignore",
      warnings: [],
    };
    const failedSummary = {
      ...createSummary(),
      rolledBack: true,
    };

    await expect(
      executeCreate(
        branchName,
        {},
        baseDeps({
          createCoordinatedWorktrees: async () => failedSummary,
          pathExists: () => false,
          reconcileManagedIgnore: async () => managedIgnore,
          restoreManagedIgnore: async (result) => {
            restoreCalls += 1;
            result.changed = false;
            result.restored = true;
          },
        }),
      ),
    ).rejects.toThrow('process.exit unexpectedly called with "1"');

    expect(restoreCalls).toBe(1);
    expect(managedIgnore).toMatchObject({ changed: false, restored: true });
  });
});
