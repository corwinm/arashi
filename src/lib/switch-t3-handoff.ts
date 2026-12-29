import { launchT3Task } from "./t3-launch.ts";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { exec } from "./git.ts";
import { T3HandoffError } from "./t3-error.ts";
import {
  acquireReceiptLock,
  assertAdmissionSnapshotUnchanged,
  parseReceiptBytes,
  persistReceipt,
  readReceipt,
  secureReceiptDirectory,
  standaloneCheckoutKey,
  t3ReceiptPath,
} from "./t3-handoff.ts";
import type {
  T3AdmissionSnapshot,
  T3HandoffDependencies,
  T3HandoffReceipt,
  T3HandoffRequest,
  T3HandoffResult,
} from "./t3-handoff.ts";
import {
  assertSafePlainEntry,
  incrementCheckoutGeneration,
  inspectLockState,
  MAX_RECEIPT_PARSE_BYTES,
  readCheckoutGeneration,
  readPlainFileBounded,
  validateSidecarDirectoriesIfPresent,
} from "./t3-lock.ts";
import { identifier, receiptOptionId, record, withVerifiedT3Session } from "./t3-native.ts";
import type { T3NativeEnvironment } from "./t3-native.ts";
import { randomUUID } from "node:crypto";
import { validateT3Settings, type T3Settings } from "./t3-settings.ts";

export interface SwitchGitIdentity {
  commonDirectory: string;
  gitDirectory: string;
  device: string;
  inode: string;
}
export interface SwitchT3Descriptor {
  command: "switch";
  intentId: string;
  explicitSettings: Record<string, string>;
  provenance: Record<string, string>;
  selectedGitIdentity: SwitchGitIdentity;
  repository: string;
}
interface SwitchReceipt extends T3HandoffReceipt {
  version: 3;
  command: "switch";
  intentId: string;
  selectedGitIdentity: SwitchGitIdentity;
  repository: string;
  preparation: {
    project: "not-attempted" | "requesting" | "confirmed";
    thread: "not-attempted" | "requesting" | "confirmed";
  };
  pinnedSettings: T3Settings;
  requestedSettings: Record<string, string>;
  provenance: Record<string, string>;
}
interface Input {
  branch: string;
  environment: T3NativeEnvironment;
  dryRun: boolean;
  request: T3HandoffRequest;
  workspacePath: string;
  dependencies?: T3HandoffDependencies;
  switch: SwitchT3Descriptor;
  expectedSnapshot?: T3AdmissionSnapshot;
}
const failure = (code: string, message: string, result?: T3HandoffResult): never => {
  throw new T3HandoffError(code, message, {}, result);
};
export function validateSwitchT3Intent(intent: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(intent)) {
    failure(
      "T3_INTENT_INVALID",
      "T3 intent must be 1–64 ASCII letters, numbers, dots, underscores or hyphens, starting with a letter or number.",
    );
  }
}
const key = (intent: string) => "i-" + Buffer.from(intent, "utf8").toString("hex");
export async function switchGitIdentity(path: string): Promise<SwitchGitIdentity> {
  const physical = await realpath(path);
  const metadata = await stat(physical, { bigint: true });
  const common = (await exec(["rev-parse", "--git-common-dir"], physical)).stdout.trim();
  const git = (await exec(["rev-parse", "--absolute-git-dir"], physical)).stdout.trim();
  const top = (await exec(["rev-parse", "--show-toplevel"], physical)).stdout.trim();
  if ((await realpath(top)) !== physical) {
    failure("T3_WORKSPACE_UNVERIFIED", "Select the registered checkout root with --path.");
  }
  return {
    commonDirectory: await realpath(resolve(physical, common)),
    device: String(metadata.dev),
    gitDirectory: await realpath(git),
    inode: String(metadata.ino),
  };
}
const sameIdentity = (left: SwitchGitIdentity, right: SwitchGitIdentity) =>
  ["commonDirectory", "gitDirectory", "device", "inode"].every(
    (field) => left[field as keyof SwitchGitIdentity] === right[field as keyof SwitchGitIdentity],
  );
export async function revalidateSwitchGitIdentity(
  path: string,
  expected: SwitchGitIdentity,
  selectedBranch: string,
): Promise<void> {
  try {
    // Match the selected symbolic branch, not its tip: working edits and commits
    // on that branch remain allowed. Detached HEAD is not the selected branch.
    const current = await switchGitIdentity(path);
    const head = (await exec(["symbolic-ref", "--quiet", "HEAD"], path)).stdout.trim();
    if (!sameIdentity(current, expected) || head !== `refs/heads/${selectedBranch}`) {
      failure(
        "T3_WORKSPACE_CHANGED",
        "The selected checkout was replaced or changed. Select it again before handoff.",
      );
    }
  } catch (error) {
    if (error instanceof T3HandoffError) {
      throw error;
    }
    failure(
      "T3_WORKSPACE_CHANGED",
      "The selected checkout is unavailable or no longer has its selected Git identity.",
    );
  }
}
async function metadata(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}
async function plain(
  path: string,
  directory: boolean,
  ownerOnly = false,
  dependencies: T3HandoffDependencies = {},
) {
  const checked = await assertSafePlainEntry(
    path,
    directory ? "directory" : "file",
    ownerOnly,
    dependencies,
  );
  return checked.exists;
}
export async function validateReceiptRoot(createPath: string, dependencies: T3HandoffDependencies) {
  await validateSidecarDirectoriesIfPresent(createPath, dependencies);
  const root = dirname(createPath);
  if (!(await plain(root, true, true, dependencies))) {
    return;
  }
  for (const name of await readdir(root)) {
    const path = join(root, name);
    if (/^[a-f0-9]{64}\.switch$/u.test(name)) {
      await plain(path, true, true, dependencies);
      continue;
    }
    if (/^[a-f0-9]{64}\.json(?:\.lock)?$/u.test(name)) {
      await plain(path, false, false, dependencies);
      continue;
    }
    failure(
      "T3_RECEIPT_UNSAFE",
      "Unknown receipt-root entry or unassignable temporary file. Back up and reconcile storage before retrying; no temporary file was promoted or deleted.",
    );
  }
}
const validateRoot = validateReceiptRoot;
const nativeFields = (value: unknown) => {
  const v = record(value);
  return (
    ["environmentId", "projectId", "threadId", "messageId"].every((field) =>
      Boolean(identifier(v[field])),
    ) &&
    typeof v.phase === "string" &&
    ["preparing", "submitting", "accepted"].includes(v.phase)
  );
};
function projectReceipt(receipt: SwitchReceipt): SwitchReceipt {
  // Explicit projection: unknown receipt extensions never reach output or a subsequent save.
  const selection = receipt.selection
    ? {
        instanceId: receipt.selection.instanceId,
        model: receipt.selection.model,
        options: receipt.selection.options.map((option) => ({
          id: option.id,
          value: option.value,
        })),
      }
    : undefined;
  return {
    version: 3,
    command: "switch",
    intentId: receipt.intentId,
    selectedGitIdentity: {
      commonDirectory: receipt.selectedGitIdentity.commonDirectory,
      gitDirectory: receipt.selectedGitIdentity.gitDirectory,
      device: receipt.selectedGitIdentity.device,
      inode: receipt.selectedGitIdentity.inode,
    },
    repository: receipt.repository,
    branch: receipt.branch,
    createdAt: receipt.createdAt,
    updatedAt: receipt.updatedAt,
    status: receipt.status,
    adapter: "native",
    adapterVersion: receipt.adapterVersion,
    workspacePath: receipt.workspacePath,
    permission: receipt.permission,
    promptDigest: receipt.promptDigest,
    environment: { id: receipt.environment.id, serverVersion: receipt.environment.serverVersion },
    project: { created: receipt.project.created, id: receipt.project.id, title: null },
    thread: { id: receipt.thread.id, title: null },
    native: {
      environmentId: receipt.native!.environmentId,
      projectId: receipt.native!.projectId,
      threadId: receipt.native!.threadId,
      messageId: receipt.native!.messageId,
      phase: receipt.native!.phase,
    },
    ...(selection ? { selection } : {}),
    dispatch: { status: receipt.dispatch.status },
    ui: { exactThread: false, kind: "none", mode: "none", status: "skipped" },
    receiptPath: receipt.receiptPath,
    retry: {
      guidance:
        receipt.adapterVersion === "1"
          ? "Reconcile this legacy T3 receipt manually. Automatic retry is blocked."
          : receipt.status === "succeeded"
            ? "Task accepted. Manually select the reported project/thread in the connected T3 client; no host UI opened."
            : "Reconcile saved project/thread/message IDs in the original environment. Retry this exact path and intent with the same prompt; never choose a new intent to bypass uncertainty.",
      safe: false,
    },
    preparation: { project: receipt.preparation.project, thread: receipt.preparation.thread },
    pinnedSettings: { ...receipt.pinnedSettings },
    requestedSettings: { ...receipt.requestedSettings },
    provenance: { ...receipt.provenance },
    ...(receipt.error
      ? {
          error: {
            code: "T3_PREVIOUS_HANDOFF_FAILED",
            message: "Reconcile the previous handoff using its saved identifiers.",
          },
        }
      : {}),
  };
}
const strings = (entries: unknown, keys: string[], allowed?: string[]) => {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return false;
  return Object.entries(entries).every(
    ([name, content]) =>
      keys.includes(name) &&
      typeof content === "string" &&
      Boolean(content.trim()) &&
      (!allowed || allowed.includes(content)) &&
      !/\p{Cc}/u.test(content),
  );
};

function validSavedIdentity(value: unknown) {
  const saved = record(value);
  return (
    [saved.commonDirectory, saved.gitDirectory].every(
      (path) => typeof path === "string" && isAbsolute(path) && !path.includes("\0"),
    ) && [saved.device, saved.inode].every((n) => typeof n === "string" && /^-?\d+$/u.test(n))
  );
}
export function parseAndValidateSwitchReceiptBytes(
  bytes: Buffer,
  options: {
    path: string;
    fileName: string;
    workspace: string;
    identity: SwitchGitIdentity;
    mode: "admission" | "inspection";
  },
): SwitchReceipt {
  const { path, fileName: name, workspace, identity, mode } = options;
  let value: SwitchReceipt;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    failure(
      "T3_RECEIPT_INVALID",
      "Switch receipt is unreadable or corrupt; preserve and reconcile it.",
    );
  }
  const native = record(value!.native),
    preparation = record(value!.preparation);
  if (
    value!.version !== 3 ||
    value!.command !== "switch" ||
    typeof value!.intentId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value!.intentId) ||
    name !== key(value!.intentId) + ".json" ||
    value!.receiptPath !== path ||
    value!.workspacePath !== workspace ||
    !validSavedIdentity(value!.selectedGitIdentity) ||
    (mode === "admission" && !sameIdentity(value!.selectedGitIdentity, identity)) ||
    !["1", "2"].includes(value!.adapterVersion!) ||
    !nativeFields(native) ||
    typeof preparation.project !== "string" ||
    !["not-attempted", "requesting", "confirmed"].includes(preparation.project) ||
    typeof preparation.thread !== "string" ||
    !["not-attempted", "requesting", "confirmed"].includes(preparation.thread) ||
    !["dispatching", "succeeded", "failed", "indeterminate"].includes(value!.status) ||
    !["approval-required", "auto-accept-edits", "full-access"].includes(value!.permission) ||
    typeof value!.promptDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value!.promptDigest) ||
    !value!.environment ||
    !value!.project ||
    !value!.thread ||
    !value!.dispatch ||
    !["dispatching", "succeeded", "failed", "indeterminate"].includes(value!.dispatch.status) ||
    typeof value!.environment.serverVersion !== "string" ||
    typeof value!.createdAt !== "string" ||
    typeof value!.updatedAt !== "string" ||
    !value!.pinnedSettings ||
    !value!.requestedSettings ||
    !value!.provenance ||
    typeof value!.branch !== "string" ||
    typeof value!.repository !== "string"
  ) {
    failure(
      "T3_RECEIPT_INVALID",
      "Switch receipt literal, key, schema or checkout identity does not match. Preserve and reconcile it before retrying.",
    );
  }
  if (
    value!.selection &&
    (!identifier(value!.selection.instanceId) ||
      !(
        typeof value!.selection.model === "string" &&
        value!.selection.model.trim() &&
        !/\p{Cc}/u.test(value!.selection.model)
      ) ||
      !Array.isArray(value!.selection.options) ||
      !value!.selection.options.every(
        (option) =>
          option &&
          receiptOptionId(option.id) &&
          (typeof option.value === "string" ||
            typeof option.value === "boolean" ||
            (typeof option.value === "number" && Number.isFinite(option.value))),
      ))
  ) {
    failure("T3_RECEIPT_INVALID", "Switch receipt selection is invalid.");
  }
  try {
    validateT3Settings(value!.pinnedSettings, "Saved T3 settings");
  } catch {
    failure(
      "T3_RECEIPT_INVALID",
      "Saved T3 settings have an invalid schema. Preserve and reconcile the receipt.",
    );
  }
  if (
    !strings(value!.requestedSettings, [
      "baseDir",
      "cli",
      "provider",
      "model",
      "effort",
      "permission",
    ]) ||
    !strings(
      value!.provenance,
      ["baseDir", "cli", "provider", "model", "effort"],
      ["cli", "workspace", "user", "native"],
    )
  )
    failure(
      "T3_RECEIPT_INVALID",
      "Saved setting provenance has an invalid schema. Preserve and reconcile the receipt.",
    );
  if (
    value!.environment.id !== value!.native!.environmentId ||
    (value!.project.id !== null && value!.project.id !== value!.native!.projectId) ||
    (value!.thread.id !== null && value!.thread.id !== value!.native!.threadId)
  )
    failure(
      "T3_RECEIPT_INVALID",
      "Saved identifiers have conflicting evidence. Preserve and reconcile the receipt.",
    );
  const progressed = native.phase === "submitting" || native.phase === "accepted";
  const success =
    value!.status === "succeeded" ||
    value!.dispatch.status === "succeeded" ||
    native.phase === "accepted";
  if (
    (value!.adapterVersion === "2" &&
      ((native.phase === "preparing" && preparation.thread !== "not-attempted") ||
        (native.phase === "submitting" && preparation.thread !== "requesting"))) ||
    (value!.project.created !== null && typeof value!.project.created !== "boolean") ||
    (preparation.project === "confirmed" && value!.project.id !== native.projectId) ||
    (preparation.project !== "confirmed" && value!.project.id !== null) ||
    (preparation.thread !== "not-attempted" && preparation.project !== "confirmed") ||
    (preparation.thread === "confirmed" && value!.thread.id !== native.threadId) ||
    (preparation.thread !== "confirmed" && value!.thread.id !== null) ||
    (progressed &&
      (preparation.project !== "confirmed" ||
        (preparation.thread !== "confirmed" &&
          !(
            value!.adapterVersion === "2" &&
            native.phase === "submitting" &&
            preparation.thread === "requesting"
          )) ||
        !value!.selection)) ||
    (success &&
      !(
        value!.status === "succeeded" &&
        value!.dispatch.status === "succeeded" &&
        native.phase === "accepted"
      )) ||
    ((value!.status === "indeterminate" || value!.dispatch.status === "indeterminate") &&
      !(
        value!.status === "indeterminate" &&
        value!.dispatch.status === "indeterminate" &&
        (native.phase === "submitting" || preparation.project === "requesting")
      ))
  ) {
    failure(
      "T3_RECEIPT_INVALID",
      "Saved preparation and dispatch evidence is contradictory. Preserve and reconcile the receipt.",
    );
  }
  return projectReceipt(value!);
}

interface SwitchReceiptWithDigest {
  receipt: SwitchReceipt;
  digest: string;
}

async function switchReceiptsWithDigests(
  workspace: string,
  createPath: string,
  identity: SwitchGitIdentity,
  dependencies: T3HandoffDependencies,
  mode: "admission" | "inspection" = "admission",
  skipFileName?: string,
): Promise<SwitchReceiptWithDigest[]> {
  const directory = createPath.slice(0, -5) + ".switch";
  if (!(await plain(directory, true, true, dependencies))) {
    return [];
  }
  const results: SwitchReceiptWithDigest[] = [];
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    if (
      !/^i-(?:[a-f0-9]{2})+\.json$/u.test(name) ||
      !(await plain(path, false, true, dependencies))
    ) {
      failure(
        "T3_RECEIPT_UNSAFE",
        "Unknown or unsafe switch receipt entry. Preserve storage and reconcile before retrying.",
      );
    }
    if (skipFileName && name === skipFileName) {
      continue;
    }
    const file = await readPlainFileBounded(path, MAX_RECEIPT_PARSE_BYTES, true, dependencies);
    if (!file || file.oversized || !file.bytes) {
      throw new T3HandoffError(
        "T3_RECEIPT_INVALID",
        "Switch receipt is unreadable or corrupt; preserve and reconcile it.",
      );
    }
    const receipt = parseAndValidateSwitchReceiptBytes(file.bytes, {
      path,
      fileName: name,
      workspace,
      identity,
      mode,
    });
    results.push({ receipt, digest: file.digest });
  }
  return results;
}

async function switchReceipts(
  workspace: string,
  createPath: string,
  identity: SwitchGitIdentity,
  dependencies: T3HandoffDependencies,
  mode: "admission" | "inspection" = "admission",
): Promise<SwitchReceipt[]> {
  return (await switchReceiptsWithDigests(workspace, createPath, identity, dependencies, mode)).map(
    (entry) => entry.receipt,
  );
}
const accepted = (receipt: SwitchReceipt) =>
  receipt.status === "succeeded" &&
  receipt.native?.phase === "accepted" &&
  receipt.dispatch.status === "succeeded";
function checkBlockingSwitchIntent(receipts: SwitchReceipt[], requestedIntentId: string): void {
  const blocking = receipts.find(
    (receipt) => receipt.intentId !== requestedIntentId && !accepted(receipt),
  );
  if (blocking) {
    throw new T3HandoffError(
      "T3_UNRESOLVED_HANDOFF",
      "An unresolved sibling intent protects this checkout. Reconcile the saved intent; a fresh intent cannot bypass uncertainty.",
      {
        blockingIntentId: blocking.intentId,
        requestedIntentId,
        receiptPath: blocking.receiptPath,
      },
      publicResult(blocking),
    );
  }
}
export async function checkSwitchT3SiblingsForCreate(
  workspace: string,
  dependencies: T3HandoffDependencies,
): Promise<void> {
  const create = await t3ReceiptPath(workspace, dependencies);
  await validateRoot(create, dependencies);
  // Existing create fixtures and adapters need no new identity probe when there
  // is no switch namespace. Its receipt path/schema and recovery stay unchanged.
  if (!(await plain(create.slice(0, -5) + ".switch", true, true, dependencies))) return;
  const receipts = await switchReceipts(
    workspace,
    create,
    await switchGitIdentity(workspace),
    dependencies,
  );
  if (receipts.some((receipt) => !accepted(receipt))) {
    failure(
      "T3_UNRESOLVED_HANDOFF",
      "An unresolved switch intent protects this checkout. Reconcile its saved IDs before create can hand off.",
    );
  }
}
/** Bind reused intents to selection identity, never sanitized presentation labels. */
function checkSwitchT3IntentTarget(
  saved: SwitchReceipt,
  requested: { branch: string; repository: string },
): void {
  if (saved.branch !== requested.branch || saved.repository !== requested.repository) {
    failure(
      "T3_HANDOFF_INTENT_CHANGED",
      "The branch or repository changed under this saved intent. Select the original branch and repository to reconcile it; only after resolution may a deliberate fresh intent start another handoff.",
      publicResult(saved),
    );
  }
}
export interface SwitchT3AdmissionResult {
  snapshot: T3AdmissionSnapshot;
  pinned?: { settings: T3Settings; result: T3HandoffResult };
}

/**
 * Read-only admission hint + first-read generation/receipt snapshot;
 * final admission, generation, snapshot, and identity checks repeat under the dispatch lock.
 */
export async function switchT3Admission(
  workspace: string,
  intent: string,
  dependencies: T3HandoffDependencies = {},
  requested?: {
    branch: string;
    repository: string;
    promptDigest: string;
    explicitSettings: Record<string, string>;
  },
): Promise<SwitchT3AdmissionResult> {
  const create = await t3ReceiptPath(workspace, dependencies);
  // Capture checkout generation BEFORE the first receipt-dependent admission read!
  const generation = await readCheckoutGeneration(create, dependencies);
  await validateRoot(create, dependencies);
  const lockInfo = await inspectLockState(create, dependencies);
  if (lockInfo.state !== "absent") {
    throw new T3HandoffError(
      "T3_HANDOFF_LOCKED",
      "Another handoff owns this exact checkout. Reconcile owner termination and saved native evidence before manual lock removal.",
      { lockPath: create + ".lock" },
    );
  }
  const canonicalWorkspace = await realpath(workspace);
  const gitIdentity = await switchGitIdentity(workspace);
  const targetFileName = key(intent) + ".json";
  const targetReceiptPath = join(create.slice(0, -5) + ".switch", targetFileName);
  // Observe the target receipt file ONCE and parse from the exact same bytes so the
  // admission snapshot and pinned settings are bound to the exact single observation.
  const switchDir = create.slice(0, -5) + ".switch";
  const switchDirExists = await plain(switchDir, true, true, dependencies);
  const targetFile = switchDirExists
    ? await readPlainFileBounded(targetReceiptPath, MAX_RECEIPT_PARSE_BYTES, true, dependencies)
    : null;
  let saved: SwitchReceipt | undefined;
  if (targetFile) {
    if (targetFile.oversized || !targetFile.bytes) {
      throw new T3HandoffError(
        "T3_RECEIPT_INVALID",
        "Switch receipt is unreadable or corrupt; preserve and reconcile it.",
      );
    }
    saved = parseAndValidateSwitchReceiptBytes(targetFile.bytes, {
      path: targetReceiptPath,
      fileName: targetFileName,
      workspace: canonicalWorkspace,
      identity: gitIdentity,
      mode: "admission",
    });
  }
  const siblings = switchDirExists
    ? (
        await switchReceiptsWithDigests(
          canonicalWorkspace,
          create,
          gitIdentity,
          dependencies,
          "admission",
          targetFileName,
        )
      ).map((entry) => entry.receipt)
    : [];
  checkBlockingSwitchIntent(siblings, intent);
  const snapshot: T3AdmissionSnapshot = {
    generation,
    receipt: targetFile
      ? { exists: true, identity: targetFile.identity, digest: targetFile.digest }
      : { exists: false },
  };
  if (!saved) {
    return { snapshot };
  }
  if (requested) {
    checkSwitchT3IntentTarget(saved, requested);
    if (saved.promptDigest !== requested.promptDigest) {
      failure(
        "T3_HANDOFF_INTENT_CHANGED",
        "Reuse the original prompt for this saved intent.",
        publicResult(saved),
      );
    }
    for (const [leaf, value] of Object.entries(requested.explicitSettings)) {
      const original =
        leaf === "permission"
          ? saved.permission
          : (saved.requestedSettings[leaf] ?? saved.pinnedSettings[leaf as keyof T3Settings]);
      if (value !== original) {
        failure(
          "T3_HANDOFF_INTENT_CHANGED",
          "An explicitly authored setting changed under this saved intent. Reuse the original settings.",
          publicResult(saved),
        );
      }
    }
  }
  return { snapshot, pinned: { result: publicResult(saved), settings: saved.pinnedSettings } };
}

export async function switchT3PinnedSettings(
  workspace: string,
  intent: string,
  dependencies: T3HandoffDependencies = {},
  requested?: {
    branch: string;
    repository: string;
    promptDigest: string;
    explicitSettings: Record<string, string>;
  },
): Promise<{ settings: T3Settings; result: T3HandoffResult } | undefined> {
  return (await switchT3Admission(workspace, intent, dependencies, requested)).pinned;
}
const publicResult = (receipt: SwitchReceipt): T3HandoffResult => {
  const {
    version: _version,
    command: _command,
    intentId: _intent,
    selectedGitIdentity: _identity,
    repository: _repository,
    branch: _branch,
    createdAt: _created,
    updatedAt: _updated,
    preparation: _preparation,
    pinnedSettings: _pinned,
    requestedSettings: _requested,
    provenance: _provenance,
    ...result
  } = projectReceipt(receipt);
  return result;
};
export async function dispatchSwitchT3Handoff(input: Input): Promise<T3HandoffResult> {
  if (input.dryRun) {
    failure("T3_OPTIONS_INVALID", "Switch handoff has no dry-run action.");
  }
  validateSwitchT3Intent(input.switch.intentId);
  const dependencies = input.dependencies ?? {};
  const workspace = await realpath(input.workspacePath);
  await revalidateSwitchGitIdentity(workspace, input.switch.selectedGitIdentity, input.branch);
  const createPath = await t3ReceiptPath(workspace, dependencies);
  // Admission must prove existing protection before any ACL repair can hide it.
  await validateRoot(createPath, dependencies);
  const release = await acquireReceiptLock(createPath, dependencies, {
    command: "switch",
    intentId: input.switch.intentId,
  });
  let result: T3HandoffResult | undefined;
  let failureOutcome: unknown;
  const run = async () => {
    await validateRoot(createPath, dependencies);
    await revalidateSwitchGitIdentity(workspace, input.switch.selectedGitIdentity, input.branch);
    const receiptPath = join(
      createPath.slice(0, -5) + ".switch",
      key(input.switch.intentId) + ".json",
    );
    await assertAdmissionSnapshotUnchanged(
      createPath,
      receiptPath,
      input.expectedSnapshot,
      dependencies,
    );
    const legacy = await readReceipt(createPath);
    if (
      legacy &&
      (legacy.workspacePath !== workspace ||
        legacy.version !== 2 ||
        legacy.status !== "succeeded" ||
        legacy.native?.phase !== "accepted")
    ) {
      failure(
        "T3_UNRESOLVED_HANDOFF",
        "Existing create receipt requires its original recovery before switch can hand off.",
      );
    }
    const receipts = await switchReceipts(
      workspace,
      createPath,
      input.switch.selectedGitIdentity,
      dependencies,
    );
    const existing = receipts.find((receipt) => receipt.intentId === input.switch.intentId);
    checkBlockingSwitchIntent(receipts, input.switch.intentId);
    if (existing) {
      checkSwitchT3IntentTarget(existing, {
        branch: input.branch,
        repository: input.switch.repository,
      });
      if (existing.promptDigest !== input.request.promptDigest) {
        failure(
          "T3_HANDOFF_INTENT_CHANGED",
          "The prompt changed under this saved intent. Reuse the original prompt or, only after resolution, choose a deliberate followup intent.",
          publicResult(existing),
        );
      }
      for (const [leaf, value] of Object.entries(input.switch.explicitSettings)) {
        const pinned =
          leaf === "permission"
            ? existing.permission
            : (existing.requestedSettings[leaf] ??
              existing.pinnedSettings[leaf as keyof T3Settings]);
        if (value !== pinned) {
          failure(
            "T3_HANDOFF_INTENT_CHANGED",
            "An explicitly authored setting changed under this saved intent. Reuse the original settings.",
            publicResult(existing),
          );
        }
      }
      if (existing.adapterVersion !== "2")
        failure(
          "T3_DUPLICATE_HANDOFF_BLOCKED",
          "Reconcile this legacy T3 receipt manually before another launch.",
          publicResult(existing),
        );
      if (existing.native!.environmentId !== input.environment.environmentId) {
        failure(
          "T3_ENVIRONMENT_CHANGED",
          "Use the original saved T3 environment to reconcile this intent.",
          publicResult(existing),
        );
      }
    }
    await secureReceiptDirectory(dirname(receiptPath), dependencies);
    const now = (dependencies.now ?? (() => new Date()))().toISOString();
    const receipt: SwitchReceipt = existing ?? {
      version: 3,
      command: "switch",
      intentId: input.switch.intentId,
      selectedGitIdentity: { ...input.switch.selectedGitIdentity },
      repository: input.switch.repository,
      branch: input.branch,
      createdAt: now,
      updatedAt: now,
      status: "dispatching",
      adapter: "native",
      adapterVersion: "2",
      workspacePath: workspace,
      permission: input.request.permission,
      promptDigest: input.request.promptDigest,
      environment: {
        id: input.environment.environmentId,
        serverVersion: input.environment.serverVersion,
      },
      project: { id: null, title: null, created: null },
      thread: { id: null, title: null },
      dispatch: { status: "dispatching" },
      ui: { mode: "none", kind: "none", exactThread: false, status: "skipped" },
      receiptPath,
      retry: { safe: false, guidance: "Reconcile the exact saved IDs before retrying." },
      native: {
        environmentId: input.environment.environmentId,
        projectId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        phase: "preparing",
      },
      preparation: { project: "not-attempted", thread: "not-attempted" },
      pinnedSettings: {
        baseDir: input.environment.baseDir,
        cli: input.environment.cli,
        ...input.environment.settings,
      },
      requestedSettings: { ...input.environment.settings, ...input.switch.explicitSettings },
      provenance: { ...input.switch.provenance },
    };
    let generationIncremented = false;
    const save = async (stage: string) => {
      receipt.updatedAt = (dependencies.now ?? (() => new Date()))().toISOString();
      try {
        if (!generationIncremented) {
          await incrementCheckoutGeneration(createPath, dependencies);
          generationIncremented = true;
        }
        await persistReceipt(receiptPath, receipt, dependencies, stage);
      } catch {
        throw new T3HandoffError(
          "T3_RECEIPT_WRITE_FAILED",
          "Receipt durability failed. Preserve receipt/temporary files and reconcile reported IDs before retrying.",
          { receiptPath, receiptWriteFailed: true },
          publicResult(receipt),
        );
      }
    };
    if (!existing) {
      await save("initial");
    }
    try {
      return await withVerifiedT3Session(
        input.environment,
        workspace,
        dependencies,
        async (request, token) => {
          await launchT3Task(
            receipt,
            input.environment,
            dependencies,
            request,
            token,
            input.request.prompt,
            async (stage) => {
              if (stage === "selection") {
                const selection = receipt.selection!;
                const effort = selection.options.find((o) =>
                  ["effort", "reasoningEffort"].includes(o.id),
                )?.value;
                receipt.pinnedSettings = {
                  ...receipt.pinnedSettings,
                  model: selection.model,
                  provider: selection.instanceId,
                  ...(typeof effort === "string" ? { effort } : {}),
                };
              }
              await save(stage);
            },
            () =>
              revalidateSwitchGitIdentity(
                workspace,
                input.switch.selectedGitIdentity,
                input.branch,
              ),
          );
          await save("accepted");
          return publicResult(receipt);
        },
      );
    } catch (error) {
      if (error instanceof T3HandoffError && error.details.receiptWriteFailed) throw error;
      const known =
        error instanceof T3HandoffError
          ? error
          : new T3HandoffError(
              "T3_HANDOFF_FAILED",
              "Native handoff failed. Reconcile the saved IDs before retrying.",
            );
      if (!accepted(receipt)) {
        receipt.status =
          receipt.native!.phase === "preparing" && receipt.preparation.project !== "requesting"
            ? "failed"
            : "indeterminate";
        receipt.dispatch = { status: receipt.status };
        receipt.error = { code: known.code, message: known.message };
        await save("failure");
      }
      throw new T3HandoffError(known.code, known.message, { receiptPath }, publicResult(receipt));
    }
  };
  try {
    result = await run();
  } catch (error) {
    failureOutcome = error;
  }
  try {
    await release();
  } catch {
    const original = failureOutcome instanceof T3HandoffError ? failureOutcome : undefined;
    throw new T3HandoffError(
      original?.code ?? "T3_LOCK_CLEANUP_FAILED",
      "The shared receipt lock could not be released. Preserve the known outcome and reconcile before manual removal.",
      { lockCleanupFailed: true, lockPath: createPath + ".lock" },
      result ?? original?.result,
    );
  }
  if (failureOutcome) {
    throw failureOutcome;
  }
  return result!;
}

export async function readHandoffNamespace(workspace: string, dependencies: T3HandoffDependencies) {
  const identity = await switchGitIdentity(workspace);
  const path = await t3ReceiptPath(workspace, dependencies);
  await validateRoot(path, dependencies);
  const createFile = await readPlainFileBounded(path, MAX_RECEIPT_PARSE_BYTES, true, dependencies);
  let create: T3HandoffReceipt | null = null;
  if (createFile) {
    if (createFile.oversized || !createFile.bytes) {
      throw new T3HandoffError("T3_RECEIPT_INVALID", "Create receipt is unreadable or corrupt.");
    }
    create = parseReceiptBytes(createFile.bytes, path);
    if (!create) {
      throw new T3HandoffError("T3_RECEIPT_INVALID", "Create receipt has an invalid schema.");
    }
    if (create.workspacePath !== workspace) {
      throw new T3HandoffError("T3_RECEIPT_INVALID", "Mismatched create checkout.");
    }
  }
  const switches = await switchReceiptsWithDigests(
    workspace,
    path,
    identity,
    dependencies,
    "inspection",
  );
  const lockPath = path + ".lock";
  return {
    identity,
    lockPath,
    locked: Boolean(await metadata(lockPath)),
    entries: [
      ...(create && createFile
        ? [
            {
              intent: null,
              receipt: create,
              digest: createFile.digest,
              checkoutMatches: create.standaloneKey
                ? create.standaloneKey === standaloneCheckoutKey(identity)
                : null,
            },
          ]
        : []),
      ...switches.map(({ receipt, digest }) => ({
        intent: receipt.intentId,
        receipt,
        digest,
        checkoutMatches: sameIdentity(receipt.selectedGitIdentity, identity),
      })),
    ],
  };
}
