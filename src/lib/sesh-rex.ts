import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import { SwitchCommandError, SwitchCommandErrorCode } from "../types/switch.ts";
import type { SwitchCandidate } from "../core/switch.ts";
import { fullId, request, selectRexSession, verifyRexApp } from "./rex-session.ts";
import type { Context, RexTarget } from "./rex-session.ts";

function fail(message: string): never {
  throw new SwitchCommandError(message, SwitchCommandErrorCode.LAUNCH_FAILED, { launcher: "sesh" });
}

export async function checkSeshBackend(env: Context["env"], tmux: boolean) {
  const root = env.XDG_CONFIG_HOME || (env.HOME && join(env.HOME, ".config"));
  const backend = tmux ? "tmux" : "rex";
  let pin: unknown;
  if (root) {
    const file = join(root, "sesh", "sesh.toml");
    try {
      const config = parse(await readFile(file, "utf8"));
      pin = config.multiplexer;
      if (!tmux && (config.rex as { all_hosts?: boolean })?.all_hosts) {
        fail("sesh requires local Rex sessions. Check rex.all_hosts.");
      }
    } catch (error) {
      if (error instanceof SwitchCommandError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        fail("Cannot verify sesh settings in " + file);
      }
    }
  }
  if (pin && pin !== "auto" && pin !== backend) {
    fail("sesh multiplexer conflicts with " + backend + ". Check sesh.toml.");
  }
  if ((!pin || pin === "auto") && (env.HERDR_ENV || env.HERDR_WORKSPACE_ID || env.HC_TERMINAL_ID)) {
    fail("sesh auto detection would select Herdr. Check the multiplexer setting.");
  }
  if (!tmux && (env.REX_SERVER || env.TMUX)) {
    fail("Cannot verify local Rex routing. Check REX_SERVER and TMUX.");
  }
}

// Read the active terminal's cwd for each local session. Labels are not unique.
const snapshot = `
local list,err=rex.call("session.attach_all",{event_scope="session"})
if err then error(err) end
local paths={}
for _,s in ipairs(list.sessions or {}) do
  local view,err=rex.call("session.view",{session_id=s.session_id})
  if err then error(err) end
  for _,w in ipairs(view.windows or {}) do
    if w.window_id==view.active_window_id and w.focused_block_id then
      local p=rex.call("block.method",{session_id=s.session_id,block_id=w.focused_block_id,method="process",args={}})
      if p and p.foreground and p.foreground.cwd then paths[s.session_id]=p.foreground.cwd end
    end
  end
end
return {paths=paths}`;

export async function listRexPaths(ctx: Context) {
  try {
    const block = ctx.env.REX_BLOCK;
    if (!fullId(block, "block")) {
      throw new Error("Missing full Rex pane ID.");
    }
    const { paths } = await request(ctx, [
      "rex",
      "--autostart=false",
      "do",
      "-s",
      block,
      "-e",
      snapshot,
      "--json",
    ]);
    if (
      !paths ||
      typeof paths !== "object" ||
      Array.isArray(paths) ||
      Object.keys(paths).length === 0 ||
      Object.entries(paths).some(([id, path]) => !fullId(id, "session") || typeof path !== "string")
    ) {
      throw new Error("Missing Rex session paths.");
    }
    return new Map(Object.entries(paths) as [string, string][]);
  } catch (error) {
    fail("Cannot verify local Rex sessions. Check Remote Control. " + String(error));
  }
}

export async function launchSeshRex(candidate: SwitchCandidate, target: RexTarget, ctx: Context) {
  const path = resolve(candidate.worktreePath);
  await checkSeshBackend(ctx.env, false);
  const current = await verifyRexApp(ctx, target.block, target.source, true);
  if (current.client !== target.client) {
    fail("Rex pane owner changed after preflight.");
  }
  const physical = await realpath(path).catch(() => path);
  const before = await listRexPaths(ctx);
  const matches = [...before.keys()].filter(
    (id) => before.get(id) === physical || before.get(id) === path,
  );
  if (matches.length > 1) {
    fail("Multiple local Rex sessions match " + path + ". Select one manually in Rex.");
  }
  const command = ["sesh", "connect", "--background", path];
  let id = matches[0];
  const created = !id;
  if (!id) {
    const result = await ctx.runProcess(command, { cwd: ctx.cwd, env: ctx.env });
    const readAfter = () =>
      listRexPaths(ctx).catch((error) =>
        fail(
          "sesh may have created a session. Check rex ls --json before retrying. " + String(error),
        ),
      );
    let after = await readAfter();
    // A new shell may not report a foreground cwd immediately. Only repeat reads.
    const matching = () =>
      [...after.keys()].filter((key) => after.get(key) === physical || after.get(key) === path);
    for (
      let attempt = 0;
      result.exitCode === 0 && matching().length === 0 && attempt < 4;
      attempt++
    ) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      after = await readAfter();
    }
    const found = matching();
    if (found.length !== 1 || before.has(found[0]!)) {
      fail(
        "Cannot confirm sesh creation for " +
          path +
          ". Check rex ls --json for name collisions or an existing session before retrying. " +
          result.stderr,
      );
    }
    id = found[0]!;
    if (result.exitCode !== 0) {
      fail(
        "Created Rex session " +
          id +
          " but sesh failed. Select it manually in Rex. " +
          result.stderr,
      );
    }
  }
  try {
    await selectRexSession(ctx, target, id, true);
  } catch (error) {
    fail(
      (created ? "Created" : "Found") +
        " Rex session " +
        id +
        " but could not confirm display. Check Remote Control and select it manually or run rex --autostart=false -C " +
        target.client +
        " do session.select session_id=" +
        id +
        ". " +
        String(error),
    );
  }
  return { command, disposition: "window", mode: "sesh" } as const;
}
