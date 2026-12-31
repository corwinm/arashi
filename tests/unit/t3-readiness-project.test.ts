import { access, appendFile, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  collectT3ReadinessPreview,
  collectT3AuthenticatedReadFoundation,
  resolveT3ReadinessEffectiveSelection,
} from "../../src/lib/t3-readiness.ts";
import { resolveT3ReadinessContext } from "../../src/lib/t3-readiness-context.ts";
import { nativeChildEnvironment } from "../../src/lib/t3-native.ts";
import { createReadinessFixture } from "../helpers/t3-readiness-fixture.ts";
import { nativeConfig } from "../helpers/t3-native.ts";

const date = "2026-01-01T00:00:00.000Z";
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "CANARY-cookie",
};
const project = (root: string, extra: object = {}) => ({
  id: "CANARY-project",
  title: "CANARY-title",
  workspaceRoot: root,
  repositoryIdentity: null,
  defaultModelSelection: {
    instanceId: "CANARY-instance",
    model: "CANARY-model",
    options: [{ id: "effort", value: "high" }],
  },
  scripts: [],
  createdAt: date,
  updatedAt: date,
  deletedAt: null,
  ...extra,
});

async function exercise(
  kind: string,
  change: object = {},
  expected = "verified",
  failure?: string,
) {
  const f = await createReadinessFixture();
  const saved = process.env;
  const evidence = saved.D1_PROJECT_EVIDENCE;
  process.env = { ...f.env, T3CODE_HOME: f.baseDir, ARASHI_DIRECTIVE_FILE: "CANARY-directive" };
  try {
    let checkout = f.repo;
    if (kind === "linked") {
      checkout = join(f.root, "registered linked");
      await promisify(execFile)("git", ["worktree", "add", "-b", "linked", checkout], {
        cwd: f.repo,
        env: f.env,
      });
    }
    const alias = join(f.root, "alias");
    await symlink(checkout, alias);
    const context = await resolveT3ReadinessContext({
      cwd: f.root,
      path: kind === "linked" ? alias : checkout,
      explicitSettings: { cli: f.cli, baseDir: f.baseDir },
    });
    if (kind === "global") context.checkout = null;
    const cwd = context.checkout ?? f.root;
    const childEnv = nativeChildEnvironment({ T3CODE_HOME: f.baseDir });
    for (const argv of [
      f.versionArgv,
      f.issueArgv.map((a) => (a === "Arashi handoff" ? "Arashi readiness" : a)),
      [f.cli, "auth", "session", "revoke", "fixture-session-1", "--base-dir", f.baseDir],
      [f.cli, "auth", "session", "list", "--base-dir", f.baseDir, "--json"],
    ])
      f.allowProcess(argv, cwd, childEnv);
    f.allowHttp("GET", "/.well-known/t3/environment");
    f.allowHttp("GET", "/api/auth/session");
    f.allowHttp("POST", "/api/auth/websocket-ticket");
    if (context.checkout) f.allowHttp("GET", "/api/projects");
    f.allowWs("server.getConfig");
    f.allowWs("Pong");
    const descriptor = {
      environmentId: "environment-1",
      serverVersion: "0.1.15",
      orchestrationProtocolVersion: 2,
      platform: { os: process.platform, arch: process.arch },
      capabilities: { repositoryIdentity: true, connectionProbe: true },
    };
    let projects: object[] = [project(checkout, change)];
    if (kind === "alias" || kind === "linked") projects = [project(alias, change)];
    if (kind === "separator") projects = [project(checkout + "/./", change)];
    if (kind === "casing") {
      const alternate = checkout.replace("checkout", "CHECKOUT");
      projects = [project(alternate, change)];
      expected = await realpath(alternate).then(
        () => "verified",
        () => "deferred",
      );
    }
    if (kind === "absent") projects = [];
    if (kind === "wrong-root") projects = [project(f.root)];
    if (kind === "unrelated-missing")
      projects.unshift(project(join(f.root, "absent"), { id: "other" }));
    if (kind === "ambiguous") projects.push(project(alias, { id: "other" }));
    if (kind === "duplicate-id") projects.push(project(f.root));
    const activeDefaults = {
      instanceId: "codex",
      model: "catalog-default",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    if (kind === "deleted-replacement")
      projects.push(
        project(alias, { id: "active", deletedAt: null, defaultModelSelection: activeDefaults }),
      );
    if (kind === "active-defaults")
      projects = [project(checkout, { ...change, defaultModelSelection: activeDefaults })];
    if (kind === "identity-alias")
      projects = [
        project(checkout, {
          repositoryIdentity: {
            canonicalKey: "CANARY-key",
            locator: { source: "git-remote", remoteName: "origin", remoteUrl: "CANARY-remote" },
            rootPath: alias,
          },
        }),
      ];
    if (kind === "cleanup-unknown") {
      const cli = await readFile(f.cli, "utf8");
      await writeFile(
        f.cli,
        cli.replace(
          "console.log(JSON.stringify(load('sessions.json').map(s=>({sessionId:s.sessionId}))))",
          "console.log('{}')",
        ),
      );
    }
    if (kind === "cleanup-failed") {
      const cli = await readFile(f.cli, "utf8");
      await writeFile(
        f.cli,
        cli.replace("console.log('{}');", "console.log('{}');process.exit(1);"),
      );
    }
    await f.configureReadFoundation({
      descriptor,
      session: {
        authenticated: true,
        auth,
        sessionMethod: "bearer-access-token",
        scopes: ["orchestration:read"],
      },
      catalog: {
        ...nativeConfig(),
        providers: nativeConfig().providers.map((provider) => ({
          ...provider,
          checkedAt: date,
          version: null,
        })),
        environment: descriptor,
        auth,
      },
      projects: {
        projects,
        ...(kind === "missing-updated-at"
          ? {}
          : { updatedAt: kind === "invalid-updated-at" ? "not-a-timestamp" : date }),
      },
    });
    await f.installMarkers();
    const before = await f.snapshot(checkout);
    const p = await collectT3ReadinessPreview({ cwd: f.root, context });
    expect(p.readiness).toBe("preview_passed");
    // Do not let a mutable caller redirect project matching after preview.
    context.checkout = f.root;
    const r = await collectT3AuthenticatedReadFoundation(p, { authenticated: true });
    await f.waitForSocketsClosed();
    expect(await f.snapshot(checkout)).toEqual(before);
    expect(await f.activeSessions()).toEqual([]);
    expect(r.cleanup).toEqual({
      status:
        kind === "cleanup-failed" ? "failed" : kind === "cleanup-unknown" ? "unknown" : "verified",
      revoke: kind === "cleanup-failed" ? "failed" : "succeeded",
    });
    const effects = await f.effects();
    expect(effects.filter((e) => e.kind === "denied")).toEqual([]);
    expect(
      effects
        .filter((e) => e.kind === "process")
        .map((e) => (e.argv![1] === "--version" ? "version" : e.argv![3])),
    ).toEqual(["version", "version", "issue", "revoke", "list"]);
    expect(effects.filter((e) => e.kind === "http").map((e) => e.path)).toEqual([
      "/.well-known/t3/environment",
      "/.well-known/t3/environment",
      "/api/auth/session",
      "/api/auth/websocket-ticket",
      ...(kind === "global" ? [] : ["/api/projects"]),
    ]);
    expect(effects.filter((e) => e.kind === "ws").map((e) => e.tag)).toEqual([
      "server.getConfig",
      "Pong",
    ]);
    for (const marker of Object.values(f.markers)) await expect(access(marker)).rejects.toThrow();
    expect(JSON.stringify(r)).not.toMatch(/CANARY|environment-1|fixture-session|127\.0\.0\.1/);
    if (evidence)
      await appendFile(
        join(evidence, "effects.jsonl"),
        JSON.stringify({
          case: expect.getState().currentTestName,
          immutable: true,
          remainingSessions: 0,
          runtime: process.execPath,
          operations: effects.map((e) => ({
            kind: e.kind,
            operation: e.argv ? (e.argv[1] === "--version" ? "version" : e.argv[3]) : undefined,
            cwdBound: e.cwd ? e.cwd === cwd : undefined,
            directiveAbsent: e.envKeys ? !e.envKeys.includes("ARASHI_DIRECTIVE_FILE") : undefined,
            path: e.kind === "http" ? e.path : undefined,
            tag: e.tag,
            action: e.action,
          })),
        }) + "\n",
      );
    if (failure) {
      expect(r.use.status).toBe("failed");
      expect(r.failure?.code).toBe(failure);
    } else {
      expect(r.use).toMatchObject({
        status: "succeeded",
        value: { project: expected, effectiveSelection: "deferred" },
      });
      if (kind === "deleted-only" || kind === "deleted-replacement" || kind === "active-defaults") {
        if (r.use.status !== "succeeded") throw new Error("expected successful project read");
        const selected = resolveT3ReadinessEffectiveSelection(r.use.value);
        expect(selected.project).toBe(expected);
        expect(selected.provisional).toBe(kind === "deleted-only");
        if (kind === "deleted-only") {
          expect(selected.selection).toMatchObject({
            instanceId: "codex",
            model: "catalog-default",
          });
          expect(Object.values(selected.sources)).not.toContain("project");
        } else {
          expect(selected.selection).toEqual(activeDefaults);
          expect(selected.sources).toMatchObject({
            provider: "project",
            model: "project",
            effort: "project",
          });
        }
      }
    }
  } finally {
    process.env = saved;
    await f.dispose();
  }
}

test.each(["exact", "alias", "separator", "linked", "unrelated-missing"])(
  "A17 unique selected physical project: %s",
  (kind) => exercise(kind),
);
test("A17 casing follows actual host filesystem, not naive lowercase", async () => {
  // The fixture's macOS volume is case insensitive; native POSIX case-sensitive
  // behavior remains filesystem-owned rather than manufactured string folding.
  await exercise("casing");
});
test.each(["absent", "wrong-root"])(
  "A17 %s defers without project creation or checkout readiness",
  (kind) => exercise(kind, {}, "deferred"),
);
test("A17 deleted-only selected root never verifies project defaults", () =>
  exercise("deleted-only", { deletedAt: date }, "deferred"));
test("A17 deleted project does not make an active replacement ambiguous", () =>
  exercise("deleted-replacement", { deletedAt: date }));
test("A17 active project defaults remain selected", () =>
  exercise("active-defaults", { deletedAt: null }));
test("A17 global project remains not applicable without projects read", () =>
  exercise("global", {}, "not_applicable"));
test("A17 /api/projects without required updatedAt blocks with T3_RESPONSE_INVALID", () =>
  exercise("missing-updated-at", {}, "", "T3_RESPONSE_INVALID"));
test("A17 /api/projects with invalid updatedAt blocks with T3_RESPONSE_INVALID", () =>
  exercise("invalid-updated-at", {}, "", "T3_RESPONSE_INVALID"));
test("A17 checkout readiness uses /api/projects and ignores %-encoded delegated-task threads", async () => {
  const f = await createReadinessFixture();
  const saved = process.env;
  process.env = { ...f.env, T3CODE_HOME: f.baseDir, ARASHI_DIRECTIVE_FILE: "CANARY-directive" };
  try {
    const context = await resolveT3ReadinessContext({
      cwd: f.root,
      path: f.repo,
      explicitSettings: { cli: f.cli, baseDir: f.baseDir },
    });
    const childEnv = nativeChildEnvironment({ T3CODE_HOME: f.baseDir });
    for (const argv of [
      f.versionArgv,
      f.issueArgv.map((a) => (a === "Arashi handoff" ? "Arashi readiness" : a)),
      [f.cli, "auth", "session", "revoke", "fixture-session-1", "--base-dir", f.baseDir],
      [f.cli, "auth", "session", "list", "--base-dir", f.baseDir, "--json"],
    ])
      f.allowProcess(argv, f.repo, childEnv);
    f.allowHttp("GET", "/.well-known/t3/environment");
    f.allowHttp("GET", "/api/auth/session");
    f.allowHttp("POST", "/api/auth/websocket-ticket");
    f.allowHttp("GET", "/api/projects");
    f.allowWs("server.getConfig");
    f.allowWs("Pong");
    const descriptor = {
      environmentId: "environment-1",
      serverVersion: "0.1.18",
      orchestrationProtocolVersion: 2,
      platform: { os: process.platform, arch: process.arch },
      capabilities: { repositoryIdentity: true, connectionProbe: true },
    };
    const cliSource = await readFile(f.cli, "utf8");
    await writeFile(f.cli, cliSource.replace("t3 v0.1.15", "t3 v0.1.18"));
    const activeDefaults = {
      instanceId: "codex",
      model: "catalog-default",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    await f.configureReadFoundation({
      descriptor,
      session: {
        authenticated: true,
        auth,
        sessionMethod: "bearer-access-token",
        scopes: ["orchestration:read"],
      },
      catalog: {
        ...nativeConfig(),
        providers: nativeConfig().providers.map((provider) => ({
          ...provider,
          checkedAt: date,
          version: null,
        })),
        environment: descriptor,
        auth,
      },
      projects: {
        projects: [
          project(f.repo, {
            id: "project-delegated-regression",
            deletedAt: null,
            defaultModelSelection: activeDefaults,
          }),
        ],
        updatedAt: date,
      },
    });
    const delegatedThreadId =
      "thread:delegated-task:command%3Amcp%3A0123456789abcdef0123456789abcdef%3A0123456789abcdef0123456789abcdef%3A0123456789abcdef012345";
    const requestedPaths: string[] = [];
    const preview = await collectT3ReadinessPreview({ cwd: f.root, context });
    expect(preview.readiness).toBe("preview_passed");
    const result = await collectT3AuthenticatedReadFoundation(
      preview,
      { authenticated: true },
      {
        fetch: (async (input, init) => {
          const url = new URL(String(input));
          requestedPaths.push(url.pathname);
          if (url.pathname === "/api/orchestration/shell") {
            return Response.json({
              schemaVersion: 1,
              archivedThreads: [],
              snapshotSequence: 0,
              projects: [],
              threads: [{ id: delegatedThreadId, projectId: "project-delegated-regression" }],
              updatedAt: date,
            });
          }
          return fetch(input, init);
        }) as typeof fetch,
      },
    );
    await f.waitForSocketsClosed();
    expect(result.cleanup).toEqual({ status: "verified", revoke: "succeeded" });
    expect(result.use).toMatchObject({
      status: "succeeded",
      value: { project: "verified", effectiveSelection: "deferred" },
    });
    if (result.use.status !== "succeeded") throw new Error("expected project read success");
    const selected = resolveT3ReadinessEffectiveSelection(result.use.value);
    expect(selected.project).toBe("verified");
    expect(selected.provisional).toBe(false);
    expect(selected.selection).toEqual(activeDefaults);
    expect(requestedPaths).toContain("/api/projects");
    expect(requestedPaths).not.toContain("/api/orchestration/shell");
    expect((await f.effects()).filter((e) => e.kind === "denied")).toEqual([]);
  } finally {
    process.env = saved;
    await f.dispose();
  }
});
test("A17 two aliases block instead of choosing first", () =>
  exercise("ambiguous", {}, "", "T3_RESPONSE_INVALID"));
test("A17 duplicate project ID blocks", () =>
  exercise("duplicate-id", {}, "", "T3_RESPONSE_INVALID"));
test.each([
  ["relative root", { workspaceRoot: "relative" }],
  ["array ID", { id: ["CANARY-project"] }],
  ["missing deletedAt", { deletedAt: undefined }],
  ["empty deletedAt", { deletedAt: "" }],
  ["invalid deletedAt", { deletedAt: "not-a-timestamp" }],
  ["numeric deletedAt", { deletedAt: 123 }],
  ["identity array", { repositoryIdentity: [] }],
  ["identity missing locator", { repositoryIdentity: { canonicalKey: "key" } }],
  [
    "identity root mismatch",
    {
      repositoryIdentity: {
        canonicalKey: "key",
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: "CANARY-remote" },
        rootPath: "/",
      },
    },
  ],
  ["missing default", { defaultModelSelection: undefined }],
  ["array selection", { defaultModelSelection: [] }],
  ["array instance", { defaultModelSelection: { instanceId: ["id"], model: "model" } }],
  ["array model", { defaultModelSelection: { instanceId: "id", model: ["model"] } }],
  [
    "nested option",
    {
      defaultModelSelection: {
        instanceId: "id",
        model: "model",
        options: [{ id: "effort", value: {} }],
      },
    },
  ],
  ["array env mode", { defaultThreadEnvMode: ["local"] }],
] as const)("A17 malformed selected evidence: %s", (_name, change) =>
  exercise("exact", change, "", "T3_RESPONSE_INVALID"),
);
test.each(["cleanup-failed", "cleanup-unknown"])(
  "A17 matched project survives independently %s cleanup",
  (kind) => exercise(kind),
);
test("A17 supported repositoryIdentity root alias matches physically", () =>
  exercise("identity-alias"));
test.each([null, { instanceId: "instance", model: "model" }])(
  "A17 valid structural defaults %s stay private",
  (defaultModelSelection) =>
    exercise("exact", { defaultModelSelection, defaultThreadEnvMode: "worktree" }),
);
