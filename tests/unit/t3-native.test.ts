import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  bundledT3CliCandidates,
  discoverT3Environment,
  preflightT3Native,
  readT3Config,
  resolveT3Cli,
  resolveT3Selection,
  t3Http,
  verifyT3Protocol,
  verifyT3Version,
  withT3Session,
  type T3NativeDependencies,
} from "../../src/lib/t3-native.ts";
import { mergeT3Settings, validateT3Settings } from "../../src/lib/t3-settings.ts";
import { CURRENT_CONFIG_VERSION } from "../../src/lib/config.ts";
import { getUserConfigPath, resolveEffectivePersonalConfig } from "../../src/lib/user-config.ts";
import { nativeConfig, nativeEnvironment } from "../helpers/t3-native.ts";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function runtimeFixture() {
  const baseDir = await realpath(await mkdtemp(join(tmpdir(), "arashi-native-t3-")));
  roots.push(baseDir);
  await mkdir(join(baseDir, "userdata"));
  const runtime = { version: 1, pid: process.pid, port: 3773, origin: "http://127.0.0.1:3773" };
  const path = join(baseDir, "userdata", "server-runtime.json");
  await writeFile(path, JSON.stringify(runtime));
  return { baseDir, runtime, path };
}

describe("official T3 discovery and auth", () => {
  test("bounds the official release and wire protocol explicitly", () => {
    for (const version of ["0.1.15", "0.1.16", "0.2.0", "1.0.0"])
      expect(() => verifyT3Version(version)).not.toThrow();
    for (const version of [
      undefined,
      "0.1.14",
      "0.1.15-nightly",
      "0.1.16+build",
      "00.1.16",
      "999999999999999999.0.0",
    ])
      expect(() => verifyT3Version(version)).toThrow();
    expect(() => verifyT3Version("0.0.43")).toThrow(/0\.0\.43.*0\.1\.15.*protocol 2/);
    for (const version of [undefined, null, 1, 3, "2", 2.5])
      expect(() => verifyT3Protocol({ orchestrationProtocolVersion: version })).toThrow();
    expect(() => verifyT3Protocol({ orchestrationProtocolVersion: 2 })).not.toThrow();
  });
  test.each([
    { cli: "0.1.16", server: "0.1.16", protocol: 2, catalog: true, error: undefined },
    { cli: "0.1.15", server: "0.1.16", protocol: 2, catalog: true, error: "T3_VERSION_MISMATCH" },
    { cli: "0.1.16", server: "0.1.15", protocol: 2, catalog: true, error: "T3_VERSION_MISMATCH" },
    {
      cli: "0.1.16",
      server: "0.1.16",
      protocol: 3,
      catalog: true,
      error: "T3_PROTOCOL_UNSUPPORTED",
    },
    { cli: "0.1.16", server: "0.1.16", protocol: 2, catalog: false, error: "T3_CATALOG_INVALID" },
  ])(
    "checks newer release compatibility before mutation: $cli / $server / $protocol / $catalog",
    async ({ cli, server, protocol, catalog, error }) => {
      const fixture = await runtimeFixture();
      const commands: string[][] = [];
      const dependencies: T3NativeDependencies = {
        runProcess: async (command) => {
          commands.push([...command]);
          return {
            exitCode: 0,
            stderr: "",
            stdout: command.includes("--version")
              ? `t3 v${cli}`
              : JSON.stringify({ token: "SECRET", sessionId: "owned-session" }),
          };
        },
        getConfig: async () => (catalog ? nativeConfig(server) : { auth: nativeConfig().auth }),
        fetch: (async (url) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("environment"))
            return Response.json({
              environmentId: "environment-1",
              serverVersion: server,
              orchestrationProtocolVersion: protocol,
              platform: { os: process.platform === "win32" ? "windows" : process.platform },
            });
          if (path.endsWith("session"))
            return Response.json({
              authenticated: true,
              sessionMethod: "bearer-access-token",
              scopes: ["orchestration:read", "orchestration:operate"],
            });
          return Response.json({ projects: [], threads: [] });
        }) as typeof fetch,
      };
      const preflight = preflightT3Native(".", dependencies, { baseDir: fixture.baseDir });
      if (error) await expect(preflight).rejects.toMatchObject({ code: error });
      else await expect(preflight).resolves.toMatchObject({ serverVersion: "0.1.16" });
      if (error && error !== "T3_CATALOG_INVALID") expect(commands).toEqual([["t3", "--version"]]);
      else expect(commands.at(-1)).toContain("revoke");
    },
  );
  test("uses only selected runtime discovery; rejects malformed, remote, and credential-bearing endpoints", async () => {
    const fixture = await runtimeFixture();
    await expect(discoverT3Environment({ baseDir: fixture.baseDir })).resolves.toMatchObject({
      origin: fixture.runtime.origin,
    });
    for (const origin of [
      "http://remote:3773",
      "http://token@127.0.0.1:3773",
      "http://127.0.0.1:3774",
      "http://127.0.0.1:3773/?secret=token",
    ]) {
      await writeFile(fixture.path, JSON.stringify({ ...fixture.runtime, origin }));
      await expect(discoverT3Environment({ baseDir: fixture.baseDir })).rejects.toMatchObject({
        code: "T3_DISCOVERY_INVALID",
      });
    }
    await writeFile(fixture.path, "{}");
    await expect(discoverT3Environment({ baseDir: fixture.baseDir })).rejects.toMatchObject({
      code: "T3_DISCOVERY_INVALID",
    });
    await rm(fixture.path);
    await expect(discoverT3Environment({ baseDir: fixture.baseDir })).rejects.toMatchObject({
      code: "T3_ENVIRONMENT_MISSING",
    });
  });
  test("preflights official CLI, auth scopes, snapshot, and catalog; always revokes owned sessions", async () => {
    const fixture = await runtimeFixture();
    const commands: readonly string[][] = [];
    const seen: string[][] = commands as string[][];
    const dependencies: T3NativeDependencies = {
      runProcess: async (command) => {
        seen.push([...command]);
        return {
          exitCode: 0,
          stderr: "SECRET",
          stdout: command.includes("--version")
            ? "t3 v0.1.15"
            : command.includes("issue")
              ? JSON.stringify({ token: "SECRET", sessionId: "owned-session" })
              : "revoked",
        };
      },
      getConfig: async () => nativeConfig(),
      fetch: (async (url, init) => {
        const path = new URL(String(url)).pathname;
        expect(init?.redirect).toBe("error");
        if (path.endsWith("environment"))
          return Response.json({
            environmentId: "environment-1",
            serverVersion: "0.1.15",
            orchestrationProtocolVersion: 2,
            platform: { os: process.platform === "win32" ? "windows" : process.platform },
          });
        expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
          "Bearer SECRET",
        );
        if (path.endsWith("session"))
          return Response.json({
            authenticated: true,
            sessionMethod: "bearer-access-token",
            scopes: ["orchestration:read", "orchestration:operate"],
          });
        return Response.json({ projects: [], threads: [] });
      }) as typeof fetch,
    };
    await expect(
      preflightT3Native(".", dependencies, { baseDir: fixture.baseDir }, true),
    ).resolves.toMatchObject({ serverVersion: "0.1.15", config: {} });
    expect(seen).toEqual([["t3", "--version"]]);
    seen.length = 0;
    await expect(
      preflightT3Native(".", dependencies, { baseDir: fixture.baseDir }),
    ).resolves.toMatchObject({ serverVersion: "0.1.15" });
    expect(seen[0]).toEqual(["t3", "--version"]);
    expect(seen.at(-1)).toContain("revoke");
    expect(seen.flat().join(" ")).not.toContain("SECRET");
    const multiple = nativeConfig();
    multiple.providers.push({ ...multiple.providers[0]!, instanceId: "project-provider" });
    dependencies.getConfig = async () => multiple;
    await expect(
      preflightT3Native(".", dependencies, { baseDir: fixture.baseDir, effort: "medium" }),
    ).resolves.toMatchObject({ config: multiple });
    dependencies.getConfig = async () => {
      throw new Error("SECRET");
    };
    await expect(
      preflightT3Native(".", dependencies, { baseDir: fixture.baseDir }),
    ).rejects.toThrow();
    expect(seen.at(-1)).toContain("revoke");
  });
  test("missing official CLI fails before runtime/auth discovery without invoking the bridge", async () => {
    const commands: string[][] = [];
    await expect(
      preflightT3Native(".", {
        pathExists: async () => false,
        runProcess: async (command) => {
          commands.push([...command]);
          return { exitCode: -1, stderr: "SECRET", stdout: "" };
        },
      }),
    ).rejects.toMatchObject({ code: "T3_CLI_NOT_FOUND" });
    expect(commands).toEqual([["t3", "--version"]]);
  });
  test.each(["darwin", "win32"] as const)(
    "falls back to bundled ~/.t3/bin CLI on %s when t3 is not on PATH and pins it for sessions",
    async (platform) => {
      const fixture = await runtimeFixture();
      const home = join(fixture.baseDir, "home");
      const binary = platform === "win32" ? "t3.exe" : "t3";
      const bundled = join(home, ".t3", "bin", binary);
      const commands: string[][] = [];
      const dependencies: T3NativeDependencies = {
        homeDirectory: () => home,
        platform,
        pathExists: async (candidate) => candidate === bundled,
        runProcess: async (command) => {
          commands.push([...command]);
          if (command[0] === "t3") return { exitCode: -1, notFound: true, stderr: "", stdout: "" };
          return {
            exitCode: 0,
            stderr: "",
            stdout: command.includes("--version")
              ? "t3 v0.1.15"
              : JSON.stringify({ token: "SECRET", sessionId: "owned-session" }),
          };
        },
        getConfig: async () => nativeConfig(),
        fetch: (async (url) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("environment"))
            return Response.json({
              environmentId: "environment-1",
              serverVersion: "0.1.15",
              orchestrationProtocolVersion: 2,
              platform: { os: process.platform === "win32" ? "windows" : process.platform },
            });
          if (path.endsWith("session"))
            return Response.json({
              authenticated: true,
              sessionMethod: "bearer-access-token",
              scopes: ["orchestration:read", "orchestration:operate"],
            });
          return Response.json({ projects: [], threads: [] });
        }) as typeof fetch,
      };
      const env = await preflightT3Native(".", dependencies, { baseDir: fixture.baseDir });
      expect(env.cli).toBe(bundled);
      expect(commands[0]).toEqual(["t3", "--version"]);
      expect(commands[1]).toEqual([bundled, "--version"]);
      expect(commands[2]?.[0]).toBe(bundled);
      expect(commands.at(-1)?.[0]).toBe(bundled);
    },
  );
  test("prefers selected baseDir/bin/t3 before ~/.t3/bin/t3 and never falls back for explicit cli or nonzero PATH exit", async () => {
    const fixture = await runtimeFixture();
    const home = join(fixture.baseDir, "home");
    const baseBundled = join(fixture.baseDir, "bin", "t3");
    const homeBundled = join(home, ".t3", "bin", "t3");
    const seen: string[][] = [];
    const baseDeps = (
      notFound: boolean | undefined,
      exists: (path: string) => boolean,
    ): T3NativeDependencies => ({
      homeDirectory: () => home,
      platform: "darwin",
      pathExists: async (candidate) => exists(candidate),
      runProcess: async (command) => {
        seen.push([...command]);
        if (command[0] === "t3")
          return {
            exitCode: -1,
            ...(notFound === undefined ? {} : { notFound }),
            stderr: "",
            stdout: "",
          };
        return { exitCode: 0, stderr: "", stdout: "t3 v0.1.15" };
      },
      fetch: (async () =>
        Response.json({
          environmentId: "environment-1",
          serverVersion: "0.1.15",
          orchestrationProtocolVersion: 2,
          platform: { os: process.platform === "win32" ? "windows" : process.platform },
        })) as typeof fetch,
    });
    const resolved = await preflightT3Native(
      ".",
      baseDeps(true, (candidate) => candidate === baseBundled || candidate === homeBundled),
      { baseDir: fixture.baseDir },
      true,
    );
    expect(resolved.cli).toBe(baseBundled);
    expect(seen).toEqual([
      ["t3", "--version"],
      [baseBundled, "--version"],
    ]);

    // Explicit --t3-cli / defaults.t3.cli never falls back even when value is "t3".
    seen.length = 0;
    await expect(
      preflightT3Native(
        ".",
        baseDeps(true, () => true),
        { baseDir: fixture.baseDir, cli: "t3" },
        true,
      ),
    ).rejects.toMatchObject({ code: "T3_CLI_NOT_FOUND" });
    expect(seen).toEqual([["t3", "--version"]]);

    // A found PATH CLI that exits nonzero (not ENOENT) fails closed without falling back.
    seen.length = 0;
    await expect(
      preflightT3Native(
        ".",
        baseDeps(false, () => true),
        { baseDir: fixture.baseDir },
        true,
      ),
    ).rejects.toMatchObject({ code: "T3_CLI_NOT_FOUND" });
    expect(seen).toEqual([["t3", "--version"]]);

    // An unclassified process failure (omitted notFound) also fails closed without falling back.
    seen.length = 0;
    await expect(
      preflightT3Native(
        ".",
        baseDeps(undefined, () => true),
        { baseDir: fixture.baseDir },
        true,
      ),
    ).rejects.toMatchObject({ code: "T3_CLI_NOT_FOUND" });
    expect(seen).toEqual([["t3", "--version"]]);
  });
  test.skipIf(process.platform === "win32")(
    "preserves literal trailing whitespace in T3CODE_HOME for discovery and bundled CLI candidates",
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "arashi-t3-space-home-")));
      roots.push(root);
      const trimmedDir = join(root, "profile");
      const literalDir = join(root, "profile ");
      await mkdir(join(trimmedDir, "userdata"), { recursive: true });
      await mkdir(join(literalDir, "userdata"), { recursive: true });
      const runtime = { version: 1, pid: process.pid, port: 3773, origin: "http://127.0.0.1:3773" };
      await writeFile(join(trimmedDir, "userdata", "server-runtime.json"), JSON.stringify(runtime));
      await writeFile(join(literalDir, "userdata", "server-runtime.json"), JSON.stringify(runtime));
      vi.stubEnv("T3CODE_HOME", literalDir);
      vi.stubEnv("HOME", root);
      try {
        const discovered = await discoverT3Environment({});
        expect(discovered.baseDir).toBe(literalDir);
        expect(bundledT3CliCandidates({}, { platform: "darwin" })[0]).toBe(
          join(literalDir, "bin", "t3"),
        );
        vi.stubEnv("T3CODE_HOME", "   ");
        expect(bundledT3CliCandidates({}, { platform: "darwin" })).toEqual([
          join(root, ".t3", "bin", "t3"),
        ]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  test("reports cancellation instead of missing CLI if aborted during the last candidate existence check", async () => {
    const controller = new AbortController();
    await expect(
      resolveT3Cli(
        {},
        ".",
        {
          homeDirectory: () => "/home/me",
          platform: "darwin",
          pathExists: async () => {
            controller.abort();
            return false;
          },
          runProcess: async () => ({ exitCode: -1, notFound: true, stderr: "", stdout: "" }),
        },
        {},
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: "T3_UNREACHABLE" });
  });
  test("does not fall back to bundled CLI when execFile fails with ENOENT due to a missing cwd", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "arashi-t3-missing-cwd-")));
    roots.push(root);
    const missingCwd = join(root, "does-not-exist");
    const pathExists = vi.fn(async () => true);
    await expect(
      resolveT3Cli(
        {},
        missingCwd,
        {
          homeDirectory: () => root,
          pathExists,
        },
        {},
      ),
    ).rejects.toMatchObject({ code: "T3_CLI_NOT_FOUND" });
    expect(pathExists).not.toHaveBeenCalled();
  });
  test("redacts raw HTTP and process failures and reports session cleanup failures", async () => {
    const request = t3Http("http://127.0.0.1:3773", "SECRET", {
      fetch: (async () => Response.json({ secret: "SECRET" }, { status: 403 })) as typeof fetch,
    });
    await expect(request("/api/projects")).rejects.toMatchObject({
      code: "T3_AUTH_FAILED",
    });
    try {
      await request("/api/projects");
    } catch (error) {
      expect(String(error)).not.toContain("SECRET");
    }
    await expect(
      withT3Session(
        nativeEnvironment(),
        ".",
        {
          runProcess: async (command) => ({
            exitCode: command.includes("revoke") ? -1 : 0,
            stderr: "SECRET",
            stdout: JSON.stringify({ token: "SECRET", sessionId: "session-1" }),
          }),
        },
        async () => "accepted",
      ),
    ).rejects.toMatchObject({
      code: "T3_AUTH_CLEANUP_FAILED",
      details: { sessionCleanupFailed: true },
    });
  });
  test("uses official ticket and just the catalog RPC, including protocol negotiation", async () => {
    let opened: URL | undefined;
    let sent: unknown;
    class Socket {
      openedCallback?: () => void;
      messageCallback?: (event: { data: string }) => void;
      errorCallback?: () => void;
      closeCallback?: () => void;
      constructor(url: URL) {
        opened = url;
        queueMicrotask(() => this.openedCallback?.());
      }
      addEventListener(name: string, callback: unknown) {
        if (name === "close") this.closeCallback = callback as () => void;
        if (name === "open") this.openedCallback = callback as () => void;
        if (name === "message")
          this.messageCallback = callback as (event: { data: string }) => void;
      }
      send(value: string) {
        sent = JSON.parse(value);
        queueMicrotask(() =>
          this.messageCallback?.({
            data: JSON.stringify({
              _tag: "Exit",
              requestId: "1",
              exit: { _tag: "Success", value: nativeConfig() },
            }),
          }),
        );
      }
      removeEventListener() {}
      close() {
        this.closeCallback?.();
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    const request = vi.fn(async () => ({ ticket: "owned-ticket" }));
    await expect(readT3Config("http://127.0.0.1:3773", "SECRET", request)).resolves.toEqual(
      nativeConfig(),
    );
    expect(request).toHaveBeenCalledWith("/api/auth/websocket-ticket", {});
    expect(opened?.searchParams.get("orchestrationProtocol")).toBe("2");
    expect(opened?.toString()).not.toContain("SECRET");
    expect(sent).toEqual({
      _tag: "Request",
      id: "1",
      tag: "server.getConfig",
      payload: {},
      headers: [],
    });
  });
});

describe("catalog selection and preferences", () => {
  test.each(["project", "server"])(
    "preserves %s options when pinning the same model slug or alias",
    (source) => {
      const config = nativeConfig();
      const model = { ...config.providers[0]!.models[0]!, aliases: ["same-model"] };
      config.providers[0]!.models[0] = model;
      const saved = {
        instanceId: "codex",
        model: "catalog-default",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const settings =
        source === "server" ? { ...config, settings: { defaultModelSelection: saved } } : config;
      const project = source === "project" ? { defaultModelSelection: saved } : undefined;
      for (const model of ["catalog-default", "same-model"]) {
        expect(resolveT3Selection(settings, { model }, project)).toEqual({
          instanceId: "codex",
          model: "catalog-default",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
        expect(resolveT3Selection(settings, { model, effort: "low" }, project).options).toEqual([
          { id: "reasoningEffort", value: "low" },
        ]);
      }
      saved.model = "same-model";
      expect(resolveT3Selection(settings, { model: "catalog-default" }, project).options).toEqual([
        { id: "reasoningEffort", value: "high" },
      ]);
      const changed = { ...model, slug: "different-model", aliases: [], isDefault: false };
      config.providers[0]!.models.push(changed);
      expect(resolveT3Selection(settings, { model: "different-model" }, project).options).toEqual([
        { id: "reasoningEffort", value: "medium" },
      ]);
      config.providers.push({ ...config.providers[0]!, instanceId: "other-provider" });
      expect(
        resolveT3Selection(
          settings,
          { provider: "other-provider", model: "catalog-default" },
          project,
        ).options,
      ).toEqual([{ id: "reasoningEffort", value: "medium" }]);
      saved.options.push({ id: "not-advertised", value: "invalid" });
      expect(() => resolveT3Selection(settings, { model: "catalog-default" }, project)).toThrow();
    },
  );
  test("resolves explicit model/effort without a hardcoded model", () => {
    const config = nativeConfig();
    config.providers[0]!.models[0]!.slug = "gpt-6.1-sol";
    expect(
      resolveT3Selection(config, { provider: "codex", model: "gpt-6.1-sol", effort: "high" }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    expect(() => resolveT3Selection(config, { effort: "unsupported" })).toThrow();
    expect(() => resolveT3Selection(config, { model: "missing" })).toThrow();
    config.providers[0]!.models[0]!.isDefault = false;
    expect(() => resolveT3Selection(config, {})).toThrow();
  });
  test("honors project selection over server defaults, validates saved options, and rejects ambiguous drivers", () => {
    const config = nativeConfig();
    const project = {
      defaultModelSelection: {
        instanceId: "codex",
        model: "catalog-default",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    };
    expect(resolveT3Selection(config, {}, project).options).toEqual([
      { id: "reasoningEffort", value: "high" },
    ]);
    expect(resolveT3Selection(config, { effort: "low" }, project).options).toEqual([
      { id: "reasoningEffort", value: "low" },
    ]);
    config.providers.push({ ...config.providers[0]!, instanceId: "codex-work" });
    expect(() => resolveT3Selection(config, { provider: "unknown" })).toThrowError(
      expect.objectContaining({ code: "T3_PROVIDER_UNAVAILABLE" }),
    );
    expect(() => resolveT3Selection(config, {})).toThrowError(
      expect.objectContaining({ code: "T3_PROVIDER_AMBIGUOUS" }),
    );
    config.providers[0]!.instanceId = "codex-home";
    expect(() => resolveT3Selection(config, { provider: "codex" })).toThrowError(
      expect.objectContaining({ code: "T3_PROVIDER_AMBIGUOUS" }),
    );
    expect(resolveT3Selection(config, { provider: "codex-work" }).instanceId).toBe("codex-work");
  });
  test("distinguishes unavailable or unauthenticated providers from multi-instance ambiguity", () => {
    const base = nativeConfig();
    const unauth = structuredClone(base);
    unauth.providers[0]!.auth = { status: "unauthenticated" };
    expect(() => resolveT3Selection(unauth, { provider: "codex" })).toThrowError(
      expect.objectContaining({
        code: "T3_PROVIDER_UNAVAILABLE",
        message: expect.stringMatching(/not authenticated/i),
      }),
    );

    const disabled = structuredClone(base);
    disabled.providers[0]!.status = "disabled";
    expect(() => resolveT3Selection(disabled, { provider: "codex" })).toThrowError(
      expect.objectContaining({
        code: "T3_PROVIDER_UNAVAILABLE",
        message: expect.stringMatching(/disabled/i),
      }),
    );

    const errored = structuredClone(base);
    errored.providers[0]!.status = "error";
    expect(() => resolveT3Selection(errored, { provider: "codex" })).toThrowError(
      expect.objectContaining({
        code: "T3_PROVIDER_UNAVAILABLE",
        message: expect.stringMatching(/error/i),
      }),
    );

    const unauthDriver = structuredClone(base);
    unauthDriver.providers[0]!.instanceId = "codex-home";
    unauthDriver.providers[0]!.auth = { status: "unauthenticated" };
    unauthDriver.providers.push({
      ...structuredClone(unauthDriver.providers[0]!),
      instanceId: "codex-work",
    });
    expect(() => resolveT3Selection(unauthDriver, { provider: "codex" })).toThrowError(
      expect.objectContaining({
        code: "T3_PROVIDER_UNAVAILABLE",
        message: expect.stringMatching(/not authenticated/i),
      }),
    );

    const savedUnauth = {
      ...unauth,
      settings: { defaultModelSelection: { instanceId: "codex", model: "catalog-default" } },
    };
    expect(() => resolveT3Selection(savedUnauth, {})).toThrowError(
      expect.objectContaining({
        code: "T3_PROVIDER_UNAVAILABLE",
        message: expect.stringMatching(/saved.*not authenticated/i),
      }),
    );

    const empty = { ...base, providers: [] };
    expect(() => resolveT3Selection(empty, {})).toThrowError(
      expect.objectContaining({ code: "T3_PROVIDER_UNAVAILABLE" }),
    );
  });
  test("merges explicit > workspace > user per field and rejects invalid applicable preferences", async () => {
    const fixture = await runtimeFixture();
    const user = getUserConfigPath({ HOME: fixture.baseDir });
    await mkdir(join(fixture.baseDir, ".arashi"));
    await writeFile(
      user,
      JSON.stringify({
        version: CURRENT_CONFIG_VERSION,
        defaults: {
          create: { switch: true },
          t3: { provider: "codex", model: "personal", effort: "medium" },
        },
      }),
    );
    const resolvePersonal = () =>
      resolveEffectivePersonalConfig({
        env: { HOME: fixture.baseDir },
        mainRoot: fixture.baseDir,
        builtInWorktreesDir: ".arashi/worktrees",
        workspaceConfig: {
          version: CURRENT_CONFIG_VERSION,
          reposDir: "./repos",
          repos: {},
          defaults: { t3: { model: "workspace" } },
        },
      });
    const effective = await resolvePersonal();
    expect(effective.sources).toMatchObject({
      "defaults.t3.provider": "user",
      "defaults.t3.model": "workspace",
      "defaults.t3.effort": "user",
    });
    expect(mergeT3Settings({ effort: "high" }, effective.config.defaults?.t3)).toEqual({
      provider: "codex",
      model: "workspace",
      effort: "high",
    });
    expect(() => validateT3Settings({ token: "SECRET" }, "defaults.t3")).toThrow(
      "defaults.t3.token",
    );
    expect(() => validateT3Settings({ baseDir: "relative" }, "defaults.t3")).toThrow("absolute");
    expect(() => validateT3Settings({ cli: "./bin/t3" }, "defaults.t3")).toThrow("absolute");
    expect(() => validateT3Settings({ cli: "bin\\t3" }, "defaults.t3")).toThrow("absolute");
    expect(validateT3Settings({ cli: "/installed/bin/t3" }, "defaults.t3")).toEqual({
      cli: "/installed/bin/t3",
    });
    await writeFile(user, "{");
    await expect(resolvePersonal()).rejects.toThrow(user);
    await rm(user);
    expect((await resolvePersonal()).config.defaults?.t3).toEqual({ model: "workspace" });
    expect(mergeT3Settings({}, undefined)).toEqual({});
  });
});
