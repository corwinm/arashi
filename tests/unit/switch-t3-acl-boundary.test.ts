import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
const calls = vi.hoisted(
  () =>
    [] as {
      command: string;
      args: string[];
      options: { env?: NodeJS.ProcessEnv };
      op?: "set" | "probe" | "reparse";
      targetPath?: string;
    }[],
);
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const actual = promisify(original.execFile);
  const replacement = Object.assign(original.execFile.bind(null), {
    [promisify.custom]: async (
      command: string,
      args: string[],
      options: Record<string, unknown>,
    ) => {
      if (command !== "powershell.exe") {
        return actual(command, args, options);
      }
      const env = (options as { env?: NodeJS.ProcessEnv }).env;
      const script = Buffer.from(args[4]!, "base64").toString("utf16le");
      calls.push({
        args,
        command,
        options: options as { env?: NodeJS.ProcessEnv },
        op: script.includes("SetOwner(") ? "set" : "probe",
        targetPath: env?.ARASHI_T3_RECEIPT_PATH,
      });
      return {
        stderr: "",
        stdout: JSON.stringify({
          owner: "fixture-owner",
          currentUser: "fixture-owner",
          protected: true,
          reparse: false,
          access: [{ identity: "fixture-owner", type: "Allow" }],
        }),
      };
    },
  });
  const spawnReplacement = (
    command: string,
    args: readonly string[] = [],
    options: Record<string, unknown> = {},
  ) => {
    if (command !== "powershell.exe") {
      return original.spawn(command, args, options);
    }
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: null,
      exitCode: null as number | null,
      killed: false,
      unref: () => child,
      kill: () => {
        child.killed = true;
        child.exitCode = 0;
        child.emit("exit", 0, null);
        return true;
      },
    });
    let buffer = "";
    child.stdin.on("data", (chunk: Buffer | string) => {
      buffer += String(chunk);
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line) as {
            id: number;
            op: "set" | "probe" | "reparse";
            path: string;
          };
          calls.push({
            args: [...args],
            command,
            options: options as { env?: NodeJS.ProcessEnv },
            op: req.op,
            targetPath: req.path,
          });
          child.stdout.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              owner: "fixture-owner",
              currentUser: "fixture-owner",
              protected: true,
              reparse: false,
              access: [{ identity: "fixture-owner", type: "Allow" }],
            })}\n`,
          );
        }
        idx = buffer.indexOf("\n");
      }
    });
    return child;
  };
  return { ...original, execFile: replacement, spawn: spawnReplacement };
});
import { dispatchT3Handoff } from "../../src/lib/t3-handoff.ts";
import { closeWindowsAclWorker } from "../../src/lib/t3-lock.ts";
import { switchFixture } from "../helpers/switch-t3-intent.ts";
const roots: string[] = [];
const directive = process.env.ARASHI_DIRECTIVE_FILE;
beforeEach(() => {
  calls.length = 0;
  process.env.ARASHI_DIRECTIVE_FILE = "DIRECTIVE-CANARY";
});
afterEach(async () => {
  closeWindowsAclWorker();
  if (directive === undefined) {
    delete process.env.ARASHI_DIRECTIVE_FILE;
  } else {
    process.env.ARASHI_DIRECTIVE_FILE = directive;
  }
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});
test.each(["directory", "lock", "temporary"])(
  "A17 A25 simulated Windows actual ACL child $0 strips directive",
  async (kind) => {
    const f = await switchFixture(roots, { realWindowsAcl: true });
    delete f.input.switch;
    f.dependencies.platform = "win32";
    const result = await dispatchT3Handoff(f.input);
    expect(result.status).toBe("succeeded");
    const matching = calls
      .filter((call) => call.op === "set")
      .filter((call) =>
        kind === "lock"
          ? call.targetPath?.endsWith(".lock")
          : kind === "temporary"
            ? call.targetPath?.endsWith(".tmp")
            : !call.targetPath?.endsWith(".lock") && !call.targetPath?.endsWith(".tmp"),
      );
    expect(matching.length).toBeGreaterThan(0);
    for (const call of matching) {
      expect(call.options.env).not.toHaveProperty("ARASHI_DIRECTIVE_FILE");
      expect(call.args.slice(0, 4)).toEqual([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
      ]);
      const script = Buffer.from(call.args[4]!, "base64").toString("utf16le");
      expect(script).toContain("SetAccessRuleProtection($true, $false)");
      expect(script).toContain("SetOwner(");
      expect(call.args.join(" ")).not.toContain(f.input.workspacePath);
    }
  },
);
