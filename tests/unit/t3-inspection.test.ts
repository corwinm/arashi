import { rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test, expect, vi } from "vitest";
import { switchFixture } from "../helpers/switch-t3-intent.ts";
import { dispatchT3Handoff, t3ReceiptPath } from "../../src/lib/t3-handoff.ts";
import { inspectHandoffs } from "../../src/lib/t3-inspection.ts";
import { navigation } from "../../src/lib/t3-navigation.ts";
const roots: string[] = [];
afterEach(async () =>
  Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
);
test("inspect only the selected intent namespace and preserve lock", async () => {
  const f = await switchFixture(roots);
  const path = f.input.workspacePath;
  expect((await inspectHandoffs(path, undefined, f.dependencies)).receipts).toEqual([]);
  const result = await dispatchT3Handoff(f.input);
  const lock = (await t3ReceiptPath(path)) + ".lock";
  await writeFile(lock, "LOCK-CANARY", { mode: 0o600 });
  const report = await inspectHandoffs(path, undefined, f.dependencies);
  expect(report.locked).toBe(true);
  expect(report.receipts[0]).toMatchObject({
    intent: "default",
    phase: "accepted",
    action: "preserve-lock",
  });
  expect(JSON.stringify(report)).not.toContain("CANARY");
  expect(await readFile(lock, "utf8")).toBe("LOCK-CANARY");
  expect((await navigation(result, false)).url).toBe(
    "https://app.t3.codes/threads/" + result.native!.environmentId + "/" + result.native!.threadId,
  );
});
test("reconcile lost reply without sending or changing receipt", async () => {
  const f = await switchFixture(roots);
  f.fail("orchestration.launchThread", "after");
  await expect(dispatchT3Handoff(f.input)).rejects.toThrow();
  const before = await f.receipt();
  const count = f.commands.length;
  const inspect = () => inspectHandoffs(f.input.workspacePath, f.input.environment, f.dependencies);
  expect((await inspect()).receipts[0]?.evidence).toBe("message-confirmed");
  f.messages.length = 0;
  expect((await inspect()).receipts[0]?.evidence).toBe("unverified");
  const run = f.dependencies.runProcess!;
  f.dependencies.runProcess = async (command, options) =>
    command.includes("list")
      ? { exitCode: 0, stdout: "invalid", stderr: "" }
      : run(command, options);
  await expect(inspect()).rejects.toMatchObject({ code: "T3_AUTH_CLEANUP_FAILED" });
  expect(await f.receipt()).toEqual(before);
  expect(f.commands).toHaveLength(count);
});

test("standalone create uses the new checkout and personal settings without initialization", async () => {
  const { mkdir, stat } = await import("node:fs/promises");
  const { resolveWorkspaceContext } = await import("../../src/lib/workspace-context.ts");
  const { executeCreate } = await import("../../src/commands/create.ts");
  const f = await switchFixture(roots);
  const root = f.input.workspacePath;
  await mkdir(join(root, ".worktrees"));
  await writeFile(join(root, ".gitignore"), ".worktrees/\n");
  const context = await resolveWorkspaceContext(root);
  if (context.mode !== "standalone") throw Error("standalone expected");
  context.config.defaults = { ...context.config.defaults, t3: { provider: "codex" } };
  const path = join(root, ".worktrees", "example");
  await expect(
    executeCreate(
      "example",
      { t3: "test", moveChanges: true },
      {
        resolveWorkspaceContext: async () => context,
        preflightT3Native: async () => {
          throw Error("unexpected preflight");
        },
      },
    ),
  ).rejects.toMatchObject({ code: "T3_STANDALONE_MOVE_UNSUPPORTED" });
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  delete f.input.switch;
  const run = (reuse = false) =>
    executeCreate(
      "example",
      { t3: "test", noHooks: true, conflict: reuse ? "REUSE_EXISTING" : undefined },
      {
        resolveWorkspaceContext: async () => context,
        preflightT3Native: async (_cwd, _deps, settings) => {
          expect(settings?.provider).toBe("codex");
          return f.input.environment;
        },
        dispatchT3Handoff: async (input) => {
          expect(input.workspacePath).toBe(path);
          f.input.workspacePath = path;
          return dispatchT3Handoff({ ...input, dependencies: f.dependencies });
        },
      },
    );
  f.fail("orchestration.launchThread", "after");
  await expect(run()).rejects.toThrow();
  await writeFile(join(path, "owned"), "keep");
  await expect(run()).rejects.toMatchObject({ code: "T3_WORKSPACE_EXISTS" });
  const count = f.commands.length;
  expect(await run(true)).toBe(0);
  await expect(run(true)).rejects.toMatchObject({ code: "T3_DUPLICATE_HANDOFF_BLOCKED" });
  expect(await readFile(join(path, "owned"), "utf8")).toBe("keep");
  expect(f.commands).toHaveLength(count);
  expect((await inspectHandoffs(path, undefined, f.dependencies)).receipts[0]?.phase).toBe(
    "accepted",
  );
  expect(f.projects[0]?.workspaceRoot).toBe(path);
  await expect(stat(join(root, ".arashi"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(path, ".arashi"))).rejects.toMatchObject({ code: "ENOENT" });
});
test("opener failure preserves acceptance and escapes hosted segments", async () => {
  const f = await switchFixture(roots);
  const result = await dispatchT3Handoff(f.input);
  result.native!.environmentId = "a.b:c";
  const target = await navigation(result, true, async () => {
    throw Error("offline");
  });
  expect(target.url).toContain("/a%2Eb%3Ac/");
  expect(target.reveal).toBe("failed");
  expect(result.dispatch.status).toBe("succeeded");
});

test("legacy create state never permits retry or leaks bridge output", async () => {
  const f = await switchFixture(roots);
  delete f.input.switch;
  await dispatchT3Handoff(f.input);
  const saved = await f.receipt();
  saved.version = 1;
  saved.bridgeVersion = "0.1.0";
  saved.retry.guidance = "BRIDGE-CANARY";
  delete saved.native;
  delete saved.adapter;
  delete saved.selection;
  await f.write(saved);
  const report = await inspectHandoffs(f.input.workspacePath, undefined, f.dependencies);
  expect(report.receipts[0]).toMatchObject({ phase: "legacy", action: "manual-reconciliation" });
  expect(JSON.stringify(report)).not.toContain("CANARY");
});
test("preparing permits only the original intent, changed checkout blocks retry", async () => {
  const f = await switchFixture(roots);
  f.fail("project.create");
  await expect(dispatchT3Handoff(f.input)).rejects.toThrow();
  const path = f.input.workspacePath;
  expect((await inspectHandoffs(path, undefined, f.dependencies)).receipts[0]).toMatchObject({
    phase: "preparing",
    action: "retry-same-intent-only",
  });
  const { git } = await import("../helpers/switch-t3-intent.ts");
  await git(path, "switch", "-c", "different");
  expect((await inspectHandoffs(path, undefined, f.dependencies)).receipts[0]?.action).toBe(
    "manual-reconciliation",
  );
});

test("a replacement standalone checkout cannot inherit a preparing receipt", async () => {
  const { git, identity } = await import("../helpers/switch-t3-intent.ts");
  const f = await switchFixture(roots);
  delete f.input.switch;
  const root = f.input.workspacePath;
  const path = join(f.root, "replacement");
  await git(root, "worktree", "add", "-b", "topic", path);
  f.input.workspacePath = path;
  f.input.branch = "topic";
  f.fail("project.create", "after");
  await expect(dispatchT3Handoff({ ...f.input, selected: await identity(path) })).rejects.toThrow();
  const file = await f.path();
  const before = await readFile(file);
  const count = f.commands.length;
  await git(root, "worktree", "move", path, path + "-old");
  await git(root, "worktree", "add", "--force", path, "topic");
  const selected = await identity(path);
  for (const requireReceipt of [false, true]) {
    await expect(dispatchT3Handoff({ ...f.input, selected, requireReceipt })).rejects.toMatchObject(
      { code: "T3_WORKSPACE_CHANGED" },
    );
  }
  expect((await inspectHandoffs(path, undefined, f.dependencies)).receipts[0]?.action).toBe(
    "manual-reconciliation",
  );
  expect(await readFile(file)).toEqual(before);
  expect(f.commands).toHaveLength(count);
});

test("configured create without saved identity remains unverified", async () => {
  const f = await switchFixture(roots);
  delete f.input.switch;
  f.fail("project.create");
  await expect(dispatchT3Handoff(f.input)).rejects.toThrow();
  expect(
    (await inspectHandoffs(f.input.workspacePath, undefined, f.dependencies)).receipts[0],
  ).toMatchObject({
    checkoutMatches: null,
    action: "manual-reconciliation",
  });
});
test("inspection reports replaced switch checkout while admission still rejects it", async () => {
  const f = await switchFixture(roots);
  f.fail("project.create");
  await expect(dispatchT3Handoff(f.input)).rejects.toThrow();
  const saved = await f.receipt();
  saved.selectedGitIdentity.inode = "1234567890123";
  await f.write(saved);
  const path = f.input.workspacePath;
  const report = await inspectHandoffs(path, undefined, f.dependencies);
  expect(report.receipts[0]).toMatchObject({
    checkoutMatches: false,
    branchMatches: true,
    action: "manual-reconciliation",
    threadId: saved.native.threadId,
  });
  await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({ code: "T3_RECEIPT_INVALID" });
  saved.selectedGitIdentity = {};
  await f.write(saved);
  await expect(inspectHandoffs(path, undefined, f.dependencies)).rejects.toMatchObject({
    code: "T3_RECEIPT_INVALID",
  });
});

test("fresh standalone handoff rejects a same-branch replacement after unlock", async () => {
  const { execFileSync } = await import("node:child_process");
  const standalone = await import("../../src/lib/standalone.ts");
  const { resolveWorkspaceContext } = await import("../../src/lib/workspace-context.ts");
  const { executeCreate } = await import("../../src/commands/create.ts");
  const f = await switchFixture(roots);
  const root = f.input.workspacePath;
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(root, ".worktrees"));
  await writeFile(join(root, ".gitignore"), ".worktrees/\n");
  const context = await resolveWorkspaceContext(root);
  if (context.mode !== "standalone") throw Error("standalone expected");
  const create = standalone.createStandaloneWorktree;
  const dispatch = vi.fn();
  const spy = vi
    .spyOn(standalone, "createStandaloneWorktree")
    .mockImplementationOnce(async (...args) => {
      const result = await create(...args);
      const path = result.worktreePath;
      execFileSync("git", ["worktree", "move", path, path + "-original"], { cwd: root });
      execFileSync("git", ["worktree", "add", "--force", path, "example"], { cwd: root });
      return result;
    });
  try {
    await expect(
      executeCreate(
        "example",
        { t3: "test", noHooks: true },
        {
          resolveWorkspaceContext: async () => context,
          preflightT3Native: async () => f.input.environment,
          dispatchT3Handoff: dispatch,
        },
      ),
    ).rejects.toMatchObject({ code: "T3_WORKSPACE_CHANGED" });
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
