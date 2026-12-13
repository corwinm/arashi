import {
  app,
  block,
  client,
  destination,
  rexEnv as env,
  rexFixture as fixture,
  source,
} from "../../helpers/rex.ts";
import { expect, test } from "vitest";
import { launchSwitchTarget } from "../../../src/lib/switch-launcher.ts";
import type { SwitchProcessRunner } from "../../../src/lib/switch-launcher.ts";
import { resolve } from "node:path";
import { resolveCreateDefaults } from "../../../src/commands/create.ts";
import { resolveSwitchResolution } from "../../../src/commands/switch.ts";

const candidate = {
  branchName: "feature/auth",
  repoName: "workspace",
  worktreePath: resolve("O'Brien & 雪"),
};
const options = { disposition: "window", rex: true } as const;
test("named Rex defaults and one-shot overrides", () => {
  const input = {
    configMode: "rex",
    managedContextActive: true,
    shellIntegrationActive: true,
  } as const;
  const resolution = (options: Parameters<typeof resolveSwitchResolution>[0]["options"]) =>
    resolveSwitchResolution({ ...input, options }).launch;
  expect(resolution({}).rex).toBe(true);
  expect(resolution({ tmux: true }).tmux).toBe(true);
  expect(resolution({ tab: true }).rex).toBeFalsy();
  expect(resolution({ ignoreConfiguredLauncher: true }).rex).toBeFalsy();
  expect(() => resolution({ cd: true, rex: true })).toThrow();
  expect(() => resolution({ rex: true, tmux: true })).toThrow();
  const config = {
    defaults: { create: { launch: "rex" } },
    repos: {},
    reposDir: "./repos",
    version: "1.0.0",
  } as const;
  expect(resolveCreateDefaults({}, config)).toMatchObject({
    launchMode: "rex",
    shouldLaunch: true,
    shouldSwitch: true,
  });
  expect(resolveCreateDefaults({ tab: true }, config).launchMode).toBe("auto");
  expect(resolveCreateDefaults({ launch: false }, config).shouldLaunch).toBe(false);
  expect(() => resolveCreateDefaults({ rex: true, tmux: true }, config)).toThrow();
});
test("explicit tab overrides nested tmux without app control", async () => {
  const deps = fixture();
  await launchSwitchTarget(candidate, { ...options, disposition: "tab" }, { env, ...deps });
  expect(deps.calls.at(-1)).toContain("window");
  expect(deps.calls.flat()).not.toContain("api");
});
test("deliberate launches use fresh keys, exact cwd and targeted selection", async () => {
  const deps = fixture();
  for (const branch of [candidate, candidate]) {
    await launchSwitchTarget(branch, options, { env, ...deps });
  }
  const requests = (method: string) =>
    deps.calls
      .filter((call) => call.includes("call") && call.includes(method))
      .map((call) => JSON.parse(call.at(-1)!));
  const creates = requests("session.create");
  expect(creates).toHaveLength(2);
  expect(creates[0].idempotency_key).toBeTruthy();
  expect(creates[0].idempotency_key).not.toEqual(creates[1].idempotency_key);
  expect(creates[0].initial_windows[0].layout.block.options.cwd).toBe(candidate.worktreePath);
  expect(requests("client.perform")[0]).toMatchObject({
    action: "session.select",
    args: { session_id: destination },
    client_id: client,
  });
});
test.each([
  { "session.list_blocks": { blocks: [] } },
  { "session.list_blocks": { blocks: [{ block_id: block }] } },
  { "client.list": { clients: [] } },
  { "client.list": { clients: [app, { ...app, info: { kind: "cli" } }] } },
  { "client.inspect": { actions: [], client: app } },
  {
    "client.inspect": {
      actions: [{ name: "session.select" }],
      client: { ...app, info: { kind: "cli" } },
    },
  },
  { "client.list": { clients: [{ ...app, connection_state: "lost" }] } },
])("fails closed before creation %j", async (overrides) => {
  const deps = fixture(overrides);
  await expect(launchSwitchTarget(candidate, options, { env, ...deps })).rejects.toThrow(/Rex/);
  expect(deps.calls.flat()).not.toContain("session.create");
});
test("explicit client cannot contradict owner", async () => {
  const deps = fixture();
  await expect(
    launchSwitchTarget(candidate, options, {
      env: { ...env, REX_CLIENT: `${client.slice(0, -1)}2` },
      ...deps,
    }),
  ).rejects.toThrow(/Rex/);
  expect(deps.calls.flat()).not.toContain("session.create");
});
test.each([
  new Error("Remote Control denied"),
  {},
  { performed_by: "other" },
  { performed_by: client, result: false },
  { performed_by: client, result: { success: false } },
  { performed_by: client, result: { ok: false } },
  { performed_by: client, result: { session_id: source } },
  { performed_by: client, result: { error: "denied" } },
  new Error("timeout"),
])("retains session on unconfirmed selection %j", async (result) => {
  const deps = fixture({ "client.perform": result });
  const launch = launchSwitchTarget(candidate, options, { env, ...deps });
  await expect(launch).rejects.toThrow(destination);
  await expect(launch).rejects.toThrow(/feature\/auth.*select/i);
  expect(deps.calls.filter((c) => c.includes("call") && c.includes("session.create"))).toHaveLength(
    1,
  );
});
test.each([{}, { session_id: source }, new Error("timeout")])(
  "uncertain creation never selects %j",
  async (result) => {
    const deps = fixture({ "session.create": result });
    await expect(launchSwitchTarget(candidate, options, { env, ...deps })).rejects.toThrow(/Rex/);
    const creates = deps.calls.filter((c) => c.includes("call") && c.includes("session.create"));
    expect(creates).toHaveLength(result instanceof Error ? 2 : 1);
    expect(creates[0]).toEqual(creates.at(-1));
    expect(
      deps.calls.some((call) => call.includes("call") && call.includes("client.perform")),
    ).toBe(false);
  },
);

test("requires a server with keyed session creation before launching", async () => {
  const deps = fixture({ "describe session.create": {} });
  await expect(launchSwitchTarget(candidate, options, { env, ...deps })).rejects.toThrow(
    "idempotency_key",
  );
  expect(deps.calls.some((call) => call.includes("call") && call.includes("session.create"))).toBe(
    false,
  );
});
test("selects only an explicit attached app among multiple apps when owner is absent", async () => {
  const deps = fixture({
    "client.list": { clients: [{ ...app, client_id: `${client.slice(0, -1)}2` }, app] },
    "session.list_blocks": { blocks: [{ block_id: block }] },
  });
  await launchSwitchTarget(candidate, options, { ...deps, env: { ...env, REX_CLIENT: client } });
  const performed = deps.calls.filter(
    (call) => call.includes("call") && call.includes("client.perform"),
  );
  expect(performed).toHaveLength(1);
  expect(JSON.parse(performed[0]!.at(-1)!)).toMatchObject({ client_id: client });
});
test("recovers an ambiguous create timeout with one keyed replay and one selection", async () => {
  const deps = fixture();
  const attempts: string[][] = [];
  const runProcess: SwitchProcessRunner = async (command, context) => {
    if (command.includes("call") && command.includes("session.create")) {
      attempts.push(command);
      if (attempts.length === 1) {
        return { exitCode: 1, stderr: "deadline exceeded", stdout: "" };
      }
    }
    return deps.runProcess(command, context);
  };
  await launchSwitchTarget(candidate, options, { env, runProcess });
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  expect(
    deps.calls.filter((call) => call.includes("call") && call.includes("client.perform")),
  ).toHaveLength(1);
});

test("preserves the new session without selecting when the pane changes owners", async () => {
  const second = { ...app, client_id: `${client.slice(0, -1)}2` };
  const before = fixture();
  const after = fixture({
    "client.inspect": { actions: [{ name: "session.select" }], client: second },
    "client.list": { clients: [second] },
    "session.list_blocks": { blocks: [{ block_id: block, owner: second.client_id }] },
  });
  let created = false;
  const runProcess: SwitchProcessRunner = async (command, context) => {
    const runner = created ? after : before;
    if (command.includes("call") && command.includes("session.create")) {
      created = true;
    }
    return runner.runProcess(command, context);
  };
  const launch = launchSwitchTarget(candidate, options, { env, runProcess });
  await expect(launch).rejects.toThrow(destination);
  await expect(launch).rejects.toThrow("owner changed");
  expect(after.calls.flat()).not.toContain("client.perform");
  expect(after.calls.flat()).not.toContain("session.create");
});
