import { expect, test } from "vitest";
import { resolve } from "node:path";
import { launchSwitchTarget } from "../../../src/lib/switch-launcher.ts";
import { resolveSwitchResolution } from "../../../src/commands/switch.ts";

const candidate = {
  branchName: "feature",
  repoName: "workspace",
  worktreePath: resolve("O'Brien & 雪"),
};
const selection = (options: Parameters<typeof resolveSwitchResolution>[0]["options"]) =>
  resolveSwitchResolution({
    configMode: "t3",
    managedContextActive: true,
    shellIntegrationActive: true,
    options,
  });
test("T3 desktop defaults yield to explicit overrides", () => {
  expect(selection({}).launch.t3App).toBe(true);
  expect(selection({ tab: true }).launch.t3App).toBeFalsy();
  expect(selection({ ignoreConfiguredLauncher: true }).launch.t3App).toBeFalsy();
  expect(selection({ rex: true }).launch.rex).toBe(true);
  expect(selection({ cd: true }).behavior.mode).toBe("cd");
});
test.each([true, false])(
  "opens a project without sending a task (PATH available: %s)",
  async (available) => {
    const commands: string[][] = [];
    const result = await launchSwitchTarget(candidate, selection({}).launch, {
      platform: "darwin",
      env: { HOME: "/home/me", ARASHI_DIRECTIVE_FILE: "secret" },
      pathExists: async (path) => path === resolve("/home/me/.t3/bin/t3"),
      runProcess: async (command, { env }) => {
        expect(env.ARASHI_DIRECTIVE_FILE).toBeUndefined();
        commands.push([...command]);
        return {
          exitCode: command[0] === "which" && !available ? 1 : 0,
          stdout: "relative bin/t3\n",
          stderr: "",
        };
      },
    });
    expect(result.mode).toBe("t3");
    expect(commands).toEqual([
      ["which", "t3"],
      [
        available ? resolve("relative bin/t3") : resolve("/home/me/.t3/bin/t3"),
        "app",
        candidate.worktreePath,
      ],
    ]);
  },
);

test("missing T3 fails before launching a fallback terminal", async () => {
  const commands: string[][] = [];
  await expect(
    launchSwitchTarget(candidate, selection({}).launch, {
      env: {},
      platform: "darwin",
      pathExists: async () => false,
      runProcess: async (command) => {
        commands.push([...command]);
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/Install T3 Code/);
  expect(commands).toEqual([["which", "t3"]]);
});

test("reports desktop errors without trying a task handoff", async () => {
  await expect(
    launchSwitchTarget(candidate, selection({}).launch, {
      env: {},
      platform: "darwin",
      runProcess: async ([command]) =>
        command === "which"
          ? { exitCode: 0, stdout: "/bin/t3", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "T3 Code is offline" },
    }),
  ).rejects.toThrow(/T3 Code is offline/);
});
