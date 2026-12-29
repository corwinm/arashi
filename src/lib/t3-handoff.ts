import { threadTarget } from "./t3-navigation.ts";
import { launchT3Task } from "./t3-launch.ts";
import { T3HandoffError } from "./t3-error.ts";
export { T3HandoffError } from "./t3-error.ts";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, open, mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { exec } from "./git.ts";
import {
  acquireTwoLayerCheckoutLock,
  assertSameDevice,
  defaultSetWindowsOwnerOnly,
  defaultSyncDirectory,
  ensureSafeDirectory,
  incrementCheckoutGeneration,
  MAX_RECEIPT_PARSE_BYTES,
  readCheckoutGeneration,
  readPlainFileBounded,
  type T3LockCommand,
  type T3LockStorageDeps,
} from "./t3-lock.ts";
import {
  dispatchSwitchT3Handoff,
  checkSwitchT3SiblingsForCreate,
  revalidateSwitchGitIdentity,
  type SwitchGitIdentity,
  type SwitchT3Descriptor,
} from "./switch-t3-handoff.ts";
import {
  receiptModel,
  receiptOptionId,
  identifier,
  record,
  records,
  withVerifiedT3Session,
  type T3NativeDependencies,
  type T3NativeEnvironment,
  type T3Selection,
} from "./t3-native.ts";
export { preflightT3Native } from "./t3-native.ts";

// Compare existing directory identities rather than folding case: Windows can
// also host case-sensitive directories, while POSIX hosts can be insensitive.
export const projectUsesWorkspace = async (
  root: unknown,
  workspacePath: string,
): Promise<boolean> => {
  if (typeof root !== "string" || !isAbsolute(root)) return false;
  try {
    const physical = await realpath(root);
    if (physical === workspacePath) return true;
    const [project, workspace] = await Promise.all([
      stat(physical, { bigint: true }),
      stat(workspacePath, { bigint: true }),
    ]);
    return (
      project.isDirectory() &&
      project.ino !== 0n &&
      project.dev === workspace.dev &&
      project.ino === workspace.ino
    );
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw new T3HandoffError(
      "T3_WORKSPACE_UNVERIFIED",
      "An existing T3 project root could not be verified. Reconcile local project paths before retrying.",
    );
  }
};

/** T3 redirects root launches at its managed scratch root into a new folder. */
export async function verifyT3Root(scratch: unknown, workspace: string) {
  if (scratch === undefined) return;
  if (
    typeof scratch !== "string" ||
    !isAbsolute(scratch) ||
    (await projectUsesWorkspace(scratch, workspace))
  )
    throw new T3HandoffError(
      "T3_WORKSPACE_UNVERIFIED",
      "Cannot guarantee an exact checkout at the T3 scratch root. Select a separate Git checkout.",
    );
}

export const T3_PERMISSION_MODES = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;
export type T3PermissionMode = (typeof T3_PERMISSION_MODES)[number];
export type T3HandoffStatus = "planned" | "dispatching" | "succeeded" | "failed" | "indeterminate";

export interface T3HandoffRequest {
  permission: T3PermissionMode;
  prompt: string;
  promptDigest: string;
  source: "inline" | "file";
}

export interface T3ProcessResult {
  exitCode: number;
  notFound?: boolean;
  stderr: string;
  stdout: string;
}

export interface T3HandoffResult {
  navigation?: { url: string | null; reveal: string };
  status: T3HandoffStatus;
  bridgeVersion?: string; // Present only in bridge-era receipts.
  adapterVersion?: "1" | "2";
  adapter?: "native";
  selection?: T3Selection;
  native?: {
    environmentId: string;
    projectId: string;
    threadId: string;
    messageId: string;
    phase: "preparing" | "submitting" | "accepted";
  };
  workspacePath: string;
  permission: T3PermissionMode;
  promptDigest: string;
  environment: { id: string | null; serverVersion: string | null };
  project: { id: string | null; title: string | null; created: boolean | null };
  thread: { id: string | null; title: string | null };
  dispatch: { status: "planned" | "dispatching" | "succeeded" | "failed" | "indeterminate" };
  ui: {
    mode: "none";
    kind: string | null;
    exactThread: boolean | null;
    status: "skipped" | "succeeded";
  };
  receiptPath: string | null;
  retry: { safe: boolean; guidance: string };
  error?: { code: string; message: string };
}

export function standaloneCheckoutKey(identity: SwitchGitIdentity) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        identity.commonDirectory,
        identity.gitDirectory,
        identity.device,
        identity.inode,
      ]),
    )
    .digest("hex");
}

export interface T3HandoffReceipt extends T3HandoffResult {
  standaloneKey?: string;
  version: 1 | 2 | 3;
  preparation?: Record<"project" | "thread", "not-attempted" | "requesting" | "confirmed">;
  branch: string;
  createdAt: string;
  updatedAt: string;
}

function createResult(receipt: T3HandoffReceipt): T3HandoffResult {
  const { preparation: _preparation, standaloneKey: _standaloneKey, ...result } = receipt;
  const target = threadTarget(result);
  return target ? { ...result, navigation: target } : result;
}

export interface T3AdmissionSnapshot {
  generation: number;
  receipt: { exists: false } | { exists: true; identity: string; digest: string };
}

export interface T3HandoffDependencies extends T3NativeDependencies, T3LockStorageDeps {
  now?: () => Date;
  platform?: NodeJS.Platform;
  runProcess?: (
    command: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => Promise<T3ProcessResult>;
  resolveGitCommonDirectory?: (workspacePath: string) => Promise<string>;
  setWindowsOwnerOnly?: (path: string) => Promise<void>;
  assertWindowsOwnerOnly?: (path: string) => Promise<boolean>;
  syncDirectory?: (path: string) => Promise<void>;
  removeReceiptLock?: (path: string) => Promise<void>;
  /** Internal finite fault-injection seam; no CLI or remote API surface. */
  receiptProbe?: (stage: string, boundary: number, path: string) => Promise<void>;
}

const readUtf8Strict = async (path: string): Promise<string> => {
  const bytes = await readFile(path);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new T3HandoffError(
      "T3_PROMPT_INVALID_UTF8",
      `T3 prompt file is not valid UTF-8: ${path}`,
    );
  }
};

export const resolveT3HandoffRequest = async (options: {
  t3?: boolean | string;
  promptFile?: string;
  permission?: T3PermissionMode;
}): Promise<T3HandoffRequest | null> => {
  if (
    options.permission !== undefined &&
    !T3_PERMISSION_MODES.includes(options.permission as T3PermissionMode)
  ) {
    throw new T3HandoffError(
      "T3_PERMISSION_INVALID",
      `Invalid T3 permission mode: ${String(options.permission)}.`,
      { choices: [...T3_PERMISSION_MODES] },
    );
  }
  const enabled = options.t3 !== undefined && options.t3 !== false;
  if (!enabled) {
    if (options.promptFile !== undefined) {
      throw new T3HandoffError(
        "T3_PROMPT_FILE_REQUIRES_T3",
        "--prompt-file requires --t3. Use --t3 --prompt-file <path>.",
      );
    }
    if (options.permission !== undefined) {
      throw new T3HandoffError(
        "T3_PERMISSION_REQUIRES_T3",
        "--permission is available only with --t3.",
      );
    }
    return null;
  }

  const inline = typeof options.t3 === "string" ? options.t3 : undefined;
  if (inline !== undefined && options.promptFile !== undefined) {
    throw new T3HandoffError(
      "T3_PROMPT_SOURCE_CONFLICT",
      "Use exactly one T3 prompt source: an inline --t3 value or --prompt-file.",
    );
  }
  if (inline === undefined && options.promptFile === undefined) {
    throw new T3HandoffError(
      "T3_PROMPT_SOURCE_REQUIRED",
      "--t3 requires a nonempty inline task or --prompt-file <path>.",
    );
  }

  let prompt: string;
  let source: T3HandoffRequest["source"];
  if (inline !== undefined) {
    prompt = inline;
    source = "inline";
  } else {
    const promptPath = resolve(options.promptFile!);
    try {
      prompt = await readUtf8Strict(promptPath);
    } catch (error) {
      if (error instanceof T3HandoffError) throw error;
      throw new T3HandoffError(
        "T3_PROMPT_FILE_UNREADABLE",
        `Unable to read T3 prompt file: ${promptPath}`,
        { path: promptPath },
      );
    }
    source = "file";
  }
  if (prompt.trim().length === 0) {
    throw new T3HandoffError(
      "T3_PROMPT_EMPTY",
      "T3 prompt content must not be empty or whitespace-only.",
    );
  }

  return {
    permission: options.permission ?? "full-access",
    prompt,
    promptDigest: createHash("sha256").update(prompt, "utf8").digest("hex"),
    source,
  };
};

const objectValue = record;
const nullableString = (value: unknown): boolean => value === null || typeof value === "string";

const resolveCommonDirectory = async (workspacePath: string): Promise<string> => {
  const raw = (await exec(["rev-parse", "--git-common-dir"], workspacePath)).stdout.trim();
  const absolute = isAbsolute(raw) ? raw : resolve(workspacePath, raw);
  return realpath(absolute);
};

export const canonicalizePlannedPath = async (targetPath: string): Promise<string> => {
  const normalized = resolve(targetPath);
  const tail: string[] = [];
  let cursor = normalized;
  while (true) {
    try {
      const physical = await realpath(cursor);
      return tail.length > 0 ? join(physical, ...tail.toReversed()) : physical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return normalized;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
};

export const t3ReceiptPathForCanonical = (canonicalWorkspace: string, commonDir: string): string =>
  join(
    commonDir,
    ".arashi-t3-handoffs",
    `${createHash("sha256").update(canonicalWorkspace, "utf8").digest("hex")}.json`,
  );

export const t3ReceiptPath = async (
  workspacePath: string,
  dependencies: T3HandoffDependencies = {},
): Promise<string> => {
  const canonical = await realpath(workspacePath);
  const common = await (dependencies.resolveGitCommonDirectory ?? resolveCommonDirectory)(
    canonical,
  );
  return t3ReceiptPathForCanonical(canonical, common);
};

export const captureAdmissionSnapshot = async (
  createReceiptPath: string,
  targetReceiptPath: string,
  dependencies: T3HandoffDependencies = {},
): Promise<T3AdmissionSnapshot> => {
  // Capture checkout generation BEFORE observing the target receipt so any
  // intervening dispatch or reset is guaranteed to advance generation.
  const generation = await readCheckoutGeneration(createReceiptPath, dependencies);
  const file = await readPlainFileBounded(
    targetReceiptPath,
    MAX_RECEIPT_PARSE_BYTES,
    true,
    dependencies,
  );
  return {
    generation,
    receipt: file
      ? { exists: true, identity: file.identity, digest: file.digest }
      : { exists: false },
  };
};

export const assertAdmissionSnapshotUnchanged = async (
  createReceiptPath: string,
  targetReceiptPath: string,
  expected: T3AdmissionSnapshot | undefined,
  dependencies: T3HandoffDependencies = {},
): Promise<void> => {
  if (!expected) return;
  const currentGeneration = await readCheckoutGeneration(createReceiptPath, dependencies);
  const currentFile = await readPlainFileBounded(
    targetReceiptPath,
    MAX_RECEIPT_PARSE_BYTES,
    true,
    dependencies,
  );
  const receiptMatches = expected.receipt.exists
    ? currentFile !== null &&
      currentFile.identity === expected.receipt.identity &&
      currentFile.digest === expected.receipt.digest
    : currentFile === null;
  if (currentGeneration !== expected.generation || !receiptMatches) {
    throw new T3HandoffError(
      "T3_RECEIPT_CHANGED_CONCURRENTLY",
      "Handoff state changed concurrently during preflight; inspect the checkout before retrying.",
      { receiptPath: targetReceiptPath },
    );
  }
};

export const secureReceiptDirectory = async (
  directory: string,
  dependencies: T3HandoffDependencies,
): Promise<void> => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryMetadata = await lstat(directory);
  if (!directoryMetadata.isDirectory() || directoryMetadata.isSymbolicLink()) {
    throw new T3HandoffError(
      "T3_RECEIPT_UNSAFE",
      `T3 receipt directory is not a plain directory: ${directory}`,
    );
  }
  if ((dependencies.platform ?? process.platform) === "win32") {
    await (dependencies.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(directory);
  } else {
    await chmod(directory, 0o700);
    await (dependencies.syncDirectory ?? defaultSyncDirectory)(dirname(directory));
  }
};

export const acquireReceiptLock = async (
  receiptPath: string,
  dependencies: T3HandoffDependencies,
  context: { command: T3LockCommand; intentId: string | null } = {
    command: "create",
    intentId: null,
  },
): Promise<() => Promise<void>> => {
  const acquired = await acquireTwoLayerCheckoutLock(
    receiptPath,
    {
      command: context.command,
      intentId: context.intentId,
      onAlreadyLocked: async () => {
        const existing = await readReceipt(receiptPath).catch(() => null);
        const lockedResult = existing
          ? {
              ...createResult(existing),
              status: "dispatching" as const,
              dispatch: { status: "dispatching" as const },
              retry: {
                safe: false,
                guidance: "Reconcile the exact workspace in T3 before removing a stale lock.",
              },
            }
          : undefined;
        throw new T3HandoffError(
          "T3_HANDOFF_LOCKED",
          "Another T3 handoff owns this exact workspace; reconcile its receipt before retrying.",
          { lockPath: `${receiptPath}.lock`, receiptPath },
          lockedResult,
        );
      },
    },
    dependencies,
  );
  return acquired.release;
};

const receiptRootFromAnyReceiptPath = (path: string): string => {
  const dir = dirname(path);
  return basename(dir).endsWith(".switch") ? dirname(dir) : dir;
};

export const persistReceipt = async (
  path: string,
  receipt: T3HandoffReceipt,
  dependencies: T3HandoffDependencies,
  stage?: string,
): Promise<void> => {
  const probe = async (boundary: number) => {
    if (stage) {
      await dependencies.receiptProbe?.(stage, boundary, path);
    }
  };
  const directory = dirname(path);
  await secureReceiptDirectory(directory, dependencies);
  const receiptRoot = receiptRootFromAnyReceiptPath(path);
  const stagingDirectory = join(dirname(receiptRoot), ".arashi-t3-handoffs.staging");
  await ensureSafeDirectory(stagingDirectory, dependencies);
  await assertSameDevice(directory, stagingDirectory);
  const temporary = join(stagingDirectory, `.${randomUUID()}.tmp`);
  await probe(1);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await probe(2);
    await handle.writeFile(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    await probe(3);
    if ((dependencies.platform ?? process.platform) !== "win32") {
      await handle.chmod(0o600);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if ((dependencies.platform ?? process.platform) === "win32") {
      await (dependencies.setWindowsOwnerOnly ?? defaultSetWindowsOwnerOnly)(temporary);
    }
    await probe(4);
    await rename(temporary, path);
    await probe(5);
    if ((dependencies.platform ?? process.platform) !== "win32") {
      await (dependencies.syncDirectory ?? defaultSyncDirectory)(directory);
    }
    await probe(6);
  } catch (error) {
    if (!stage) {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    throw error;
  }
};

const isT3HandoffReceipt = (value: unknown): value is T3HandoffReceipt => {
  const receipt = objectValue(value);
  const environment = objectValue(receipt.environment);
  const project = objectValue(receipt.project);
  const thread = objectValue(receipt.thread);
  const dispatch = objectValue(receipt.dispatch);
  const ui = objectValue(receipt.ui);
  const retry = objectValue(receipt.retry);
  if (receipt.version === 2 && receipt.adapterVersion === "2") {
    const preparation = objectValue(receipt.preparation);
    const native = objectValue(receipt.native);
    if (
      !["not-attempted", "requesting", "confirmed"].includes(preparation.project as string) ||
      (preparation.project === "confirmed"
        ? project.id !== native.projectId
        : project.id !== null) ||
      (native.phase === "preparing"
        ? preparation.thread !== "not-attempted" || thread.id !== null
        : preparation.project !== "confirmed" ||
          !receipt.selection ||
          (native.phase === "submitting"
            ? preparation.thread !== "requesting" || thread.id !== null
            : preparation.thread !== "confirmed" || thread.id !== native.threadId)) ||
      native.environmentId !== environment.id ||
      (native.phase === "accepted" &&
        (receipt.status !== "succeeded" || dispatch.status !== "succeeded")) ||
      (native.phase !== "accepted" &&
        (receipt.status === "succeeded" || dispatch.status === "succeeded"))
    )
      return false;
  }
  const error = receipt.error === undefined ? null : objectValue(receipt.error);
  return (
    (receipt.version === 1 || receipt.version === 2) &&
    (receipt.version !== 2 ||
      (receipt.adapter === "native" &&
        identifier(objectValue(receipt.native).environmentId) !== null &&
        identifier(objectValue(receipt.native).projectId) !== null &&
        identifier(objectValue(receipt.native).threadId) !== null &&
        identifier(objectValue(receipt.native).messageId) !== null &&
        ["preparing", "submitting", "accepted"].includes(
          objectValue(receipt.native).phase as string,
        ))) &&
    (receipt.selection === undefined ||
      (identifier(objectValue(receipt.selection).instanceId) !== null &&
        receiptModel(objectValue(receipt.selection).model) &&
        Array.isArray(objectValue(receipt.selection).options) &&
        records(objectValue(receipt.selection).options).every(
          (option) =>
            receiptOptionId(option.id) &&
            (typeof option.value === "boolean" || identifier(option.value) !== null),
        ))) &&
    (receipt.standaloneKey === undefined ||
      (typeof receipt.standaloneKey === "string" &&
        /^[0-9a-f]{64}$/u.test(receipt.standaloneKey))) &&
    typeof receipt.branch === "string" &&
    (receipt.version === 1
      ? typeof receipt.bridgeVersion === "string"
      : receipt.adapterVersion === "1" || receipt.adapterVersion === "2") &&
    typeof receipt.createdAt === "string" &&
    typeof receipt.updatedAt === "string" &&
    typeof receipt.workspacePath === "string" &&
    typeof receipt.receiptPath === "string" &&
    typeof receipt.promptDigest === "string" &&
    /^[0-9a-f]{64}$/u.test(receipt.promptDigest) &&
    T3_PERMISSION_MODES.includes(receipt.permission as T3PermissionMode) &&
    ["dispatching", "succeeded", "failed", "indeterminate"].includes(receipt.status as string) &&
    (environment.id === null || identifier(environment.id) !== null) &&
    nullableString(environment.serverVersion) &&
    (project.id === null || identifier(project.id) !== null) &&
    project.title === null &&
    (project.created === null || typeof project.created === "boolean") &&
    (thread.id === null || identifier(thread.id) !== null) &&
    thread.title === null &&
    ["dispatching", "succeeded", "failed", "indeterminate"].includes(dispatch.status as string) &&
    ui.mode === "none" &&
    ["skipped", "succeeded"].includes(ui.status as string) &&
    nullableString(ui.kind) &&
    (ui.exactThread === null || typeof ui.exactThread === "boolean") &&
    typeof retry.safe === "boolean" &&
    typeof retry.guidance === "string" &&
    (error === null || (typeof error.code === "string" && typeof error.message === "string"))
  );
};

export const parseReceiptBytes = (bytes: Buffer, path: string): T3HandoffReceipt | null => {
  let receipt: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    receipt = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isT3HandoffReceipt(receipt) || receipt.receiptPath !== path) {
    return null;
  }
  return {
    version: receipt.version,
    ...(receipt.standaloneKey ? { standaloneKey: receipt.standaloneKey } : {}),
    branch: receipt.branch,
    createdAt: receipt.createdAt,
    updatedAt: receipt.updatedAt,
    status: receipt.status,
    workspacePath: receipt.workspacePath,
    permission: receipt.permission,
    promptDigest: receipt.promptDigest,
    receiptPath: receipt.receiptPath,
    ...(receipt.version === 1
      ? { bridgeVersion: receipt.bridgeVersion }
      : {
          adapter: "native" as const,
          adapterVersion: receipt.adapterVersion,
          ...(receipt.version === 2 && receipt.adapterVersion === "2" && receipt.preparation
            ? {
                preparation: {
                  project: receipt.preparation.project,
                  thread: receipt.preparation.thread,
                },
              }
            : {}),
          native: {
            environmentId: receipt.native!.environmentId,
            projectId: receipt.native!.projectId,
            threadId: receipt.native!.threadId,
            messageId: receipt.native!.messageId,
            phase: receipt.native!.phase,
          },
          ...(receipt.selection
            ? {
                selection: {
                  instanceId: receipt.selection.instanceId,
                  model: receipt.selection.model,
                  options: receipt.selection.options.map((option) => ({
                    id: option.id,
                    value: option.value,
                  })),
                },
              }
            : {}),
        }),
    environment: { id: receipt.environment.id, serverVersion: receipt.environment.serverVersion },
    project: { id: receipt.project.id, title: null, created: receipt.project.created },
    thread: { id: receipt.thread.id, title: null },
    dispatch: { status: receipt.dispatch.status },
    ui: { mode: "none", kind: "none", exactThread: false, status: "skipped" },
    retry: {
      safe: receipt.version === 2 && receipt.adapterVersion === "2" && receipt.retry.safe,
      guidance:
        "Reconcile the saved identifiers and submission phase before retrying. Legacy receipts require manual reconciliation.",
    },
  };
};

export const readReceipt = async (path: string): Promise<T3HandoffReceipt | null> => {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new T3HandoffError(
        "T3_RECEIPT_UNSAFE",
        `T3 handoff receipt is not a plain file: ${path}`,
      );
    }
    const receipt = JSON.parse(await readFile(path, "utf8"));
    if (!isT3HandoffReceipt(receipt) || receipt.receiptPath !== path) {
      throw new T3HandoffError(
        "T3_RECEIPT_INVALID",
        `T3 handoff receipt has an invalid or mismatched schema: ${path}`,
      );
    }
    // Legacy bridge errors/guidance and unknown extension fields may contain raw output.
    // Keep duplicate protection, but return only the known credential-free receipt surface.
    return {
      version: receipt.version,
      ...(receipt.standaloneKey ? { standaloneKey: receipt.standaloneKey } : {}),
      branch: receipt.branch,
      createdAt: receipt.createdAt,
      updatedAt: receipt.updatedAt,
      status: receipt.status,
      workspacePath: receipt.workspacePath,
      permission: receipt.permission,
      promptDigest: receipt.promptDigest,
      receiptPath: receipt.receiptPath,
      ...(receipt.version === 1
        ? { bridgeVersion: receipt.bridgeVersion }
        : {
            adapter: "native" as const,
            adapterVersion: receipt.adapterVersion,
            ...(receipt.version === 2 && receipt.adapterVersion === "2" && receipt.preparation
              ? {
                  preparation: {
                    project: receipt.preparation.project,
                    thread: receipt.preparation.thread,
                  },
                }
              : {}),
            native: {
              environmentId: receipt.native!.environmentId,
              projectId: receipt.native!.projectId,
              threadId: receipt.native!.threadId,
              messageId: receipt.native!.messageId,
              phase: receipt.native!.phase,
            },
            ...(receipt.selection
              ? {
                  selection: {
                    instanceId: receipt.selection.instanceId,
                    model: receipt.selection.model,
                    options: receipt.selection.options.map((option) => ({
                      id: option.id,
                      value: option.value,
                    })),
                  },
                }
              : {}),
          }),
      environment: { id: receipt.environment.id, serverVersion: receipt.environment.serverVersion },
      project: { id: receipt.project.id, title: null, created: receipt.project.created },
      thread: { id: receipt.thread.id, title: null },
      dispatch: { status: receipt.dispatch.status },
      ui: { mode: "none", kind: "none", exactThread: false, status: "skipped" },
      retry: {
        safe: receipt.version === 2 && receipt.adapterVersion === "2" && receipt.retry.safe,
        guidance:
          "Reconcile the saved identifiers and submission phase before retrying. Legacy receipts require manual reconciliation.",
      },
      ...(receipt.error
        ? {
            error: {
              code: "T3_PREVIOUS_HANDOFF_FAILED",
              message: "A previous handoff failed; reconcile its saved identifiers.",
            },
          }
        : {}),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof T3HandoffError) throw error;
    throw new T3HandoffError(
      "T3_RECEIPT_INVALID",
      `Unable to read the existing T3 handoff receipt: ${path}`,
    );
  }
};

const emptyResult = (input: {
  adapterVersion: "2";
  permission: T3PermissionMode;
  promptDigest: string;
  receiptPath: string | null;
  status: T3HandoffStatus;
  workspacePath: string;
}): T3HandoffResult => ({
  ...input,
  environment: { id: null, serverVersion: null },
  project: { created: null, id: null, title: null },
  thread: { id: null, title: null },
  dispatch: {
    status:
      input.status === "planned"
        ? "planned"
        : input.status === "dispatching"
          ? "dispatching"
          : input.status === "failed"
            ? "failed"
            : "indeterminate",
  },
  ui: { exactThread: false, kind: "none", mode: "none", status: "skipped" },
  retry: { safe: input.status === "failed", guidance: "" },
});

export const dispatchT3Handoff = async (input: {
  branch: string;
  environment: T3NativeEnvironment;
  dryRun: boolean;
  request: T3HandoffRequest;
  workspacePath: string;
  dependencies?: T3HandoffDependencies;
  switch?: SwitchT3Descriptor;
  selected?: SwitchGitIdentity;
  requireReceipt?: boolean;
  expectedSnapshot?: T3AdmissionSnapshot;
  plannedCanonicalWorkspace?: string;
}): Promise<T3HandoffResult> => {
  if (input.switch)
    return dispatchSwitchT3Handoff(input as typeof input & { switch: SwitchT3Descriptor });
  const dependencies = input.dependencies ?? {};
  const workspacePath = input.dryRun
    ? await realpath(input.workspacePath).catch(() => resolve(input.workspacePath))
    : await realpath(input.workspacePath);
  if (
    !input.dryRun &&
    input.plannedCanonicalWorkspace &&
    workspacePath !== input.plannedCanonicalWorkspace
  ) {
    throw new T3HandoffError(
      "T3_WORKSPACE_CHANGED",
      "The created checkout path diverged from the planned canonical workspace.",
    );
  }
  if (input.dryRun) {
    return {
      ...emptyResult({
        adapterVersion: "2",
        permission: input.request.permission,
        promptDigest: input.request.promptDigest,
        receiptPath: null,
        status: "planned",
        workspacePath,
      }),
      environment: {
        id: input.environment.environmentId,
        serverVersion: input.environment.serverVersion,
      },
      dispatch: { status: "planned" },
      retry: { safe: false, guidance: "Dry-run only; no T3 state or receipt was created." },
    };
  }

  const receiptPath = await t3ReceiptPath(workspacePath, dependencies);
  // Prove existing protection before lock acquisition can repair the root ACL.
  // Repeat admission under the lock to retain the shared uncertainty barrier.
  await checkSwitchT3SiblingsForCreate(workspacePath, dependencies);
  const releaseReceiptLock = await acquireReceiptLock(receiptPath, dependencies, {
    command: "create",
    intentId: null,
  });
  const execute = async (): Promise<T3HandoffResult> => {
    await checkSwitchT3SiblingsForCreate(workspacePath, dependencies);
    await assertAdmissionSnapshotUnchanged(
      receiptPath,
      receiptPath,
      input.expectedSnapshot,
      dependencies,
    );
    const existing = await readReceipt(receiptPath);
    const standaloneKey = input.selected ? standaloneCheckoutKey(input.selected) : undefined;
    if (
      existing &&
      (existing.standaloneKey !== standaloneKey || (input.selected && !input.requireReceipt))
    ) {
      throw new T3HandoffError(
        "T3_WORKSPACE_CHANGED",
        "An earlier handoff protects this path. Inspect the original checkout and receipt before retrying.",
        { receiptPath },
      );
    }
    if (input.requireReceipt && (!existing || existing.branch !== input.branch))
      throw new T3HandoffError(
        "T3_RECEIPT_REQUIRED",
        "Standalone reuse requires the original create receipt on this branch. Use switch for an independent existing checkout.",
      );
    if (existing && existing.workspacePath !== workspacePath) {
      throw new T3HandoffError(
        "T3_RECEIPT_INVALID",
        "Receipt does not match the canonical workspace.",
        { receiptPath },
      );
    }
    const matchingIntent =
      !existing ||
      (existing.promptDigest === input.request.promptDigest &&
        existing.permission === input.request.permission &&
        (!existing.selection ||
          Object.entries(input.environment.settings).every(([key, value]) =>
            key === "provider"
              ? value === existing.selection!.instanceId ||
                records(input.environment.config.providers).some(
                  (provider) =>
                    provider.instanceId === existing.selection!.instanceId &&
                    provider.driver === value,
                )
              : key === "model"
                ? value === existing.selection!.model ||
                  records(input.environment.config.providers).some(
                    (provider) =>
                      provider.instanceId === existing.selection!.instanceId &&
                      records(provider.models).some(
                        (model) =>
                          model.slug === existing.selection!.model &&
                          Array.isArray(model.aliases) &&
                          model.aliases.includes(value),
                      ),
                  )
                : key === "effort"
                  ? existing.selection!.options.some(
                      (option) =>
                        ["effort", "reasoningEffort"].includes(option.id) && option.value === value,
                    )
                  : true,
          )));
    if (
      !matchingIntent ||
      (existing &&
        (existing.adapterVersion !== "2" ||
          existing.version === 1 ||
          existing.status === "succeeded"))
    ) {
      throw new T3HandoffError(
        matchingIntent ? "T3_DUPLICATE_HANDOFF_BLOCKED" : "T3_HANDOFF_INTENT_CHANGED",
        "Reconcile the existing handoff before starting another task.",
        { receiptPath },
        existing ? createResult(existing) : undefined,
      );
    }
    if (existing?.native && existing.native.environmentId !== input.environment.environmentId) {
      throw new T3HandoffError(
        "T3_ENVIRONMENT_CHANGED",
        "The receipt belongs to a different T3 environment. Select that environment and reconcile it.",
        { receiptPath },
        createResult(existing),
      );
    }
    const now = (dependencies.now ?? (() => new Date()))().toISOString();
    let receipt: T3HandoffReceipt = {
      ...emptyResult({
        adapterVersion: "2",
        permission: input.request.permission,
        promptDigest: input.request.promptDigest,
        receiptPath,
        status: "dispatching",
        workspacePath,
      }),
      adapter: "native",
      branch: input.branch,
      ...(standaloneKey ? { standaloneKey } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      version: 2,
      environment: {
        id: input.environment.environmentId,
        serverVersion: input.environment.serverVersion,
      },
      preparation: existing?.preparation ?? { project: "not-attempted", thread: "not-attempted" },
      native: existing?.native ?? {
        environmentId: input.environment.environmentId,
        projectId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        phase: "preparing",
      },
      ...(existing?.selection ? { selection: existing.selection } : {}),
      project: existing?.project ?? { id: null, title: null, created: null },
      thread: existing?.thread ?? { id: null, title: null },
      retry: {
        safe: false,
        guidance: "Reconcile saved identifiers before retrying; no blind resubmission.",
      },
    };
    let generationIncremented = false;
    const save = async (): Promise<void> => {
      receipt.updatedAt = (dependencies.now ?? (() => new Date()))().toISOString();
      try {
        if (!generationIncremented) {
          await incrementCheckoutGeneration(receiptPath, dependencies);
          generationIncremented = true;
        }
        await persistReceipt(receiptPath, receipt, dependencies);
      } catch {
        throw new T3HandoffError(
          "T3_RECEIPT_WRITE_FAILED",
          "The handoff receipt could not be saved. Reconcile the reported identifiers before retrying.",
          { receiptPath, receiptWriteFailed: true },
          {
            ...createResult(receipt),
            retry: {
              safe: false,
              guidance: "Repair receipt storage and reconcile T3 before retrying.",
            },
          },
        );
      }
    };
    await save();
    try {
      return await withVerifiedT3Session(
        input.environment,
        workspacePath,
        dependencies,
        async (request, token) => {
          await launchT3Task(
            receipt,
            input.environment,
            dependencies,
            request,
            token,
            input.request.prompt,
            save,
            async () => {
              if (input.selected)
                await revalidateSwitchGitIdentity(workspacePath, input.selected, input.branch);
              if ((await realpath(workspacePath)) !== workspacePath)
                throw new T3HandoffError(
                  "T3_WORKSPACE_CHANGED",
                  "The selected checkout changed before launch.",
                );
            },
          );
          receipt.retry = {
            safe: false,
            guidance:
              "The task was accepted. Use the reported project/thread in a connected T3 client.",
          };
          delete receipt.error;
          await save();
          return createResult(receipt);
        },
      );
    } catch (error) {
      if (error instanceof T3HandoffError && error.details.receiptWriteFailed) throw error;
      const failure =
        error instanceof T3HandoffError
          ? error
          : new T3HandoffError(
              "T3_HANDOFF_FAILED",
              "Native T3 handoff failed. Reconcile saved identifiers before retrying.",
            );
      const safe =
        receipt.native!.phase === "preparing" && receipt.preparation!.project !== "requesting";
      // A cleanup failure after proven acceptance does not erase success.
      if (receipt.status !== "succeeded") {
        receipt.status = safe ? "failed" : "indeterminate";
        receipt.dispatch = { status: receipt.status };
        receipt.retry = {
          safe,
          guidance: safe
            ? "Fix the problem and reuse this workspace with the same intent; saved project/thread identifiers are reconciled before continuing."
            : receipt.native!.phase === "preparing"
              ? "Reconcile the saved project ID and checkout. A retry may start the task once T3 confirms that project."
              : "Reconcile the recorded thread and message. A retry can confirm acceptance but will never resubmit an uncertain task.",
        };
        receipt.error = { code: failure.code, message: failure.message };
        await save();
      }
      throw new T3HandoffError(
        failure.code,
        failure.message,
        { ...failure.details, receiptPath },
        createResult(receipt),
      );
    }
  };
  let outcome: T3HandoffResult | undefined;
  let failure: unknown;
  try {
    outcome = await execute();
  } catch (error) {
    failure = error;
  }
  try {
    await releaseReceiptLock();
  } catch (error) {
    const original = failure instanceof T3HandoffError ? failure : undefined;
    const knownOutcome = outcome ?? original?.result;
    const lockFailure = new T3HandoffError(
      original?.code ?? "T3_LOCK_CLEANUP_FAILED",
      `${original?.message ?? "T3 handoff completed."} The receipt lock could not be removed; reconcile it before retrying.`,
      {
        ...original?.details,
        receiptPath,
        lockPath: `${receiptPath}.lock`,
        lockCleanupFailed: true,
      },
      knownOutcome
        ? {
            ...knownOutcome,
            retry: {
              safe: false,
              guidance: `Reconcile the reported outcome and remove the retained lock before retrying: ${receiptPath}.lock`,
            },
          }
        : undefined,
    );
    lockFailure.cause = failure ?? error;
    throw lockFailure;
  }
  if (failure) throw failure;
  return outcome!;
};
