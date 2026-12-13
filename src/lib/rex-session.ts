import { SwitchCommandError, SwitchCommandErrorCode } from "../types/switch.ts";
import type { SwitchProcessRunOptions, SwitchProcessRunner } from "./switch-launcher.ts";
import type { SwitchCandidate } from "../core/switch.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

export interface RexTarget {
  block: string;
  client: string;
  source: string;
}
type Context = SwitchProcessRunOptions & { runProcess: SwitchProcessRunner };
const api = ["rex", "--autostart=false", "api", "call"];

function fail(message: string): never {
  throw new SwitchCommandError(message, SwitchCommandErrorCode.LAUNCH_FAILED, { launcher: "rex" });
}
function fullId(value: unknown, kind: string): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(`${kind}:`) &&
    /^[a-z]+:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
  );
}

async function request(ctx: Context, command: string[]): Promise<Record<string, unknown>> {
  const result = await ctx.runProcess(command, { cwd: ctx.cwd, env: ctx.env });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || "Rex request failed");
  }
  const data: unknown = JSON.parse(result.stdout);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid Rex response");
  }
  return data as Record<string, unknown>;
}

export async function preflightRexSession(
  ctx: Context,
  block: string,
  source: unknown,
): Promise<RexTarget> {
  const target = await verifyRexApp(ctx, block, source);
  // Do not risk a duplicate launch on servers without keyed creation.
  try {
    const description = await request(ctx, [
      "rex",
      "--autostart=false",
      "api",
      "describe",
      "session.create",
      "--json",
    ]);
    const schema = description.input_schema as { properties?: Record<string, unknown> } | undefined;
    if (!schema?.properties?.idempotency_key || !schema.properties.initial_windows) {
      throw new Error("Missing keyed session.create support.");
    }
  } catch (error) {
    fail(
      `Rex must support session.create with idempotency_key and initial_windows. ${String(error)}`,
    );
  }
  return target;
}

export async function verifyRexApp(
  ctx: Context,
  block: string,
  source: unknown,
): Promise<RexTarget> {
  if (!fullId(source, "session")) {
    fail("Cannot identify the source Rex session.");
  }
  try {
    const { blocks } = await request(ctx, [...api, "-s", source, "session.list_blocks"]);
    const matches = Array.isArray(blocks) ? blocks.filter((pane) => pane?.block_id === block) : [];
    if (matches.length !== 1) {
      fail("Cannot verify the invoking Rex block.");
    }
    const [{ owner }] = matches;
    const client = ctx.env.REX_CLIENT || owner;
    if (!fullId(client, "client") || (owner !== undefined && owner !== null && client !== owner)) {
      fail("Cannot identify the invoking Rex app. Check the pane owner and full REX_CLIENT ID.");
    }
    const { clients } = await request(ctx, [...api, "-s", source, "client.list"]);
    if (
      !Array.isArray(clients) ||
      clients.filter(
        (entry) =>
          entry?.client_id === client &&
          entry.info?.kind === "app" &&
          entry.connection_state !== "lost",
      ).length !== 1
    ) {
      fail("The invoking Rex app is not connected to this session.");
    }
    const inspection = await request(ctx, [
      ...api,
      "client.inspect",
      JSON.stringify({ client_id: client }),
    ]);
    const app = inspection.client as
      | { client_id?: unknown; session_ids?: unknown; connection_state?: unknown }
      | undefined;
    if (
      app?.client_id !== client ||
      app.connection_state === "lost" ||
      !Array.isArray(app.session_ids) ||
      !app.session_ids.includes(source) ||
      !Array.isArray(inspection.actions) ||
      !inspection.actions.some((action) => action?.name === "session.select")
    ) {
      fail("The attached Rex app must support session.select.");
    }
    return { block, client, source };
  } catch (error) {
    if (error instanceof SwitchCommandError) {
      throw error;
    }
    fail(`Cannot verify the invoking Rex app: ${String(error)}`);
  }
}

async function createSession(
  ctx: Context,
  command: string[],
  label: string,
): Promise<Record<string, unknown>> {
  // Replay an ambiguous transport timeout once with the same short-lived key.
  try {
    return await request(ctx, command).catch((error: unknown) => {
      if (
        error instanceof SyntaxError ||
        !/timeout|timed out|deadline exceeded/i.test(String(error))
      ) {
        throw error;
      }
      return request(ctx, command);
    });
  } catch (error) {
    fail(
      `Cannot confirm Rex session creation for "${label}". Check Rex sessions before retrying. ${String(error)}`,
    );
  }
}

export async function launchRexSession(
  candidate: SwitchCandidate,
  target: RexTarget,
  ctx: Context,
) {
  const cwd = resolve(candidate.worktreePath);
  const label = [...candidate.branchName].slice(0, 128).join("");
  const payload = {
    idempotency_key: randomUUID(),
    initial_windows: [
      { layout: { block: { flavor: "com.superlogical.terminal.shell", options: { cwd } } } },
    ],
    label,
  };
  const command = [...api, "session.create", JSON.stringify(payload)];
  const created = await createSession(ctx, command, label);
  const id = created.session_id;
  if (!fullId(id, "session") || id === target.source) {
    fail(`Cannot confirm Rex session creation for "${label}". Check Rex sessions before retrying.`);
  }
  try {
    const windows = created.initial_windows;
    const first = Array.isArray(windows) && windows.length === 1 ? windows[0] : null;
    if (
      !fullId(first?.window_id, "window") ||
      !Array.isArray(first.block_ids) ||
      first.block_ids.length !== 1 ||
      !fullId(first.block_ids[0], "block") ||
      first.block_ids[0] === target.block
    ) {
      throw new Error("Invalid initial Rex window.");
    }
    const current = await verifyRexApp(ctx, target.block, target.source);
    if (current.client !== target.client) {
      throw new Error("Rex pane owner changed.");
    }
    const reply = await request(ctx, [
      ...api,
      "client.perform",
      JSON.stringify({
        action: "session.select",
        args: { session_id: id },
        client_id: target.client,
      }),
    ]);
    if (reply.performed_by !== target.client || reply.result === false || reply.error) {
      throw new Error("Missing Rex app acknowledgement.");
    }
  } catch (error) {
    fail(
      `Created Rex session "${label}" (${id}), but could not confirm selection. ${String(error)} Select it manually in Rex or retry selection only: rex --autostart=false -C ${target.client} do session.select session_id=${id}`,
    );
  }
  return { command, disposition: "window", mode: "rex" } as const;
}
