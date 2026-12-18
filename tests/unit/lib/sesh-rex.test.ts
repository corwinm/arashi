import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { app, destination, rexEnv, seshEnv, seshFixture, source } from "../../helpers/rex.ts";
import { launchSwitchTarget } from "../../../src/lib/switch-launcher.ts";

const candidate = {
  branchName: "auth",
  repoName: "workspace",
  worktreePath: resolve("/project/auth"),
};
const options = { disposition: "window", sesh: true } as const;

test("rejects explicit sesh tab before probing or launching Rex", async () => {
  const { runProcess, calls } = seshFixture();
  await expect(
    launchSwitchTarget(
      candidate,
      { ...options, disposition: "tab" },
      { platform: "darwin", env: seshEnv, runProcess },
    ),
  ).rejects.toMatchObject({ code: "TAB_DISPOSITION_UNSUPPORTED" });
  expect(calls).toEqual([]);
});

test("nested tmux keeps the older window path without version or Rex probes", async () => {
  const { runProcess, calls } = seshFixture();
  await launchSwitchTarget(candidate, options, { platform: "darwin", env: rexEnv, runProcess });
  expect(calls.map((call) => call[0])).toEqual(["which", "tmux"]);
});

test.each([
  [
    "remote client",
    { "client.list": { clients: [{ ...app, principal: { transport: "tailscale" } }] } },
  ],
  ["stale block", { inspect: { windows: [] } }],
  ["denied Remote Control", { "client.inspect": new Error("Remote Control denied") }],
  ["ambiguous owner", { "session.list_blocks": { blocks: [] } }],
] as const)("fails preflight for %s", async (_, overrides) => {
  const { runProcess, calls } = seshFixture(overrides);
  await expect(
    launchSwitchTarget(candidate, options, { platform: "darwin", env: seshEnv, runProcess }),
  ).rejects.toThrow();
  expect(calls.some((cmd) => cmd.includes("connect"))).toBe(false);
});

test("requires sesh 2.36 before probing Rex", async () => {
  const { calls, runProcess } = seshFixture();
  await expect(
    launchSwitchTarget(candidate, options, {
      platform: "darwin",
      env: seshEnv,
      runProcess: async (cmd, opts) =>
        cmd.includes("--version")
          ? { exitCode: 0, stderr: "", stdout: "sesh version 2.35.0" }
          : runProcess(cmd, opts),
    }),
  ).rejects.toThrow("2.36");
  expect(calls).toEqual([["which", "sesh"]]);
});

test.each([true, false])("only reuses a unique exact path (duplicate %s)", async (duplicate) => {
  const { calls, runProcess } = seshFixture();
  const paths = {
    [source]: duplicate ? candidate.worktreePath : "/other/auth",
    [destination]: candidate.worktreePath,
  };
  const result = launchSwitchTarget(candidate, options, {
    platform: "darwin",
    env: seshEnv,
    runProcess: async (cmd, opts) =>
      cmd.includes("do")
        ? { exitCode: 0, stderr: "", stdout: JSON.stringify({ paths }) }
        : runProcess(cmd, opts),
  });
  if (duplicate) {
    await expect(result).rejects.toThrow("Multiple");
  } else {
    await expect(result).resolves.toMatchObject({ mode: "sesh" });
  }
  expect(calls.some((cmd) => cmd.includes("connect"))).toBe(false);
  expect(
    calls.filter((cmd) => cmd.includes("call") && cmd.includes("client.perform")),
  ).toHaveLength(duplicate ? 0 : 1);
});

test("rejects conflicting pins and multi-host routing", async () => {
  const root = await mkdtemp(join(tmpdir(), "aw-sesh-"));
  try {
    await mkdir(join(root, "sesh"));
    for (const content of ['multiplexer="tmux"', "[rex]\nall_hosts=true"]) {
      await writeFile(join(root, "sesh", "sesh.toml"), content);
      const { calls, runProcess } = seshFixture();
      await expect(
        launchSwitchTarget(candidate, options, {
          platform: "darwin",
          env: { ...seshEnv, XDG_CONFIG_HOME: root },
          runProcess,
        }),
      ).rejects.toThrow(/multiplexer|all_hosts/);
      expect(calls).toEqual([["which", "sesh"]]);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("scopes every Rex snapshot to the invoking pane and never retries creation on failure", async () => {
  const { calls, runProcess } = seshFixture();
  const result = launchSwitchTarget(candidate, options, {
    platform: "darwin",
    env: seshEnv,
    runProcess: async (cmd, opts) => {
      const reply = await runProcess(cmd, opts);
      if (cmd.includes("connect")) return { ...reply, exitCode: 1, stderr: "startup failed" };
      return reply;
    },
  });
  await expect(result).rejects.toThrow("Created Rex session " + destination);
  expect(calls.filter((cmd) => cmd.includes("connect"))).toHaveLength(1);
  const snapshots = calls.filter((cmd) => cmd.includes("do"));
  expect(snapshots.length).toBeGreaterThan(1);
  for (const cmd of snapshots) expect(cmd.slice(3, 5)).toEqual(["-s", seshEnv.REX_BLOCK]);
  expect(calls.some((cmd) => cmd.includes("call") && cmd.includes("client.perform"))).toBe(false);
});

test("does not create a duplicate when a listed Rex session has no readable cwd", async () => {
  const { calls, runProcess } = seshFixture();
  await expect(
    launchSwitchTarget(candidate, options, {
      platform: "darwin",
      env: seshEnv,
      runProcess: async (cmd, opts) =>
        cmd.includes("do")
          ? {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ paths: { [source]: "/other", [destination]: false } }),
            }
          : runProcess(cmd, opts),
    }),
  ).rejects.toThrow("every Rex session directory");
  expect(calls.some((cmd) => cmd.includes("connect"))).toBe(false);
});

test.each([true, false])(
  "rejects a changed directory through selection (reuse %s)",
  async (reuse) => {
    const { calls, runProcess } = seshFixture();
    let selected = false;
    await expect(
      launchSwitchTarget(candidate, options, {
        platform: "darwin",
        env: seshEnv,
        runProcess: async (cmd, opts) => {
          const reply = await runProcess(cmd, opts);
          if (cmd.includes("client.perform") && cmd.includes("call")) selected = true;
          if (cmd.includes("do") && (reuse || selected))
            return {
              ...reply,
              stdout: JSON.stringify({
                paths: {
                  [source]: "/other",
                  [destination]: selected ? "/wrong" : candidate.worktreePath,
                },
              }),
            };
          return reply;
        },
      }),
    ).rejects.toThrow("directory changed");
    expect(calls.filter((cmd) => cmd.includes("connect"))).toHaveLength(reuse ? 0 : 1);
  },
);

test("leaves the server window environment to tmux", async () => {
  const { calls, runProcess } = seshFixture();
  await launchSwitchTarget(candidate, options, {
    platform: "darwin",
    env: { ...rexEnv, HERDR_ENV: "1" },
    runProcess,
  });
  expect(calls.map((cmd) => cmd[0])).toEqual(["which", "tmux"]);
});
