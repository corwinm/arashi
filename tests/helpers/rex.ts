import type { SwitchProcessRunner } from "../../src/lib/switch-launcher.ts";

const suffix = "00000000-0000-4000-8000-000000000001";
export const block = `block:${suffix}`;
export const client = `client:${suffix}`;
export const source = `session:${suffix}`;
export const destination = `session:${suffix.slice(0, -1)}2`;
export const rexEnv = { REX_BLOCK: block, TMUX: "nested" };
export const app = { client_id: client, info: { kind: "app" }, session_ids: [source] };
export function rexFixture(overrides: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  const responses: Record<string, unknown> = {
    "client.inspect": { actions: [{ name: "session.select" }], client: app },
    "client.list": {
      clients: [
        app,
        { ...app, client_id: `client:${suffix.slice(0, -1)}3`, info: { kind: "cli" } },
      ],
    },
    "client.perform": { performed_by: client },
    "describe client.perform": {
      input_schema: { properties: { action: {}, args: {}, client_id: {} } },
      output_schema: { properties: { performed_by: {} } },
    },
    "describe session.create": {
      input_schema: { properties: { idempotency_key: {}, initial_windows: {}, label: {} } },
      output_schema: { properties: { initial_windows: {}, session_id: {} } },
    },
    inspect: { session_id: source, windows: [{ layers: [{ blocks: [{ block_id: block }] }] }] },
    "session.create": {
      initial_windows: [
        { block_ids: [`block:${suffix.slice(0, -1)}2`], window_id: `window:${suffix}` },
      ],
      session_id: destination,
    },
    "session.list_blocks": { blocks: [{ block_id: block, owner: client }] },
    window: { window_id: "tab" },
    ...overrides,
  };
  const runProcess: SwitchProcessRunner = async (command) => {
    calls.push(command);
    const method = command.includes("describe")
      ? `describe ${command[4]}`
      : command.find((arg) => arg in responses);
    const value = method ? responses[method] : {};
    if (value instanceof Error) {
      return { exitCode: 1, stderr: value.message, stdout: "" };
    }
    return { exitCode: 0, stderr: "", stdout: JSON.stringify(value) };
  };
  return { calls, runProcess };
}

export const seshEnv = { REX_BLOCK: block, TERM_PROGRAM: "rex" };
export function seshFixture(overrides: Record<string, unknown> = {}) {
  const fixture = rexFixture({
    "client.list": { clients: [{ ...app, principal: { transport: "unix" } }] },
    ...overrides,
  });
  let cwd: string | undefined;
  const runProcess: SwitchProcessRunner = async (command, options) => {
    const result = await fixture.runProcess(command, options);
    if (command.includes("--version")) return { ...result, stdout: "sesh version 2.36.0" };
    if (command.includes("connect")) cwd = command.at(-1);
    if (command.includes("do"))
      return {
        ...result,
        stdout: JSON.stringify({
          paths: {
            [source]: "/other/feature-switch-command",
            ...(cwd ? { [destination]: cwd } : {}),
          },
        }),
      };
    return result;
  };
  return { calls: fixture.calls, runProcess };
}
