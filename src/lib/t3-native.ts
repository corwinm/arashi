import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  T3_SESSION_SCOPES,
  grantsT3Access,
  t3WireText as sessionListString,
  t3WireTimestamp as sessionListTimestamp,
} from "./t3-wire.ts";
import { checkT3Read, runT3Read, t3Now, t3ReadError, type T3ReadControls } from "./t3-operation.ts";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { T3HandoffError } from "./t3-error.ts";
import type { T3ProcessResult } from "./t3-handoff.ts";
import type { T3Settings } from "./t3-settings.ts";

// Stable releases are checked against the negotiated wire protocol/capabilities.
export const T3_NATIVE_MIN_VERSION = "0.1.15";
export type JsonObject = Record<string, unknown>;
export const record = (value: unknown): JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
export const records = (value: unknown): JsonObject[] =>
  Array.isArray(value) ? value.map(record) : [];
export const identifier = (value: unknown): string | null =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value) ? value : null;

export const sessionModeOption = "_t3/session-mode";
export const receiptOptionId = (id: unknown) => id === sessionModeOption || identifier(id) !== null;
export const receiptModel = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,199}$/u.test(value);

export interface T3Selection {
  instanceId: string;
  model: string;
  options: { id: string; value: string | boolean }[];
}
export interface T3NativeEnvironment {
  baseDir: string;
  cli: string;
  origin: string;
  environmentId: string;
  serverVersion: string;
  settings: T3Settings;
  config: JsonObject;
}
export interface T3NativeDependencies {
  /** Opt-in, never applied by the ordinary handoff compatibility wrapper. */
  readiness?: T3ReadControls;
  homeDirectory?: () => string | undefined;
  pathExists?: (path: string) => Promise<boolean>;
  platform?: NodeJS.Platform;
  runProcess?: (
    command: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
  ) => Promise<T3ProcessResult>;
  fetch?: typeof fetch;
  readRuntime?: (path: string) => Promise<string>;
  launchThread?: (payload: JsonObject) => Promise<JsonObject>;
  getConfig?: (
    origin: string,
    token: string,
    request: (path: string, payload?: unknown) => Promise<JsonObject>,
  ) => Promise<JsonObject>;
}

const fail = (code: string, message: string): never => {
  throw new T3HandoffError(code, message);
};
/** Native children must never inherit the shell directory-switch directive. */
export const nativeChildEnvironment = (
  extra: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv => {
  const environment = { ...process.env, ...extra };
  for (const key of Object.keys(environment)) {
    if ((platform === "win32" ? key.toUpperCase() : key) === "ARASHI_DIRECTIVE_FILE") {
      delete environment[key];
    }
  }
  return environment;
};

const directoryExists = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

const runProcess: NonNullable<T3NativeDependencies["runProcess"]> = (command, options) =>
  new Promise((done) => {
    execFile(
      command[0]!,
      command.slice(1),
      { ...options, timeout: 15_000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") {
          void directoryExists(options.cwd).then((cwdExists) =>
            done({ exitCode: -1, notFound: cwdExists, stdout, stderr }),
          );
          return;
        }
        done({
          exitCode: error ? -1 : 0,
          notFound: false,
          stdout,
          stderr,
        });
      },
    );
  });

/** Same native execFile engine, readiness-only hard stop and stream release. */
const runReadProcess: NonNullable<T3NativeDependencies["runProcess"]> = (command, options) =>
  new Promise((resolve) => {
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: T3ProcessResult) => {
      if (settled) return;
      settled = true;
      if (grace !== undefined) clearTimeout(grace);
      options.signal?.removeEventListener("abort", stop);
      resolve(result);
    };
    const child = execFile(
      command[0]!,
      command.slice(1),
      {
        cwd: options.cwd,
        env: options.env,
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        if (
          !options.signal?.aborted &&
          error !== null &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          void directoryExists(options.cwd).then((cwdExists) =>
            finish({ exitCode: -1, notFound: cwdExists, stdout, stderr }),
          );
          return;
        }
        finish({
          exitCode: error || options.signal?.aborted ? -1 : 0,
          notFound: false,
          stdout,
          stderr,
        });
      },
    );
    const stop = () => {
      child.kill("SIGKILL");
      // Closing the pipe ends prevents inherited/wedged streams from keeping
      // the library subscribed after the exact child has been stopped.
      child.stdout?.destroy();
      child.stderr?.destroy();
      grace = setTimeout(() => finish({ exitCode: -1, stdout: "", stderr: "" }), 100);
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) stop();
  });

export const T3_PROTOCOL = 2;
export function versionGuidance(version: unknown, server?: string): string {
  const detected =
    typeof version === "string" && /^\d{1,16}\.\d{1,16}\.\d{1,16}$/u.test(version)
      ? version
      : "malformed or prerelease";
  const pair =
    server === undefined ? `T3 version ${detected}` : `T3 CLI ${detected} and server ${server}`;
  return `Detected ${pair}. Upgrade the CLI and server to matching stable releases >=${T3_NATIVE_MIN_VERSION} with orchestration protocol ${T3_PROTOCOL}.`;
}

export function verifyT3Version(version: unknown): asserts version is string {
  const components =
    typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version)
      ? version.split(".").map(Number)
      : [];
  const minimum = T3_NATIVE_MIN_VERSION.split(".").map(Number);
  const difference = components.findIndex((value, index) => value !== minimum[index]);
  if (
    components.length !== 3 ||
    components.some((value) => !Number.isSafeInteger(value)) ||
    (difference !== -1 && components[difference]! < minimum[difference]!)
  ) {
    const detectedVersion =
      components.length === 3 && components.every(Number.isSafeInteger)
        ? components.join(".")
        : undefined;
    throw new T3HandoffError("T3_VERSION_UNSUPPORTED", versionGuidance(detectedVersion), {
      detectedVersion,
    });
  }
}

export function protocolGuidance(value: unknown): string {
  const detected = Number.isSafeInteger(value)
    ? String(value)
    : value === undefined
      ? "missing"
      : "malformed";
  return `Detected T3 orchestration protocol: ${detected}. Supported protocol: ${T3_PROTOCOL}. Upgrade the CLI and server to matching stable versions >=${T3_NATIVE_MIN_VERSION} or select a compatible environment.`;
}
export function verifyT3Protocol(descriptor: JsonObject): void {
  if (descriptor.orchestrationProtocolVersion !== T3_PROTOCOL)
    fail("T3_PROTOCOL_UNSUPPORTED", protocolGuidance(descriptor.orchestrationProtocolVersion));
}

const nonBlankPath = (value: string | undefined): string | undefined =>
  value && value.trim().length > 0 ? value : undefined;

const t3HomeDirectory = (dependencies: Pick<T3NativeDependencies, "homeDirectory"> = {}): string =>
  nonBlankPath(dependencies.homeDirectory?.()) ??
  nonBlankPath(process.env.HOME) ??
  nonBlankPath(process.env.USERPROFILE) ??
  homedir();

export async function discoverT3Environment(
  settings: T3Settings,
  dependencies: T3NativeDependencies = {},
): Promise<{ baseDir: string; origin: string }> {
  const baseDir = await realpath(
    settings.baseDir ??
      nonBlankPath(process.env.T3CODE_HOME) ??
      join(t3HomeDirectory(dependencies), ".t3"),
  ).catch(() =>
    fail(
      "T3_ENVIRONMENT_MISSING",
      "T3 data directory is missing. Start T3 on this host or select --t3-base-dir <absolute-path>.",
    ),
  );
  let runtime: JsonObject;
  try {
    runtime = record(
      JSON.parse(
        await (dependencies.readRuntime ?? ((path) => readFile(path, "utf8")))(
          join(baseDir, "userdata", "server-runtime.json"),
        ),
      ),
    );
  } catch {
    return fail(
      "T3_ENVIRONMENT_MISSING",
      "No readable running T3 environment. Start T3 or select its data directory with --t3-base-dir.",
    );
  }
  if (
    runtime.version !== 1 ||
    !Number.isInteger(runtime.pid) ||
    (runtime.pid as number) < 1 ||
    !Number.isInteger(runtime.port) ||
    typeof runtime.origin !== "string"
  ) {
    fail(
      "T3_DISCOVERY_INVALID",
      "T3 runtime discovery is stale or incompatible. Restart the selected T3 environment.",
    );
  }
  try {
    process.kill(runtime.pid as number, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM")
      return fail(
        "T3_ENVIRONMENT_STALE",
        "The selected T3 runtime process is no longer running. Restart that environment before handoff.",
      );
  }
  let url: URL;
  try {
    url = new URL(runtime.origin as string);
  } catch {
    return fail("T3_DISCOVERY_INVALID", "Invalid T3 runtime endpoint. Restart T3.");
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    Number(url.port) !== runtime.port
  ) {
    fail(
      "T3_DISCOVERY_INVALID",
      "Native handoff requires the selected local T3 environment's loopback endpoint. Remote routes are not supported.",
    );
  }
  // No port scanning or guessing among alternate profiles. The selected base directory owns auth.
  return { baseDir, origin: url.origin };
}

export function t3Http(
  origin: string,
  token: string | undefined,
  dependencies: T3NativeDependencies = {},
) {
  return async (path: string, payload?: unknown): Promise<JsonObject> => {
    const read = async (signal: AbortSignal): Promise<JsonObject> => {
      const response = await (dependencies.fetch ?? fetch)(new URL(path, origin), {
        method: payload === undefined ? "GET" : "POST",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
          ...(path.startsWith("/api/orchestration/")
            ? { "x-t3-orchestration-protocol": String(T3_PROTOCOL) }
            : {}),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal,
        redirect: "error",
      });
      if (!response.ok || response.redirected) {
        void response.body?.cancel().catch(() => {});
        throw new T3HandoffError(
          response.status === 401 || response.status === 403 ? "T3_AUTH_FAILED" : "T3_HTTP_FAILED",
          "T3 rejected the bounded request.",
          { status: response.status },
        );
      }
      const reader = response.body?.getReader();
      if (!reader) return fail("T3_RESPONSE_INVALID", "T3 returned an incompatible response.");
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (signal.aborted) throw signal.reason;
          if (part.done) break;
          size += part.value.byteLength;
          if (size > (dependencies.readiness ? 1 : 16) * 1024 * 1024)
            return fail("T3_RESPONSE_INVALID", "T3 returned an oversized response.");
          chunks.push(part.value);
        }
        const body = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (!Object.keys(body).length)
          return fail("T3_RESPONSE_INVALID", "T3 returned an incompatible response.");
        return body;
      } catch (error) {
        cancel();
        if (error instanceof T3HandoffError) throw error;
        return fail("T3_RESPONSE_INVALID", "T3 returned an incompatible response.");
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    };
    try {
      return dependencies.readiness
        ? await runT3Read(dependencies.readiness, read)
        : await read(AbortSignal.timeout(15_000));
    } catch (error) {
      if (error instanceof T3HandoffError) throw error;
      // Never include response bodies, URLs, process stderr, or the request in diagnostics.
      return fail(
        "T3_UNREACHABLE",
        "The selected T3 environment is unreachable or timed out. Restart it and reconcile any pending handoff before retrying.",
      );
    }
  };
}

export async function readT3Config(
  origin: string,
  _token: string,
  request: ReturnType<typeof t3Http>,
  options: { readiness?: T3ReadControls } = {},
): Promise<JsonObject> {
  const invoke = await prepareT3Rpc(origin, request, "server.getConfig", {}, options);
  return invoke();
}

/** Acquire the ticket before the caller records a potentially submitted launch. */
export async function prepareT3Rpc(
  origin: string,
  request: ReturnType<typeof t3Http>,
  tag: "server.getConfig" | "orchestration.launchThread",
  payload: JsonObject,
  options: { readiness?: T3ReadControls } = {},
): Promise<() => Promise<JsonObject>> {
  const ticket = await request("/api/auth/websocket-ticket", {});
  if (!identifier(ticket.ticket))
    return fail("T3_RESPONSE_INVALID", "T3 omitted its WebSocket ticket.");
  const url = new URL("/ws", origin);
  url.protocol = "ws:";
  url.searchParams.set("orchestrationProtocol", String(T3_PROTOCOL));
  url.searchParams.set("wsTicket", ticket.ticket as string);
  const socketRead = (signal?: AbortSignal) =>
    new Promise<JsonObject>((resolveRpc, reject) => {
      const socket = new WebSocket(url);
      const handlers: [string, EventListener][] = [];
      const listen = (name: string, listener: EventListener) => {
        handlers.push([name, listener]);
        socket.addEventListener(name, listener);
      };
      let closeGrace: ReturnType<typeof setTimeout> | undefined;
      const force = () => {
        // Bun WebSocket.terminate is supported and hard-closes a peer that does
        // not acknowledge the close handshake.
        const terminable = socket as WebSocket & { terminate?: () => void };
        terminable.terminate?.();
      };
      const abort = () => {
        socket.close();
        force();
        complete(undefined, signal?.reason);
      };
      let settled = false;
      let closing = false;
      let pending: JsonObject | undefined;
      let bytes = 0;
      const complete = (value?: JsonObject, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (closeGrace !== undefined) clearTimeout(closeGrace);
        signal?.removeEventListener("abort", abort);
        for (const [name, handler] of handlers) socket.removeEventListener(name, handler);
        if (value) resolveRpc(value);
        else
          reject(
            error instanceof T3HandoffError
              ? error
              : new T3HandoffError(
                  tag === "server.getConfig" ? "T3_CATALOG_UNAVAILABLE" : "T3_DISPATCH_UNCERTAIN",
                  tag === "server.getConfig"
                    ? "T3's official catalog RPC is unavailable or incompatible."
                    : "T3 launch acknowledgement unavailable. Reconcile the saved thread and message before retrying.",
                ),
          );
      };
      const finish = (value?: JsonObject) => {
        if (settled || closing) return;
        closing = true;
        pending = value;
        socket.close();
        // The existing socket deadline includes the close handshake. Never
        // return a successful read before observing close, or extend its bound.
        if (settled) return;
        if (socket.readyState === WebSocket.CLOSED) complete(pending);
        else
          closeGrace = setTimeout(() => {
            force();
            complete();
          }, 100);
      };
      const timer = setTimeout(() => {
        socket.close();
        force();
        complete();
      }, 15_000);
      listen("open", () => {
        try {
          socket.send(
            JSON.stringify({
              _tag: "Request",
              id: "1",
              tag,
              payload,
              headers: [],
            }),
          );
        } catch {
          finish();
        }
      });
      listen("message", (rawEvent) => {
        const event = rawEvent as MessageEvent;
        try {
          if (settled || closing) return;
          if (typeof event.data !== "string") return finish();
          bytes += Buffer.byteLength(event.data, "utf8");
          if (bytes > (options.readiness ? 1 : 16) * 1024 * 1024) return finish();
          const decoded = JSON.parse(String(event.data));
          for (const value of Array.isArray(decoded) ? decoded : [decoded]) {
            const message = record(value);
            if (message._tag === "Ping") {
              socket.send(JSON.stringify({ _tag: "Pong" }));
              continue;
            }
            if (message._tag !== "Exit" || message.requestId !== "1") return finish();

            const exit = record(message.exit);
            const result = record(exit.value);
            finish(exit._tag === "Success" && Object.keys(result).length > 0 ? result : undefined);
          }
        } catch {
          finish();
        }
      });
      listen("error", () => finish());
      listen("close", () => complete(pending));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  return () =>
    options.readiness
      ? runT3Read(options.readiness, socketRead, { timeoutCode: "T3_CATALOG_UNAVAILABLE" })
      : socketRead();
}

/** Internal lifecycle evidence, not public diagnostic output. No credential/ID is retained. */
export interface T3OwnedSessionResult<T> {
  use: { status: "not_attempted" | "failed" } | { status: "succeeded"; value: T };
  failure?: T3HandoffError;
  cleanup: {
    status: "verified" | "unknown" | "failed";
    revoke: "not_attempted" | "succeeded" | "failed";
  };
}

/** Official CLI formatSessionList emits active records, not an HTTP envelope.
 * Validate the entire list before using even one identity; retain no records.
 */
function exactSessionAbsence(
  output: T3ProcessResult,
  sessionId: string,
): "absent" | "active" | "unknown" {
  if (
    output.exitCode !== 0 ||
    typeof output.stdout !== "string" ||
    typeof output.stderr !== "string" ||
    Buffer.byteLength(output.stdout, "utf8") > 1024 * 1024 ||
    Buffer.byteLength(output.stderr, "utf8") > 1024 * 1024
  )
    return "unknown";
  try {
    const entries: unknown = JSON.parse(output.stdout);
    if (!Array.isArray(entries)) return "unknown";
    const ids = new Set<string>();
    const methods = ["browser-session-cookie", "bearer-access-token", "dpop-access-token"];
    const scopes: readonly string[] = T3_SESSION_SCOPES;
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return "unknown";
      const session = entry as JsonObject;
      const id = identifier(session.sessionId);
      const client = record(session.client);
      if (
        !id ||
        ids.has(id) ||
        typeof session.method !== "string" ||
        !methods.includes(session.method) ||
        !Array.isArray(session.scopes) ||
        !session.scopes.every(
          (scope: unknown) => typeof scope === "string" && scopes.includes(scope),
        ) ||
        !sessionListString(session.subject) ||
        typeof client.deviceType !== "string" ||
        !["desktop", "mobile", "tablet", "bot", "unknown"].includes(client.deviceType) ||
        ["label", "ipAddress", "userAgent", "os", "browser"].some(
          (key) => key in client && !sessionListString(client[key]),
        ) ||
        typeof session.connected !== "boolean" ||
        !sessionListTimestamp(session.issuedAt) ||
        !sessionListTimestamp(session.expiresAt) ||
        (session.lastConnectedAt !== null && !sessionListTimestamp(session.lastConnectedAt))
      )
        return "unknown";
      ids.add(id);
    }
    return ids.has(sessionId) ? "active" : "absent";
  } catch {
    return "unknown";
  }
}

// Legacy policy deliberately does not salvage malformed acquisition: ordinary
// handoff must retain its historical effects as well as its error precedence.
async function ownedT3SessionLifecycle<T>(
  environment: Pick<T3NativeEnvironment, "baseDir" | "cli" | "origin">,
  cwd: string,
  dependencies: T3NativeDependencies,
  use: (request: ReturnType<typeof t3Http>, token: string) => Promise<T>,
  legacy: boolean,
): Promise<{ evidence: T3OwnedSessionResult<T>; failure?: unknown; issueFailed: boolean }> {
  const now = dependencies.readiness?.now ?? t3Now;
  const control = legacy
    ? undefined
    : (dependencies.readiness ?? { deadline: now() + 90_000, now });
  const run = dependencies.runProcess ?? (control ? runReadProcess : runProcess);
  const options = { cwd, env: nativeChildEnvironment({ T3CODE_HOME: environment.baseDir }) };
  const evidence: T3OwnedSessionResult<T> = {
    use: { status: "not_attempted" },
    cleanup: { status: "unknown", revoke: "not_attempted" },
  };
  let session: JsonObject = {};
  let issueSucceeded = false;
  let failure: unknown;
  let cleanup: Promise<T3OwnedSessionResult<T>["cleanup"]> | undefined;
  const clean = (id: string) => {
    // A single ownership ledger retains late attributable issuance, even from
    // a noncooperative injected runner. Its late result never certifies the
    // already-returned unknown result. Production stops within the grace bound.
    if (cleanup) return cleanup;
    const budget = { deadline: now() + 45_000, now };
    const execute = (argv: string[]) =>
      control
        ? runT3Read(budget, (signal) => run(argv, { ...options, signal }))
        : run(argv, options);
    cleanup = (async () => {
      let outcome: T3OwnedSessionResult<T>["cleanup"];
      try {
        const revoked = await execute([
          environment.cli,
          "auth",
          "session",
          "revoke",
          id,
          "--base-dir",
          environment.baseDir,
        ]);
        outcome =
          revoked.exitCode === 0 &&
          (legacy ||
            (Buffer.byteLength(revoked.stdout) <= 1024 * 1024 &&
              Buffer.byteLength(revoked.stderr) <= 1024 * 1024))
            ? { status: "unknown", revoke: "succeeded" }
            : { status: "failed", revoke: "failed" };
      } catch {
        outcome = { status: "failed", revoke: "failed" };
      }
      if (!legacy) {
        let verification: "absent" | "active" | "unknown" = "unknown";
        try {
          verification = exactSessionAbsence(
            await execute([
              environment.cli,
              "auth",
              "session",
              "list",
              "--base-dir",
              environment.baseDir,
              "--json",
            ]),
            id,
          );
        } catch {
          /* Do not expose process output or erase independent use. */
        }
        if (outcome.revoke === "succeeded")
          outcome.status =
            verification === "absent"
              ? "verified"
              : verification === "active"
                ? "failed"
                : "unknown";
      }
      return outcome;
    })();
    return cleanup;
  };
  const parseIssue = (issued: T3ProcessResult): JsonObject => {
    if (!legacy && Buffer.byteLength(issued.stdout) > 1024 * 1024)
      throw t3ReadError("T3_RESPONSE_INVALID");
    return record(JSON.parse(issued.stdout));
  };
  try {
    try {
      const argv = [
        environment.cli,
        "auth",
        "session",
        "issue",
        "--base-dir",
        environment.baseDir,
        "--ttl",
        "5m",
        "--label",
        legacy ? "Arashi handoff" : "Arashi readiness",
        "--json",
      ];
      let issueInterrupted: T3HandoffError | undefined;
      const issued = control
        ? await runT3Read(control, (signal) => run(argv, { ...options, signal }), {
            interruptedOutput: true,
            interrupted: (error) => {
              issueInterrupted = error;
            },
            lateOutput: (output) => {
              try {
                const id = identifier(parseIssue(output).sessionId);
                if (id) void clean(id);
              } catch {
                /* Unknown is not guessed ownership. */
              }
            },
          })
        : await run(argv, options);
      try {
        session = parseIssue(issued);
      } catch {
        // Failed ownership parsing must not replace a captured interruption.
        if (issueInterrupted) throw issueInterrupted;
        throw new T3HandoffError(
          "T3_AUTH_FAILED",
          "Official T3 session issuance failed. Verify --t3-cli and --t3-base-dir point to matching compatible CLI/server components.",
        );
      }
      issueSucceeded =
        issued.exitCode === 0 &&
        (legacy || Buffer.byteLength(issued.stderr) <= 1024 * 1024) &&
        identifier(session.sessionId) !== null &&
        typeof session.token === "string" &&
        session.token.length > 0;
      // Observe attributable output before checking interruption, so finally
      // can revoke an ID actually returned by a stopped issue process.
      if (issueInterrupted) throw issueInterrupted;
      if (control) checkT3Read(control);
      if (!issueSucceeded)
        throw new T3HandoffError("T3_AUTH_FAILED", "Official T3 session issuance failed.");
    } catch (error) {
      failure = error;
      const code =
        error instanceof T3HandoffError &&
        ["T3_CHECK_CANCELLED", "T3_CHECK_TIMEOUT", "T3_UNREACHABLE"].includes(error.code)
          ? error.code
          : "T3_AUTH_FAILED";
      evidence.failure = new T3HandoffError(
        code,
        "Official T3 session issuance failed or was interrupted.",
      );
    }
    if (issueSucceeded && failure === undefined) {
      try {
        const invoke = (signal?: AbortSignal) =>
          use(
            t3Http(environment.origin, session.token as string, {
              ...dependencies,
              readiness: control ? { ...control, signal } : undefined,
            }),
            session.token as string,
          );
        evidence.use = {
          status: "succeeded",
          value: control
            ? await runT3Read(control, invoke, { operationMs: 90_000 })
            : await invoke(),
        };
      } catch (error) {
        evidence.use = { status: "failed" };
        failure = error;
        const codes = [
          "T3_AUTH_FAILED",
          "T3_WORKSPACE_UNVERIFIED",
          "T3_AUTH_UNSUPPORTED",
          "T3_HTTP_FAILED",
          "T3_RECONCILIATION_FAILED",
          "T3_UNREACHABLE",
          "T3_RESPONSE_INVALID",
          "T3_CATALOG_UNAVAILABLE",
          "T3_CATALOG_INVALID",
          "T3_PROVIDER_AMBIGUOUS",
          "T3_PROVIDER_UNAVAILABLE",
          "T3_MODEL_UNAVAILABLE",
          "T3_OPTIONS_UNSUPPORTED",
          "T3_EFFORT_UNSUPPORTED",
          "T3_CHECK_CANCELLED",
          "T3_CHECK_TIMEOUT",
        ];
        evidence.failure = new T3HandoffError(
          error instanceof T3HandoffError && codes.includes(error.code)
            ? error.code
            : "T3_HANDOFF_FAILED",
          "The official T3 request failed. Verify compatibility and reconcile pending handoffs.",
        );
      }
    }
  } finally {
    const id = identifier(session.sessionId);
    if (id && (issueSucceeded || !legacy)) evidence.cleanup = await clean(id);
  }
  return { evidence, failure, issueFailed: !issueSucceeded };
}

export async function withOwnedT3Session<T>(
  environment: Pick<T3NativeEnvironment, "baseDir" | "cli" | "origin">,
  cwd: string,
  dependencies: T3NativeDependencies,
  use: (request: ReturnType<typeof t3Http>, token: string) => Promise<T>,
): Promise<T3OwnedSessionResult<T>> {
  return (await ownedT3SessionLifecycle(environment, cwd, dependencies, use, false)).evidence;
}

export async function withT3Session<T>(
  environment: Pick<T3NativeEnvironment, "baseDir" | "cli" | "origin">,
  cwd: string,
  dependencies: T3NativeDependencies,
  use: (request: ReturnType<typeof t3Http>, token: string) => Promise<T>,
): Promise<T> {
  const lifecycle = await ownedT3SessionLifecycle(environment, cwd, dependencies, use, true);
  if (lifecycle.issueFailed) throw lifecycle.failure;
  const failure = lifecycle.failure;
  const outcome =
    lifecycle.evidence.use.status === "succeeded" ? lifecycle.evidence.use.value : undefined;
  const revoked = lifecycle.evidence.cleanup.revoke === "succeeded";
  if (!revoked) {
    const cleanup = new T3HandoffError(
      "T3_AUTH_CLEANUP_FAILED",
      "The Arashi session could not be revoked; it expires within five minutes. Reconcile the receipt before retrying.",
      { sessionCleanupFailed: true },
    );
    if (failure instanceof T3HandoffError) {
      throw new T3HandoffError(
        failure.code,
        failure.message,
        { ...failure.details, sessionCleanupFailed: true },
        failure.result,
      );
    }
    throw cleanup;
  }
  if (failure)
    throw failure instanceof T3HandoffError
      ? failure
      : new T3HandoffError(
          "T3_HANDOFF_FAILED",
          "The official T3 request failed. Verify compatibility and reconcile pending handoffs.",
        );
  return outcome!;
}

// Validate consumed scalars without retaining extensions or classifying
// freshness; checkedAt's time interpretation belongs to the later state gate.
const object = (v: unknown): v is JsonObject => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.trim() === v;
const optionalBoolean = (v: JsonObject, key: string) =>
  !Object.hasOwn(v, key) || typeof v[key] === "boolean";
function admitT3Catalog(config: JsonObject, project?: JsonObject): void {
  const reject = () => fail("T3_CATALOG_INVALID", "T3 returned an incompatible selection catalog.");
  const scalar = (v: unknown) => text(v) || typeof v === "boolean";
  const selection = (v: unknown) => {
    if (v === undefined || v === null) return;
    if (!object(v) || !text(v.instanceId) || !text(v.model)) reject();
    const s = v as JsonObject;
    if (
      Object.hasOwn(s, "options") &&
      (!Array.isArray(s.options) ||
        s.options.some((o) => !object(o) || !text(o.id) || !scalar(o.value)))
    )
      reject();
    // Multiple values for one saved option cannot establish exact intent.
    const optionIds = new Set<string>();
    for (const option of (s.options ?? []) as JsonObject[]) {
      if (optionIds.has(option.id as string)) reject();
      optionIds.add(option.id as string);
    }
  };
  if (!Array.isArray(config.providers) || !object(config.settings)) reject();
  selection(record(config.settings).defaultModelSelection);
  selection(project?.defaultModelSelection);
  const ids = new Set<string>();
  for (const raw of config.providers as unknown[]) {
    if (!object(raw)) reject();
    const p = raw as JsonObject;
    if (
      !identifier(p.instanceId) ||
      !text(p.driver) ||
      ids.has(p.instanceId as string) ||
      typeof p.enabled !== "boolean" ||
      typeof p.installed !== "boolean" ||
      !text(p.status) ||
      !["ready", "warning", "error", "disabled"].includes(p.status) ||
      !object(p.auth) ||
      !text(p.auth.status) ||
      !["authenticated", "unauthenticated", "unknown"].includes(p.auth.status) ||
      typeof p.checkedAt !== "string" ||
      !(p.version === null || text(p.version)) ||
      (Object.hasOwn(p, "availability") &&
        (!text(p.availability) || !["available", "unavailable"].includes(p.availability))) ||
      !Array.isArray(p.models)
    )
      reject();
    ids.add(p.instanceId as string);
    for (const rawModel of p.models as unknown[]) {
      if (!object(rawModel)) reject();
      const m = rawModel as JsonObject;
      if (
        !text(m.slug) ||
        !optionalBoolean(m, "isDefault") ||
        (Object.hasOwn(m, "aliases") && (!Array.isArray(m.aliases) || !m.aliases.every(text))) ||
        !(m.capabilities === null || object(m.capabilities))
      )
        reject();
      const capabilities = record(m.capabilities);
      if (
        Object.hasOwn(capabilities, "optionDescriptors") &&
        !Array.isArray(capabilities.optionDescriptors)
      )
        reject();
      const descriptorIds = new Set<string>();
      for (const rawDescriptor of (capabilities.optionDescriptors ?? []) as unknown[]) {
        if (!object(rawDescriptor)) reject();
        const d = rawDescriptor as JsonObject;
        if (
          !text(d.id) ||
          (d.type !== "select" && d.type !== "boolean") ||
          (Object.hasOwn(d, "currentValue") &&
            (d.type === "select" ? !text(d.currentValue) : typeof d.currentValue !== "boolean"))
        )
          reject();
        if (descriptorIds.has(d.id as string)) reject();
        descriptorIds.add(d.id as string);
        if (d.type === "select") {
          if (!Array.isArray(d.options)) reject();
          const choiceIds = new Set<string>();
          let defaults = 0;
          for (const rawChoice of d.options as unknown[]) {
            if (
              !object(rawChoice) ||
              !text(rawChoice.id) ||
              !optionalBoolean(rawChoice, "isDefault")
            )
              reject();
            const choice = rawChoice as JsonObject;
            if (choiceIds.has(choice.id as string)) reject();
            choiceIds.add(choice.id as string);
            if (choice.isDefault === true) defaults++;
          }
          if (
            defaults > 1 ||
            (Object.hasOwn(d, "currentValue") && !choiceIds.has(d.currentValue as string))
          )
            reject();
        }
      }
    }
  }
}

const isEligibleProvider = (provider: JsonObject): boolean =>
  provider.enabled === true &&
  provider.installed === true &&
  provider.availability !== "unavailable" &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  record(provider.auth).status !== "unauthenticated";

function describeUnavailableProviders(
  matches: JsonObject[],
  subject: string,
  suggestion: string,
): string {
  const unauthenticatedOnly =
    matches.length > 0 &&
    matches.every(
      (provider) =>
        provider.enabled === true &&
        provider.installed === true &&
        provider.availability !== "unavailable" &&
        provider.status !== "error" &&
        provider.status !== "disabled" &&
        record(provider.auth).status === "unauthenticated",
    );
  if (unauthenticatedOnly)
    return `${subject} is not authenticated. Authenticate it in T3${suggestion}.`;
  const disabledOnly =
    matches.length > 0 &&
    matches.every((provider) => provider.enabled === false || provider.status === "disabled");
  if (disabledOnly) return `${subject} is disabled. Enable and authenticate it in T3${suggestion}.`;
  const erroredOnly =
    matches.length > 0 && matches.every((provider) => provider.status === "error");
  if (erroredOnly) return `${subject} is in an error state. Repair it in T3${suggestion}.`;
  return `${subject} is unavailable. Enable, configure, and authenticate it in T3${suggestion}.`;
}

export function resolveT3Selection(
  config: JsonObject,
  settings: T3Settings,
  project?: JsonObject,
  policy: {
    readiness?: boolean;
    provenance?: (sources: {
      provider: "authored" | "saved" | "catalog";
      model: "authored" | "saved" | "catalog";
      options: Record<string, "authored" | "saved" | "catalog">;
    }) => void;
  } = {},
): T3Selection {
  if (policy.readiness) admitT3Catalog(config, project);
  const allProviders = records(config.providers);
  const eligibleProviders = allProviders.filter(isEligibleProvider);
  const saved = record(
    project?.defaultModelSelection ?? record(config.settings).defaultModelSelection,
  );
  let candidates: JsonObject[];
  if (settings.provider) {
    const exactMatches = allProviders.filter(
      (provider) => provider.instanceId === settings.provider,
    );
    if (exactMatches.length > 0) {
      // A routing identity, even when rejected, never becomes a driver alias.
      candidates = exactMatches.filter(isEligibleProvider);
      if (candidates.length === 0)
        return fail(
          "T3_PROVIDER_UNAVAILABLE",
          describeUnavailableProviders(exactMatches, "The selected T3 provider instance", " first"),
        );
      if (candidates.length > 1)
        return fail(
          "T3_PROVIDER_AMBIGUOUS",
          "Multiple available T3 provider instances matched; select one specific instance ID with --t3-provider.",
        );
    } else {
      const driverMatches = allProviders.filter(
        (provider) => provider.driver === settings.provider,
      );
      candidates = driverMatches.filter(isEligibleProvider);
      if (candidates.length === 0) {
        if (driverMatches.length > 0)
          return fail(
            "T3_PROVIDER_UNAVAILABLE",
            describeUnavailableProviders(
              driverMatches,
              "The matching T3 provider instance",
              " first",
            ),
          );
        return fail(
          "T3_PROVIDER_UNAVAILABLE",
          "The selected T3 provider is not configured in T3. Configure and authenticate it in T3 or choose an available provider with --t3-provider.",
        );
      }
      if (candidates.length > 1)
        return fail(
          "T3_PROVIDER_AMBIGUOUS",
          "Multiple available T3 provider instances match the requested driver. Select one specific instance ID with --t3-provider.",
        );
    }
  } else if (typeof saved.instanceId === "string" && saved.instanceId.length > 0) {
    const savedMatches = allProviders.filter(
      (provider) => provider.instanceId === saved.instanceId,
    );
    candidates = savedMatches.filter(isEligibleProvider);
    if (candidates.length === 0) {
      if (savedMatches.length > 0)
        return fail(
          "T3_PROVIDER_UNAVAILABLE",
          describeUnavailableProviders(
            savedMatches,
            "The saved T3 default provider instance",
            " or choose another with --t3-provider",
          ),
        );
      return fail(
        "T3_PROVIDER_UNAVAILABLE",
        "The saved T3 default provider instance is not configured in T3. Update T3 defaults or select an available provider with --t3-provider.",
      );
    }
    if (candidates.length > 1)
      return fail(
        "T3_PROVIDER_AMBIGUOUS",
        "Multiple available T3 provider instances matched the saved default; select one with --t3-provider.",
      );
  } else {
    candidates = eligibleProviders;
    if (candidates.length === 0)
      return fail(
        "T3_PROVIDER_UNAVAILABLE",
        "No available T3 provider instance was found. Configure and authenticate a provider in T3 first.",
      );
    if (candidates.length > 1)
      return fail(
        "T3_PROVIDER_AMBIGUOUS",
        "Multiple available T3 provider instances are configured. Select one with --t3-provider.",
      );
  }
  const provider = candidates[0]!;
  const instanceId = identifier(provider.instanceId);
  if (!instanceId)
    return fail("T3_CATALOG_INVALID", "T3 omitted the provider instance identifier.");
  const sameProvider = saved.instanceId === instanceId;
  const models = records(provider.models);
  const wanted =
    settings.model ?? (sameProvider && typeof saved.model === "string" ? saved.model : undefined);
  const matches = wanted
    ? models.filter(
        (model) =>
          model.slug === wanted || (Array.isArray(model.aliases) && model.aliases.includes(wanted)),
      )
    : models.filter((model) => model.isDefault === true);
  if (matches.length !== 1 || typeof matches[0]!.slug !== "string")
    return fail(
      "T3_MODEL_UNAVAILABLE",
      "Select a model advertised by the selected T3 provider with --t3-model, or configure a supported T3 default.",
    );
  const model = matches[0]!;
  const useSaved =
    sameProvider &&
    typeof saved.model === "string" &&
    (saved.model === model.slug ||
      (Array.isArray(model.aliases) && model.aliases.includes(saved.model)));
  const descriptors = records(record(model.capabilities).optionDescriptors);
  const authored = useSaved ? records(saved.options) : [];
  const options: T3Selection["options"] = [];
  const optionSources: Record<string, "authored" | "saved" | "catalog"> = Object.create(null);
  if (authored.some((option) => !descriptors.some((descriptor) => descriptor.id === option.id)))
    return fail(
      "T3_OPTIONS_UNSUPPORTED",
      "T3's saved selection contains options not advertised for this model. Update its defaults before handoff.",
    );
  for (const descriptor of descriptors) {
    if (typeof descriptor.id !== "string")
      return fail("T3_CATALOG_INVALID", "T3 returned an incompatible option catalog.");
    const choices = records(descriptor.options);
    const defaults = choices.filter((choice) => choice.isDefault === true);
    const value =
      ["effort", "reasoningEffort"].includes(descriptor.id as string) &&
      settings.effort !== undefined
        ? settings.effort
        : (authored.find((option) => option.id === descriptor.id)?.value ??
          descriptor.currentValue ??
          (defaults.length === 1 ? defaults[0]!.id : undefined));
    if (value === undefined) continue;
    if (
      descriptor.type === "select"
        ? !choices.some((choice) => choice.id === value)
        : descriptor.type !== "boolean" || typeof value !== "boolean"
    )
      return fail(
        "T3_EFFORT_UNSUPPORTED",
        "The selected model does not support the requested or saved option. Choose a supported --t3-effort or update T3's defaults.",
      );
    options.push({ id: descriptor.id, value: value as string | boolean });
    optionSources[descriptor.id] =
      ["effort", "reasoningEffort"].includes(descriptor.id) && settings.effort !== undefined
        ? "authored"
        : authored.some((o) => o.id === descriptor.id)
          ? "saved"
          : "catalog";
  }
  if (
    settings.effort !== undefined &&
    !descriptors.some((descriptor) =>
      ["effort", "reasoningEffort"].includes(descriptor.id as string),
    )
  )
    return fail("T3_EFFORT_UNSUPPORTED", "The selected model does not advertise reasoning effort.");
  policy.provenance?.({
    provider: settings.provider !== undefined ? "authored" : saved.instanceId ? "saved" : "catalog",
    model:
      settings.model !== undefined
        ? "authored"
        : sameProvider && typeof saved.model === "string"
          ? "saved"
          : "catalog",
    options: optionSources,
  });
  return { instanceId, model: model.slug as string, options };
}

const CLI_MISSING_MESSAGE =
  "Install the matching official T3 CLI (t3) on PATH or in ~/.t3/bin, or select its installed executable with --t3-cli. The desktop alone does not expose supported headless authentication.";

const parseT3CliVersion = (stdout: string): string | undefined =>
  stdout.trim().match(/^(?:t3\s+)?v?(\d+\.\d+\.\d+)$/u)?.[1];

async function bundledT3CliExists(candidate: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (platform !== "win32") await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function bundledT3CliCandidates(
  settings: Pick<T3Settings, "baseDir"> = {},
  dependencies: Pick<T3NativeDependencies, "homeDirectory" | "platform"> = {},
): string[] {
  const platform = dependencies.platform ?? process.platform;
  const binary = platform === "win32" ? "t3.exe" : "t3";
  const candidates: string[] = [];
  const add = (baseDir: string | undefined) => {
    if (!baseDir || !isAbsolute(baseDir)) return;
    const candidate = join(baseDir, "bin", binary);
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };
  add(settings.baseDir ?? nonBlankPath(process.env.T3CODE_HOME));
  add(join(t3HomeDirectory(dependencies), ".t3"));
  return candidates;
}

export async function resolveT3Cli(
  settings: Pick<T3Settings, "baseDir" | "cli">,
  cwd: string,
  dependencies: T3NativeDependencies = {},
  childEnvironment: NodeJS.ProcessEnv = {},
  options: {
    allowBundledFallback?: boolean;
    onResolvedCli?: (cli: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ cli: string; version: string }> {
  const initialCli = settings.cli ?? "t3";
  const allowFallback = options.allowBundledFallback ?? settings.cli === undefined;
  const execOptions = { cwd, env: nativeChildEnvironment(childEnvironment) };
  const run = dependencies.runProcess ?? (dependencies.readiness ? runReadProcess : runProcess);
  const ensureActive = () => {
    if (dependencies.readiness) checkT3Read(dependencies.readiness);
    if (options.signal?.aborted)
      fail("T3_UNREACHABLE", "The T3 CLI check timed out or was cancelled.");
  };
  const probe = (executable: string) => {
    ensureActive();
    if (dependencies.readiness) {
      const combinedSignal =
        options.signal && dependencies.readiness.signal
          ? AbortSignal.any([dependencies.readiness.signal, options.signal])
          : (options.signal ?? dependencies.readiness.signal);
      return runT3Read({ ...dependencies.readiness, signal: combinedSignal }, (signal) =>
        run([executable, "--version"], { ...execOptions, signal }),
      );
    }
    return run([executable, "--version"], { ...execOptions, signal: options.signal });
  };
  const initial = await probe(initialCli);
  ensureActive();
  if (initial.exitCode === 0) {
    const cliVersion = parseT3CliVersion(initial.stdout);
    verifyT3Version(cliVersion);
    return { cli: initialCli, version: cliVersion };
  }
  if (allowFallback && initial.notFound === true) {
    const platform = dependencies.platform ?? process.platform;
    const exists =
      dependencies.pathExists ?? ((candidate: string) => bundledT3CliExists(candidate, platform));
    for (const candidate of bundledT3CliCandidates(settings, dependencies)) {
      ensureActive();
      const found = await exists(candidate);
      ensureActive();
      if (found) {
        options.onResolvedCli?.(candidate);
        const fallback = await probe(candidate);
        ensureActive();
        if (fallback.exitCode !== 0) return fail("T3_CLI_NOT_FOUND", CLI_MISSING_MESSAGE);
        const cliVersion = parseT3CliVersion(fallback.stdout);
        verifyT3Version(cliVersion);
        return { cli: candidate, version: cliVersion };
      }
    }
  }
  return fail("T3_CLI_NOT_FOUND", CLI_MISSING_MESSAGE);
}

export async function readT3CliVersion(
  cli: string,
  cwd: string,
  dependencies: T3NativeDependencies = {},
  childEnvironment: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (
    await resolveT3Cli({ cli }, cwd, dependencies, childEnvironment, {
      allowBundledFallback: false,
    })
  ).version;
}

export async function preflightT3Native(
  cwd: string,
  dependencies: T3NativeDependencies = {},
  settings: T3Settings = {},
  dryRun = false,
): Promise<T3NativeEnvironment> {
  const { cli, version: cliVersion } = await resolveT3Cli(settings, cwd, dependencies);
  const discovered = await discoverT3Environment(settings, dependencies);
  const descriptor = await t3Http(
    discovered.origin,
    undefined,
    dependencies,
  )("/.well-known/t3/environment");
  verifyT3Version(descriptor.serverVersion);
  verifyT3Protocol(descriptor);
  if (cliVersion !== descriptor.serverVersion)
    return fail("T3_VERSION_MISMATCH", versionGuidance(cliVersion, descriptor.serverVersion));
  const environmentId = identifier(descriptor.environmentId);
  if (
    !environmentId ||
    record(descriptor.platform).os !== (process.platform === "win32" ? "windows" : process.platform)
  )
    return fail(
      "T3_ENVIRONMENT_INVALID",
      "T3 is not a verified environment on this repository host.",
    );
  const environment = {
    ...discovered,
    cli,
    environmentId,
    serverVersion: descriptor.serverVersion,
    settings,
    config: {},
  };
  // Preview verifies only read-only local/runtime metadata, never auth state.
  if (dryRun) return environment;
  environment.config = await withT3Session(
    environment,
    cwd,
    dependencies,
    async (request, token) => {
      const { config } = await readT3HandoffState(environment, dependencies, request, token);
      return config;
    },
  );
  return environment;
}

/** Recheck the pinned public identity before either command issues a dispatch session. */
export async function withVerifiedT3Session<T>(
  environment: T3NativeEnvironment,
  cwd: string,
  dependencies: T3NativeDependencies,
  use: (request: ReturnType<typeof t3Http>, token: string) => Promise<T>,
  purpose: "dispatch" | "reconciliation" = "dispatch",
): Promise<T> {
  const descriptor = await t3Http(
    environment.origin,
    undefined,
    dependencies,
  )("/.well-known/t3/environment");
  verifyT3Version(descriptor.serverVersion);
  verifyT3Protocol(descriptor);
  if (
    descriptor.environmentId !== environment.environmentId ||
    descriptor.serverVersion !== environment.serverVersion
  )
    fail("T3_ENVIRONMENT_CHANGED", "The selected T3 environment changed after preflight.");
  const cliVersion = await readT3CliVersion(environment.cli, cwd, dependencies);
  if (cliVersion !== descriptor.serverVersion)
    fail("T3_VERSION_MISMATCH", versionGuidance(cliVersion, descriptor.serverVersion));
  if (purpose === "reconciliation") {
    const result = await withOwnedT3Session(environment, cwd, dependencies, use);
    if (result.cleanup.status !== "verified")
      throw new T3HandoffError(
        "T3_AUTH_CLEANUP_FAILED",
        "Could not verify removal of the temporary T3 reconciliation session.",
        { sessionCleanupFailed: true },
      );
    if (result.use.status !== "succeeded")
      throw result.failure ?? new T3HandoffError("T3_AUTH_FAILED", "T3 reconciliation failed.");
    return result.use.value;
  }
  return withT3Session(environment, cwd, dependencies, use);
}

export async function readT3HandoffState(
  environment: T3NativeEnvironment,
  dependencies: T3NativeDependencies,
  request: ReturnType<typeof t3Http>,
  token: string,
) {
  const session = await request("/api/auth/session");
  if (
    session.authenticated !== true ||
    session.sessionMethod !== "bearer-access-token" ||
    !grantsT3Access(session, true)
  )
    fail("T3_AUTH_FAILED", "The official T3 session lacks handoff capabilities.");
  const config = await (dependencies.getConfig ?? readT3Config)(environment.origin, token, request);
  const methods = record(config.auth).sessionMethods;
  if (!Array.isArray(methods) || !methods.includes("bearer-access-token"))
    fail("T3_AUTH_UNSUPPORTED", "T3 does not advertise bearer session authentication.");
  admitT3Catalog(config);
  const identity = record(config.environment);
  verifyT3Protocol(identity);
  if (
    identity.environmentId !== environment.environmentId ||
    identity.serverVersion !== environment.serverVersion
  )
    fail("T3_ENVIRONMENT_CHANGED", "Authenticated T3 identity differs from discovery.");
  const snapshot = await request("/api/projects");
  const projects = records(snapshot.projects);
  const ids = new Set<string>();
  if (!Array.isArray(snapshot.projects))
    fail("T3_RESPONSE_INVALID", "T3 project list is incompatible.");
  for (const project of projects) {
    const id = identifier(project.id);
    if (
      !id ||
      ids.has(id) ||
      !text(project.workspaceRoot) ||
      !isAbsolute(project.workspaceRoot) ||
      !(project.deletedAt === null || sessionListTimestamp(project.deletedAt))
    )
      return fail("T3_RESPONSE_INVALID", "T3 returned incompatible project identities.");
    ids.add(id);
  }
  return { config, projects };
}
