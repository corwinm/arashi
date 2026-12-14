import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { T3HandoffResult } from "./t3-handoff.ts";
import { identifier } from "./t3-native.ts";

// T3 hostedThreadLink escapes punctuation even when URL-safe.
const segment = (id: string) => encodeURIComponent(id).replaceAll(".", "%2E");
export async function navigation(
  result: T3HandoffResult,
  reveal: boolean,
  open = async (url: string) => {
    const [program, ...args] =
      process.platform === "darwin"
        ? ["open", url]
        : process.platform === "win32"
          ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
          : ["xdg-open", url];
    await promisify(execFile)(program!, args, { timeout: 5000 });
  },
) {
  const ids = result.native;
  if (ids?.phase !== "accepted" || !identifier(ids.environmentId) || !identifier(ids.threadId))
    return { url: null, reveal: "unavailable" };
  const url =
    "https://app.t3.codes/threads/" + segment(ids.environmentId) + "/" + segment(ids.threadId);
  if (!reveal) return { url, reveal: "skipped" };
  try {
    await open(url);
    return { url, reveal: "requested" };
  } catch {
    return { url, reveal: "failed" };
  }
}
