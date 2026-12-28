import { nativeConfig, nativeEnvironment } from "../helpers/t3-native.ts";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  dispatchT3Handoff,
  t3ReceiptPath,
  resolveT3HandoffRequest,
  T3HandoffError,
  type T3HandoffDependencies,
} from "../../src/lib/t3-handoff.ts";

const temporaryRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "arashi-t3-handoff-"));
  temporaryRoots.push(root);
  const workspacePath = join(root, "workspace with spaces");
  const common = join(root, "common");
  await Promise.all([mkdir(workspacePath), mkdir(common)]);
  return { common, root, workspacePath: await realpath(workspacePath) };
};

describe("T3 handoff input", () => {
  test("accepts inline and multiline file prompts with a full-access default", async () => {
    const { root } = await fixture();
    const promptFile = join(root, "task.md");
    await writeFile(promptFile, "First line\nSecond line\n");

    await expect(resolveT3HandoffRequest({ t3: "Ship it" })).resolves.toMatchObject({
      permission: "full-access",
      prompt: "Ship it",
      source: "inline",
    });
    await expect(resolveT3HandoffRequest({ promptFile, t3: true })).resolves.toMatchObject({
      permission: "full-access",
      prompt: "First line\nSecond line\n",
      source: "file",
    });
  });

  test("rejects missing, conflicting, empty, unreadable, and detached prompt sources", async () => {
    const { root } = await fixture();
    const empty = join(root, "empty.md");
    const invalidUtf8 = join(root, "invalid.md");
    await writeFile(empty, " \n\t");
    await writeFile(invalidUtf8, Buffer.from([0xff]));

    await expect(resolveT3HandoffRequest({ t3: true })).rejects.toMatchObject({
      code: "T3_PROMPT_SOURCE_REQUIRED",
    });
    await expect(
      resolveT3HandoffRequest({ promptFile: empty, t3: "inline" }),
    ).rejects.toMatchObject({
      code: "T3_PROMPT_SOURCE_CONFLICT",
    });
    await expect(resolveT3HandoffRequest({ promptFile: empty, t3: true })).rejects.toMatchObject({
      code: "T3_PROMPT_EMPTY",
    });
    await expect(
      resolveT3HandoffRequest({ promptFile: join(root, "missing"), t3: true }),
    ).rejects.toMatchObject({
      code: "T3_PROMPT_FILE_UNREADABLE",
    });
    await expect(resolveT3HandoffRequest({ promptFile: empty })).rejects.toMatchObject({
      code: "T3_PROMPT_FILE_REQUIRES_T3",
    });
    await expect(
      resolveT3HandoffRequest({ promptFile: invalidUtf8, t3: true }),
    ).rejects.toMatchObject({ code: "T3_PROMPT_INVALID_UTF8" });
    await expect(
      resolveT3HandoffRequest({
        permission: "root" as "full-access",
        t3: "task",
      }),
    ).rejects.toMatchObject({ code: "T3_PERMISSION_INVALID" });
  });
});

async function handoffFixture(serverVersion = "0.1.15") {
  const { common, workspacePath } = await fixture();
  const projects: Record<string, unknown>[] = [];
  const threads: Record<string, unknown>[] = [];
  const commands: Record<string, unknown>[] = [];
  const messages: Record<string, unknown>[] = [];
  let failAt = "";
  let failAfterAcceptance = false;
  let failAfterCreation = false;
  async function applyCommand(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    commands.push(command);
    const receipt = JSON.parse(
      await readFile(await t3ReceiptPath(workspacePath, dependencies), "utf8"),
    );
    expect(receipt.native).toBeDefined();
    if (command.type === "orchestration.launchThread")
      expect(receipt.native.phase).toBe("submitting");
    if (command.type === failAt) {
      failAt = "";
      throw new Error("SECRET response");
    }
    if (command.type === "project.create")
      projects.push({
        id: command.projectId,
        workspaceRoot: command.workspaceRoot,
        deletedAt: null,
        defaultModelSelection: null,
      });
    if (command.type === "orchestration.launchThread")
      threads.push({
        id: command.threadId,
        projectId: command.projectId,
        worktreePath: null,
        deletedAt: null,
      });
    if (command.type === "orchestration.launchThread" && failAfterCreation) {
      failAfterCreation = false;
      throw new Error("accepted thread followed by timeout SECRET");
    }
    if (command.type === "orchestration.launchThread") {
      messages.push({
        id: (command.initialMessage as Record<string, unknown>).messageId,
        threadId: command.threadId,
        role: "user",
      });
      if (failAfterAcceptance) {
        failAfterAcceptance = false;
        throw new Error("Timeout after accepted task SECRET");
      }
    }
    return command.type === "project.create"
      ? projects.at(-1)!
      : {
          threadId: command.threadId,
          resumed: false,
          sequence: 1,
          projection: { thread: threads.at(-1), messages: messages },
        };
  }
  const dependencies: T3HandoffDependencies = {
    getConfig: async () => nativeConfig(serverVersion),
    resolveGitCommonDirectory: async () => common,
    runProcess: async (command) => ({
      exitCode: 0,
      stderr: "SECRET",
      stdout: command.includes("--version")
        ? `t3 v${serverVersion}`
        : command.includes("issue")
          ? JSON.stringify({ sessionId: "session-1", token: "SECRET" })
          : "revoked",
    }),
    fetch: (async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("environment"))
        return Response.json({
          environmentId: "environment-1",
          serverVersion,
          orchestrationProtocolVersion: 2,
        });
      if (path === "/api/auth/session")
        return Response.json({
          authenticated: true,
          sessionMethod: "bearer-access-token",
          scopes: ["orchestration:read", "orchestration:operate"],
        });
      if (path === "/api/projects") return Response.json({ projects: projects });
      if (path.includes("/threads/")) {
        if (new Headers(init?.headers).get("x-t3-orchestration-protocol") !== "2")
          throw Error("protocol");
        return Response.json({
          snapshotSequence: 1,
          projection: {
            thread: threads.find((t) => path.endsWith("/" + t.id)),
            messages: messages,
          },
        });
      }
      if (path !== "/api/projects/mutate") throw Error("unexpected route");
      return Response.json(await applyCommand(JSON.parse(String(init?.body))));
    }) as typeof fetch,
    launchThread: (payload) => applyCommand({ ...payload, type: "orchestration.launchThread" }),
    ...(process.platform === "win32"
      ? {
          assertWindowsOwnerOnly: async () => true,
          setWindowsOwnerOnly: async () => {},
        }
      : {}),
  };
  const input = {
    branch: "feature/test",
    environment: { ...nativeEnvironment(), serverVersion },
    dryRun: false,
    request: (await resolveT3HandoffRequest({ t3: "TOP SECRET PROMPT" }))!,
    workspacePath,
    dependencies,
  };
  return {
    input,
    commands,
    projects,
    threads,
    messages,
    fail: (type: string) => {
      failAt = type;
    },
    timeoutAfterCreation: () => {
      failAfterCreation = true;
    },
    timeoutAfterAcceptance: () => {
      failAfterAcceptance = true;
    },
  };
}

describe("native T3 receipt protection", () => {
  test("dispatches on a newer stable release with the supported protocol", async () => {
    const fixture = await handoffFixture("0.1.16");
    await expect(dispatchT3Handoff(fixture.input)).resolves.toMatchObject({
      status: "succeeded",
      environment: { serverVersion: "0.1.16" },
    });
    expect(fixture.commands.map((command) => command.type)).toEqual([
      "project.create",
      "orchestration.launchThread",
    ]);
  });
  test("server upgrades after preflight fail before session issuance or remote mutation", async () => {
    const fixture = await handoffFixture("0.1.16");
    fixture.input.environment.serverVersion = "0.1.15";
    const authentication: string[][] = [];
    const run = fixture.input.dependencies.runProcess!;
    fixture.input.dependencies.runProcess = async (command, options) => {
      authentication.push([...command]);
      return run(command, options);
    };
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_ENVIRONMENT_CHANGED",
    });
    expect(authentication).toEqual([]);
    expect(fixture.commands).toEqual([]);
  });
  test("CLI upgrades after preflight fail before session issuance or remote mutation", async () => {
    const fixture = await handoffFixture();
    const authentication: string[][] = [];
    fixture.input.dependencies.runProcess = async (command) => {
      authentication.push([...command]);
      return { exitCode: 0, stderr: "", stdout: "t3 v0.1.16" };
    };
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_VERSION_MISMATCH",
    });
    expect(authentication).toEqual([["t3", "--version"]]);
    expect(fixture.commands).toEqual([]);
  });

  test("reuses a project whose directory alias identifies the exact checkout", async () => {
    const fixture = await handoffFixture();
    const alias = `${fixture.input.workspacePath}-alias`;
    await symlink(fixture.input.workspacePath, alias, "junction");
    fixture.projects.push({ id: "existing-project", workspaceRoot: alias, deletedAt: null });
    const result = await dispatchT3Handoff(fixture.input);
    expect(result.project).toMatchObject({ id: "existing-project", created: false });
    expect(fixture.commands.map((command) => command.type)).toEqual(["orchestration.launchThread"]);
  });

  test("alias-equivalent projects remain ambiguous instead of creating another project", async () => {
    const fixture = await handoffFixture();
    const alias = `${fixture.input.workspacePath}-alias`;
    await symlink(fixture.input.workspacePath, alias, "junction");
    fixture.projects.push(
      { id: "project-1", workspaceRoot: fixture.input.workspacePath, deletedAt: null },
      { id: "project-2", workspaceRoot: alias, deletedAt: null },
    );
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_PROJECT_AMBIGUOUS",
    });
    expect(fixture.commands).toHaveLength(0);
  });

  test.skipIf(process.platform !== "win32")(
    "Windows casing and separators reuse the same project",
    async () => {
      const fixture = await handoffFixture();
      const alternate = fixture.input.workspacePath.toUpperCase().replaceAll("\\", "/");
      fixture.projects.push({ id: "existing-project", workspaceRoot: alternate, deletedAt: null });
      await expect(dispatchT3Handoff(fixture.input)).resolves.toMatchObject({
        project: { id: "existing-project", created: false },
      });
      expect(fixture.commands.map((command) => command.type)).toEqual([
        "orchestration.launchThread",
      ]);
    },
  );

  test("uses exact project selection before server defaults for effort-only overrides", async () => {
    const fixture = await handoffFixture();
    const config = nativeConfig();
    config.providers.push({ ...config.providers[0]!, instanceId: "project-provider" });
    fixture.input.dependencies.getConfig = async () => config;
    fixture.input.environment.settings = { effort: "high" };
    fixture.projects.push({
      id: "existing-project",
      workspaceRoot: fixture.input.workspacePath,
      deletedAt: null,
      defaultModelSelection: {
        instanceId: "project-provider",
        model: "catalog-default",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
    });
    const result = await dispatchT3Handoff(fixture.input);
    expect(result.selection).toEqual({
      instanceId: "project-provider",
      model: "catalog-default",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    expect(fixture.commands.map((command) => command.type)).toEqual(["orchestration.launchThread"]);
  });

  test.each(["approval-required", "auto-accept-edits", "full-access"] as const)(
    "dispatches %s to the exact checkout and protects the receipt",
    async (permission) => {
      const fixture = await handoffFixture();
      fixture.input.request.permission = permission;
      const result = await dispatchT3Handoff(fixture.input);
      expect(result.status).toBe("succeeded");
      expect(result.selection).toEqual({
        instanceId: "codex",
        model: "catalog-default",
        options: [{ id: "reasoningEffort", value: "medium" }],
      });
      expect(fixture.commands.map((command) => command.type)).toEqual([
        "project.create",
        "orchestration.launchThread",
      ]);
      expect(fixture.commands[0]!.workspaceRoot).toBe(fixture.input.workspacePath);
      expect(fixture.commands[1]).toMatchObject({
        workspaceStrategy: { type: "root" },
        runtimeMode: permission,
      });
      expect(fixture.commands[1]).toMatchObject({
        runtimeMode: permission,
        initialMessage: { text: "TOP SECRET PROMPT" },
      });
      const persisted = await readFile(result.receiptPath!, "utf8");
      expect(persisted).not.toContain("SECRET");
      expect(JSON.stringify(result)).not.toContain("SECRET");
      if (process.platform !== "win32") {
        expect((await stat(result.receiptPath!)).mode & 0o777).toBe(0o600);
        expect((await stat(join(result.receiptPath!, ".."))).mode & 0o777).toBe(0o700);
      }
      await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
        code: "T3_DUPLICATE_HANDOFF_BLOCKED",
      });
      expect(fixture.commands).toHaveLength(2);
    },
  );

  test("unacknowledged project creation cannot be repeated without exact evidence", async () => {
    const fixture = await handoffFixture();
    fixture.fail("project.create");
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      result: { retry: { safe: false, guidance: expect.stringContaining("may start the task") } },
    });
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_PREPARATION_UNCERTAIN",
    });
    expect(fixture.commands).toHaveLength(1);
  });
  test("thread without matching message stays indeterminate", async () => {
    const fixture = await handoffFixture();
    fixture.timeoutAfterCreation();
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      result: { status: "indeterminate" },
    });
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_DISPATCH_UNCERTAIN",
    });
    expect(fixture.commands).toHaveLength(2);
  });
  test("concurrent invocation never starts a second dispatch", async () => {
    const fixture = await handoffFixture();
    const results = await Promise.allSettled([
      dispatchT3Handoff(fixture.input),
      dispatchT3Handoff(fixture.input),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((result) => result.status === "rejected");
    expect((failure as PromiseRejectedResult).reason.code).toMatch(
      /T3_HANDOFF_LOCKED|T3_DUPLICATE_HANDOFF_BLOCKED/u,
    );
    expect(
      fixture.commands.filter((command) => command.type === "orchestration.launchThread"),
    ).toHaveLength(1);
  });

  test("accepted task followed by timeout is confirmed on restart without a second submission", async () => {
    const fixture = await handoffFixture();
    fixture.timeoutAfterAcceptance();
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      result: { status: "indeterminate", retry: { safe: false } },
    });
    await expect(dispatchT3Handoff(fixture.input)).resolves.toMatchObject({ status: "succeeded" });
    expect(
      fixture.commands.filter((command) => command.type === "orchestration.launchThread"),
    ).toHaveLength(1);
  });

  test("uncertain unaccepted task never resubmits, even if the thread is deleted", async () => {
    const fixture = await handoffFixture();
    fixture.fail("orchestration.launchThread");
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      result: { status: "indeterminate" },
    });
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_DISPATCH_UNCERTAIN",
    });
    fixture.threads.splice(0);
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_DISPATCH_UNCERTAIN",
    });
    expect(
      fixture.commands.filter((command) => command.type === "orchestration.launchThread"),
    ).toHaveLength(1);
  });

  test.each(["succeeded", "dispatching", "indeterminate", "failed"])(
    "bridge-era %s receipts block native redispatch",
    async (status) => {
      const fixture = await handoffFixture();
      const success = await dispatchT3Handoff(fixture.input);
      const receipt = JSON.parse(await readFile(success.receiptPath!, "utf8"));
      receipt.token = "SECRET";
      receipt.retry.guidance = "SECRET bridge output";
      receipt.error = { code: "LEGACY", message: "SECRET bridge error" };
      receipt.version = 1;
      receipt.bridgeVersion = "0.1.0";
      receipt.status = status;
      receipt.dispatch.status = status;
      delete receipt.native;
      delete receipt.adapter;
      delete receipt.selection;
      await writeFile(success.receiptPath!, JSON.stringify(receipt));
      await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
        code: "T3_DUPLICATE_HANDOFF_BLOCKED",
      });
      expect(fixture.commands).toHaveLength(2);
    },
  );

  test("blocks changed prompt, permissions, and explicit model selection", async () => {
    const fixture = await handoffFixture();
    fixture.fail("project.create");
    await expect(dispatchT3Handoff(fixture.input)).rejects.toBeInstanceOf(T3HandoffError);
    fixture.input.environment.settings = { model: "other" };
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_HANDOFF_INTENT_CHANGED",
    });
    fixture.input.environment.settings = {};
    fixture.input.request.permission = "approval-required";
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_HANDOFF_INTENT_CHANGED",
    });
  });

  test("fails closed on corrupt receipts and stale/concurrent locks", async () => {
    const fixture = await handoffFixture();
    const path = await t3ReceiptPath(fixture.input.workspacePath, fixture.input.dependencies);
    await mkdir(join(path, ".."), { mode: 0o700, recursive: true });
    await writeFile(path, "{}");
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_RECEIPT_INVALID",
    });
    await rm(path);
    await writeFile(`${path}.lock`, "");
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_HANDOFF_LOCKED",
    });
    expect(fixture.commands).toHaveLength(0);
  });

  test("auth cleanup failure preserves accepted task and receipt protection", async () => {
    const fixture = await handoffFixture();
    fixture.input.dependencies.runProcess = async (command) => ({
      exitCode: command.includes("revoke") ? -1 : 0,
      stderr: "SECRET",
      stdout: command.includes("--version")
        ? "t3 v0.1.15"
        : JSON.stringify({ sessionId: "session-1", token: "SECRET" }),
    });
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_AUTH_CLEANUP_FAILED",
      details: { sessionCleanupFailed: true },
      result: {
        status: "succeeded",
        retry: { safe: false },
        navigation: {
          url: expect.stringContaining("https://app.t3.codes/threads/"),
          reveal: "skipped",
        },
      },
    });
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_DUPLICATE_HANDOFF_BLOCKED",
    });
    expect(fixture.commands).toHaveLength(2);
  });

  test("fresh catalog rejection stops remote preparation when preflight has become stale", async () => {
    const fixture = await handoffFixture();
    fixture.input.dependencies.getConfig = async () => ({ ...nativeConfig(), providers: [] });
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_PROVIDER_UNAVAILABLE",
      result: { status: "failed" },
    });
    expect(fixture.commands).toHaveLength(0);
  });

  test("a retained lock preserves successful remote outcome", async () => {
    const fixture = await handoffFixture();
    fixture.input.dependencies.removeReceiptLock = async () => {
      throw new Error("cleanup failure");
    };
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_LOCK_CLEANUP_FAILED",
      details: { lockCleanupFailed: true },
      result: { status: "succeeded", retry: { safe: false } },
    });
  });

  test("receipt persistence failure after acceptance cannot lead to duplicate dispatch", async () => {
    const fixture = await handoffFixture();
    let syncs = 0;
    const failAfterAcceptance = async () => {
      syncs++;
      if (fixture.messages.length > 0) throw new Error("disk failure");
    };
    // Windows deliberately skips directory fsync; exercise its receipt ACL step.
    fixture.input.dependencies.syncDirectory = failAfterAcceptance;
    fixture.input.dependencies.setWindowsOwnerOnly = failAfterAcceptance;
    await expect(dispatchT3Handoff(fixture.input)).rejects.toMatchObject({
      code: "T3_RECEIPT_WRITE_FAILED",
      result: { status: "succeeded", retry: { safe: false } },
    });
    expect(syncs).toBeGreaterThan(0);
    delete fixture.input.dependencies.syncDirectory;
    if (process.platform === "win32")
      fixture.input.dependencies.setWindowsOwnerOnly = async () => {};
    else delete fixture.input.dependencies.setWindowsOwnerOnly;
    await expect(dispatchT3Handoff(fixture.input)).resolves.toMatchObject({ status: "succeeded" });
    expect(fixture.commands).toHaveLength(2);
  });

  test("receipt security or sync failure before dispatch prevents every remote mutation", async () => {
    const fixture = await handoffFixture();
    const durabilityError = new Error("no durability");
    const failReceipt = async () => {
      throw durabilityError;
    };
    fixture.input.dependencies.syncDirectory = failReceipt;
    fixture.input.dependencies.setWindowsOwnerOnly = failReceipt;
    await expect(dispatchT3Handoff(fixture.input)).rejects.toThrow();
    expect(fixture.commands).toHaveLength(0);
  });

  test("Windows uses owner-only ACLs for receipt directory, lock, and receipt", async () => {
    const fixture = await handoffFixture();
    const paths: string[] = [];
    fixture.input.dependencies.platform = "win32";
    fixture.input.dependencies.assertWindowsOwnerOnly = async () => true;
    fixture.input.dependencies.setWindowsOwnerOnly = async (path) => {
      paths.push(path);
    };
    await dispatchT3Handoff(fixture.input);
    expect(paths.some((path) => path.endsWith(".lock"))).toBe(true);
    expect(paths.some((path) => path.endsWith(".tmp"))).toBe(true);
    expect(paths.some((path) => path.endsWith(".arashi-t3-handoffs"))).toBe(true);
  });

  test("dry-run does not issue credentials, dispatch, or write receipts", async () => {
    const fixture = await handoffFixture();
    fixture.input.dryRun = true;
    await expect(dispatchT3Handoff(fixture.input)).resolves.toMatchObject({
      status: "planned",
      receiptPath: null,
    });
    expect(fixture.commands).toHaveLength(0);
  });
});

describe("protocol 2 launch boundary", () => {
  test("sends a single ticketed root launch and requires matching projection evidence", async () => {
    const f = await handoffFixture();
    f.projects.push(
      { id: "ancestor", workspaceRoot: join(f.input.workspacePath, ".."), deletedAt: null },
      {
        id: "exact",
        workspaceRoot: f.input.workspacePath,
        deletedAt: null,
        defaultThreadEnvMode: "worktree",
      },
    );
    f.input.request.permission = "approval-required";
    const transport = f.input.dependencies.fetch!;
    f.input.dependencies.fetch = (async (url, init) => {
      if (new URL(String(url)).pathname === "/api/auth/websocket-ticket") {
        expect(init?.body).toBe("{}");
        return Response.json({ ticket: "one-use-ticket" });
      }
      return transport(url, init);
    }) as typeof fetch;
    const accept = f.input.dependencies.launchThread!;
    delete f.input.dependencies.launchThread;
    const frames: Record<string, unknown>[] = [];
    let opened: URL | undefined;
    class Socket extends EventTarget {
      static CLOSED = 3;
      readyState = 1;
      constructor(url: URL) {
        super();
        opened = url;
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      }
      send(raw: string) {
        const frame = JSON.parse(raw);
        frames.push(frame);
        void accept(frame.payload).then((value) =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                _tag: "Exit",
                requestId: frame.id,
                exit: { _tag: "Success", value },
              }),
            }),
          ),
        );
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    try {
      const result = await dispatchT3Handoff(f.input);
      expect(opened?.search).toBe("?orchestrationProtocol=2&wsTicket=one-use-ticket");
      expect(frames).toEqual([
        {
          _tag: "Request",
          id: "1",
          tag: "orchestration.launchThread",
          headers: [],
          payload: {
            commandId: "arashi-turn-" + result.native!.messageId,
            threadId: result.native!.threadId,
            projectId: "exact",
            title: f.input.branch,
            modelSelection: result.selection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: result.native!.messageId,
              text: f.input.request.prompt,
              attachments: [],
            },
          },
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  test.each(["thread", "project", "worktree", "deleted", "role", "message", "owner"])(
    "uncertain response cannot be confirmed by mismatched %s",
    async (kind) => {
      const f = await handoffFixture();
      f.timeoutAfterAcceptance();
      await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
        result: { status: "indeterminate" },
      });
      const thread = f.threads[0]!,
        message = f.messages[0]!;
      if (kind === "thread") thread.id = "other";
      if (kind === "project") thread.projectId = "other";
      if (kind === "worktree") thread.worktreePath = f.input.workspacePath;
      if (kind === "deleted") thread.deletedAt = "2026-12-01T00:00:00Z";
      if (kind === "role") message.role = "assistant";
      if (kind === "message") message.id = "other";
      if (kind === "owner") message.threadId = "other";
      await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
        code: "T3_DISPATCH_UNCERTAIN",
      });
      expect(f.commands).toHaveLength(2);
    },
  );
  test.each(["protocol", "server", "identity", "permission", "scopes"])(
    "rechecks authenticated %s before mutation",
    async (kind) => {
      const f = await handoffFixture();
      const config = nativeConfig();
      if (kind === "protocol") config.environment.orchestrationProtocolVersion = 1;
      if (kind === "server") config.environment.serverVersion = "0.1.16";
      if (kind === "identity") config.environment.environmentId = "other";
      if (kind === "permission")
        Object.assign(config.providers[0]!, { supportedRuntimeModes: ["approval-required"] });
      if (kind === "scopes") {
        const original = f.input.dependencies.fetch!;
        f.input.dependencies.fetch = (async (url, init) =>
          String(url).endsWith("/session")
            ? Response.json({
                authenticated: true,
                sessionMethod: "bearer-access-token",
                scopes: ["orchestration:read"],
              })
            : original(url, init)) as typeof fetch;
      }
      f.input.dependencies.getConfig = async () => config;
      await expect(dispatchT3Handoff(f.input)).rejects.toThrow();
      expect(f.commands).toEqual([]);
    },
  );
  test.each(["new", "existing", "alias"])("blocks the managed scratch root (%s)", async (kind) => {
    const f = await handoffFixture();
    const root = f.input.workspacePath;
    if (kind !== "new") f.projects.push({ id: "exact", workspaceRoot: root, deletedAt: null });
    const scratchWorkspaceRoot = kind === "alias" ? root + "-alias" : root;
    if (kind === "alias") await symlink(root, scratchWorkspaceRoot, "junction");
    f.input.dependencies.getConfig = async () => ({ ...nativeConfig(), scratchWorkspaceRoot });
    await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
      code: "T3_WORKSPACE_UNVERIFIED",
    });
    expect(f.commands).toEqual([]);
  });
  test.each(
    [[], ["orchestration:read"], ["orchestration:read", "orchestration:operate", false], null].map(
      (permissions) => ({ permissions }),
    ),
  )("honors authoritative permissions $permissions", async ({ permissions }) => {
    const f = await handoffFixture();
    const original = f.input.dependencies.fetch!;
    f.input.dependencies.fetch = (async (url, init) =>
      String(url).endsWith("/session")
        ? Response.json({
            authenticated: true,
            sessionMethod: "bearer-access-token",
            scopes: ["orchestration:read", "orchestration:operate"],
            permissions,
          })
        : original(url, init)) as typeof fetch;
    await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({ code: "T3_AUTH_FAILED" });
    expect(f.commands).toEqual([]);
  });
  test.each(["ceiling", "role", "synthetic", "unsafe model", "unsafe option"])(
    "rejects %s before project mutation",
    async (kind) => {
      const f = await handoffFixture();
      const config = nativeConfig();
      const model = config.providers[0]!.models[0]!;
      const descriptor = model.capabilities.optionDescriptors[0]!;
      if (kind === "ceiling")
        Object.assign(config, { managedPolicy: { limits: { maxRuntimeMode: "auto" } } });
      else f.input.request.permission = "approval-required";
      if (kind === "role") Object.assign(descriptor, { role: "mode" });
      if (kind === "synthetic") descriptor.id = "_t3/session-mode";
      if (kind === "unsafe model") model.slug = "not a slug";
      if (kind === "unsafe option") descriptor.id = "bad id";
      f.input.dependencies.getConfig = async () => config;
      await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
        code: "T3_OPTIONS_UNSUPPORTED",
      });
      expect(f.commands).toEqual([]);
    },
  );
  test("full-access mode selection survives receipt reload", async () => {
    const f = await handoffFixture();
    const config = nativeConfig();
    config.providers[0]!.models[0]!.capabilities.optionDescriptors[0]!.id = "_t3/session-mode";
    f.input.dependencies.getConfig = async () => config;
    await dispatchT3Handoff(f.input);
    await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
      code: "T3_DUPLICATE_HANDOFF_BLOCKED",
    });
    expect(f.commands).toHaveLength(2);
  });
  test("a protocol 1 native receipt cannot be upgraded into a new launch", async () => {
    const f = await handoffFixture();
    const result = await dispatchT3Handoff(f.input);
    const saved = JSON.parse(await readFile(result.receiptPath!, "utf8"));
    saved.adapterVersion = "1";
    saved.retry.safe = true;
    delete saved.preparation;
    saved.native.phase = "preparing";
    saved.status = saved.dispatch.status = "failed";
    await writeFile(result.receiptPath!, JSON.stringify(saved));
    await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
      result: { retry: { safe: false } },
      code: "T3_DUPLICATE_HANDOFF_BLOCKED",
    });
    expect(f.commands).toHaveLength(2);
  });
});

test("launch ticket failure leaves the confirmed project retryable without duplicate writes", async () => {
  const f = await handoffFixture();
  const launch = f.input.dependencies.launchThread!;
  delete f.input.dependencies.launchThread;
  const original = f.input.dependencies.fetch!;
  f.input.dependencies.fetch = (async (url, init) =>
    String(url).endsWith("/websocket-ticket")
      ? new Response(null, { status: 503 })
      : original(url, init)) as typeof fetch;
  await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
    code: "T3_HTTP_FAILED",
    result: { status: "failed", retry: { safe: true }, native: { phase: "preparing" } },
  });
  expect(f.commands).toHaveLength(1);
  f.input.dependencies.launchThread = launch;
  await expect(dispatchT3Handoff(f.input)).resolves.toMatchObject({ status: "succeeded" });
  expect(f.commands.map((c) => c.type)).toEqual(["project.create", "orchestration.launchThread"]);
});

test("create retries after restoring a checkout rejected before project mutation", async () => {
  const f = await handoffFixture();
  const path = f.input.workspacePath;
  const moved = path + "-moved";
  const original = f.input.dependencies.getConfig!;
  f.input.dependencies.getConfig = async (...args) => {
    await rename(path, moved);
    return original(...args);
  };
  await expect(dispatchT3Handoff(f.input)).rejects.toMatchObject({
    result: { status: "failed", retry: { safe: true } },
  });
  expect(f.commands).toEqual([]);
  await rename(moved, path);
  f.input.dependencies.getConfig = original;
  await expect(dispatchT3Handoff(f.input)).resolves.toMatchObject({ status: "succeeded" });
  expect(f.commands.map((c) => c.type)).toEqual(["project.create", "orchestration.launchThread"]);
});
