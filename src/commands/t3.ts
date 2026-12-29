import { Command, CommanderError, Option } from "commander";
import {
  createJsonErrorEnvelope,
  createJsonSuccessEnvelope,
  stringifyJsonEnvelope,
  writeJsonEnvelope,
} from "../lib/json-output.ts";
import { confirm as promptConfirm, type PromptOutcome } from "../lib/prompts.ts";
import { T3HandoffError } from "../lib/t3-error.ts";
import { closeWindowsAclWorker } from "../lib/t3-lock.ts";
import { preflightT3Native } from "../lib/t3-native.ts";
import { validateT3Settings } from "../lib/t3-settings.ts";
import {
  runT3Reset,
  T3_RESET_ACKNOWLEDGE_REASONS,
  type T3ResetAcknowledgeReason,
  type T3ResetData,
  type T3ResetDependencies,
  type T3ResetOutcome,
} from "../lib/t3-reset.ts";

const ZERO = 0;
const USAGE_EXIT_CODE = 2;

export interface T3ResetCommandOptions {
  path?: string | string[];
  lock?: boolean | number;
  create?: boolean | number;
  intent?: string | string[];
  dryRun?: boolean;
  json?: boolean;
  yes?: boolean;
  acknowledge?: string | string[];
  expectedDigest?: string | string[];
  expectedLockId?: string | string[];
  t3Reconcile?: boolean;
  t3Cli?: string | string[];
  t3BaseDir?: string | string[];
}

export interface T3ResetExecutionHooks {
  cwd?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  confirm?: (message: string, defaultValue?: boolean) => Promise<PromptOutcome<boolean>>;
  preflightT3Native?: typeof preflightT3Native;
  dependencies?: T3ResetDependencies;
  writeStdout?: (line: string) => void;
  writeStderr?: (line: string) => void;
}

const formatHumanReset = (data: T3ResetData): string => {
  const lines: string[] = [];
  lines.push(`Checkout: ${JSON.stringify(data.workspace)}`);
  lines.push(
    `Target: ${data.target.kind}${data.target.intentId ? ` (${data.target.intentId})` : ""} ${JSON.stringify(data.target.path)}`,
  );
  lines.push(`Classification: ${data.classification}`);
  if (data.digest) lines.push(`Digest: ${data.digest}`);
  if (data.lock?.owner) {
    lines.push(
      `Lock owner: pid=${data.lock.owner.pid} command=${data.lock.owner.command} sameHost=${String(data.lock.owner.sameHost)} createdAt=${data.lock.owner.createdAt}`,
    );
  }
  if (data.reconciliation.checked) {
    lines.push(`Reconciliation evidence: ${data.reconciliation.evidence}`);
  }
  if (data.blocker) {
    lines.push(`Blocker: ${data.blocker}`);
  }
  if (data.requiredAcknowledge) {
    lines.push(`Required acknowledgment: --acknowledge ${data.requiredAcknowledge}`);
  }
  lines.push(
    data.dryRun
      ? `Dry-run action: ${data.action} (no files were modified)`
      : `Action: ${data.action} (changed=${String(data.changed)}, outcome=${data.mutationOutcome})`,
  );
  if (data.survivingReceipts !== null) {
    lines.push(`Surviving receipts: ${data.survivingReceipts.length}`);
  }
  return lines.join("\n");
};

const emitOutcome = (
  outcome: T3ResetOutcome,
  json: boolean,
  writeStdout: (text: string) => void,
  writeStderr: (text: string) => void,
  customStdout: boolean,
): number => {
  if (json) {
    const envelope = outcome.ok
      ? createJsonSuccessEnvelope(
          "t3 reset",
          outcome.data as unknown as Record<string, unknown>,
          outcome.warnings,
        )
      : createJsonErrorEnvelope(
          "t3 reset",
          {
            code: outcome.error.code,
            message: outcome.error.message,
            details: outcome.error.details as unknown as Record<string, unknown>,
          },
          outcome.warnings,
        );
    if (customStdout) {
      writeStdout(stringifyJsonEnvelope(envelope));
    } else {
      writeJsonEnvelope(envelope);
    }
    return outcome.exitCode;
  }
  if (outcome.ok) {
    writeStdout(formatHumanReset(outcome.data));
    for (const warning of outcome.warnings) {
      writeStderr(`Warning (${warning.code ?? "T3_RESET_WARNING"}): ${warning.message}`);
    }
    return outcome.exitCode;
  }
  writeStderr(`${outcome.error.code}: ${outcome.error.message}`);
  if (outcome.error.details.retainedResetLockPath) {
    writeStderr(
      `Retained reset lock: ${outcome.error.details.retainedResetLockPath}. Clear it with \`aw t3 reset --path <checkout> --lock\`.`,
    );
  }
  return outcome.exitCode;
};

const unwrapSingleOption = (
  name: string,
  raw: string | string[] | undefined,
): { ok: true; value: string | undefined } | { ok: false; error: string } => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (Array.isArray(raw)) {
    if (raw.length > 1) {
      return { ok: false, error: `Option ${name} may only be specified once.` };
    }
    return { ok: true, value: raw[0] };
  }
  return { ok: true, value: raw };
};

const unwrapSingleFlag = (
  name: string,
  raw: boolean | number | undefined,
): { ok: true; present: boolean } | { ok: false; error: string } => {
  if (raw === undefined || raw === false || raw === 0) return { ok: true, present: false };
  if (typeof raw === "number" && raw > 1) {
    return { ok: false, error: `Target selector ${name} may only be specified once.` };
  }
  return { ok: true, present: true };
};

export const executeT3Reset = async (
  options: T3ResetCommandOptions = {},
  unexpectedArguments: readonly unknown[] = [],
  hooks: T3ResetExecutionHooks = {},
): Promise<number> => {
  const json = options.json === true;
  const customStdout = hooks.writeStdout !== undefined;
  const writeStdout = hooks.writeStdout ?? ((text: string) => console.log(text));
  const writeStderr = hooks.writeStderr ?? ((text: string) => console.error(text));

  const usageFailure = (message: string): number =>
    emitOutcome(
      {
        ok: false,
        exitCode: USAGE_EXIT_CODE,
        error: {
          code: "INVALID_OPTIONS",
          message,
          details: {
            mutationOutcome: "unchanged",
            changed: false,
            cleanup: {
              coordLockReleased: null,
              visibleLockReleased: null,
              dirSynced: null,
              sessionCleaned: null,
            },
          },
        },
        warnings: [],
      },
      json,
      writeStdout,
      writeStderr,
      customStdout,
    );

  if (unexpectedArguments.length > ZERO) {
    return usageFailure("`aw t3 reset` does not accept positional arguments.");
  }

  const pathOpt = unwrapSingleOption("--path", options.path);
  if (!pathOpt.ok) return usageFailure(pathOpt.error);
  const lockOpt = unwrapSingleFlag("--lock", options.lock);
  if (!lockOpt.ok) return usageFailure(lockOpt.error);
  const createOpt = unwrapSingleFlag("--create", options.create);
  if (!createOpt.ok) return usageFailure(createOpt.error);
  const intentOpt = unwrapSingleOption("--intent", options.intent);
  if (!intentOpt.ok) return usageFailure(intentOpt.error);
  const acknowledgeOpt = unwrapSingleOption("--acknowledge", options.acknowledge);
  if (!acknowledgeOpt.ok) return usageFailure(acknowledgeOpt.error);
  const expectedDigestOpt = unwrapSingleOption("--expected-digest", options.expectedDigest);
  if (!expectedDigestOpt.ok) return usageFailure(expectedDigestOpt.error);
  const expectedLockIdOpt = unwrapSingleOption("--expected-lock-id", options.expectedLockId);
  if (!expectedLockIdOpt.ok) return usageFailure(expectedLockIdOpt.error);
  const t3CliOpt = unwrapSingleOption("--t3-cli", options.t3Cli);
  if (!t3CliOpt.ok) return usageFailure(t3CliOpt.error);
  const t3BaseDirOpt = unwrapSingleOption("--t3-base-dir", options.t3BaseDir);
  if (!t3BaseDirOpt.ok) return usageFailure(t3BaseDirOpt.error);

  if (!pathOpt.value || !pathOpt.value.trim()) {
    return usageFailure("`--path <existing-checkout>` is required.");
  }

  const targetCount =
    (lockOpt.present ? 1 : 0) +
    (createOpt.present ? 1 : 0) +
    (intentOpt.value !== undefined ? 1 : 0);
  if (targetCount !== 1) {
    return usageFailure("Specify exactly one target selector: --lock, --create, or --intent <id>.");
  }

  if (!options.t3Reconcile && (t3CliOpt.value !== undefined || t3BaseDirOpt.value !== undefined)) {
    return usageFailure("--t3-cli and --t3-base-dir require --t3-reconcile.");
  }
  if (options.t3Reconcile && lockOpt.present) {
    return usageFailure("--t3-reconcile is only allowed with --create or --intent <id>.");
  }
  if (expectedLockIdOpt.value !== undefined && !lockOpt.present) {
    return usageFailure("--expected-lock-id is only allowed with --lock.");
  }
  if (
    acknowledgeOpt.value !== undefined &&
    !T3_RESET_ACKNOWLEDGE_REASONS.includes(acknowledgeOpt.value as T3ResetAcknowledgeReason)
  ) {
    return usageFailure(
      `Invalid --acknowledge value. Expected one of: ${T3_RESET_ACKNOWLEDGE_REASONS.join(", ")}.`,
    );
  }

  const target = lockOpt.present
    ? ({ kind: "lock" } as const)
    : createOpt.present
      ? ({ kind: "create" } as const)
      : ({ kind: "intent", intentId: intentOpt.value! } as const);

  // Defer T3 native preflight until Step 6 inside `runT3Reset` so Steps 1–5 (intent validation,
  // checkout/storage verification, digest pins, live-lock, and absent no-op) precede any T3 I/O.
  const prepareReconcileEnvironment = options.t3Reconcile
    ? async () => {
        try {
          const settings = validateT3Settings(
            {
              ...(t3CliOpt.value === undefined ? {} : { cli: t3CliOpt.value }),
              ...(t3BaseDirOpt.value === undefined ? {} : { baseDir: t3BaseDirOpt.value }),
            },
            "T3 options",
          );
          return await (hooks.preflightT3Native ?? preflightT3Native)(
            hooks.cwd ?? process.cwd(),
            hooks.dependencies ?? {},
            settings,
            true,
          );
        } catch {
          throw new T3HandoffError(
            "T3_RECONCILIATION_FAILED",
            "Cannot verify T3 session for reconciliation. Preserve all state and verify the original T3 profile before retrying.",
          );
        }
      }
    : undefined;

  const stdinIsTTY = hooks.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const stdoutIsTTY = hooks.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  const interactive = !json && stdinIsTTY && stdoutIsTTY;
  const askConfirm = hooks.confirm ?? promptConfirm;

  let outcome: T3ResetOutcome;
  try {
    outcome = await runT3Reset({
      path: pathOpt.value,
      target,
      dryRun: options.dryRun === true,
      json,
      yes: options.yes === true,
      interactive,
      acknowledge: acknowledgeOpt.value as T3ResetAcknowledgeReason | undefined,
      expectedDigest: expectedDigestOpt.value,
      expectedLockId: expectedLockIdOpt.value,
      prepareReconcileEnvironment,
      dependencies: hooks.dependencies,
      confirm: async (summary) => {
        writeStdout(
          `Reset target: ${summary.targetKind}${summary.intentId ? ` (${summary.intentId})` : ""} on ${JSON.stringify(summary.workspace)}`,
        );
        writeStdout(`Observed classification: ${summary.classification}`);
        if (summary.digest) writeStdout(`Digest: ${summary.digest}`);
        if (summary.targetKind !== "lock") {
          writeStdout(
            "Note: Ensure no older Arashi processes (v1.46.0 or earlier, pre-two-layer locking) are running against this repository before resetting a receipt.",
          );
        }
        if (summary.requiredAcknowledge) {
          writeStdout(`Acknowledged risk: ${summary.requiredAcknowledge}`);
        }
        const promptOutcome = await askConfirm(`Clear this T3 ${summary.targetKind} state?`, false);
        return promptOutcome.status === "ok" && promptOutcome.value === true;
      },
    });
  } finally {
    closeWindowsAclWorker();
  }

  return emitOutcome(outcome, json, writeStdout, writeStderr, customStdout);
};

const collectOption = (value: string, previous: string[] | undefined): string[] => [
  ...(previous ?? []),
  value,
];

const countFlag = (_value: unknown, previous: number | undefined): number => (previous ?? 0) + 1;

export const createResetCommand = (): Command => {
  const acknowledgeOption = new Option(
    "--acknowledge <reason>",
    "Explicitly attest the risk class for an elevated reset",
  ).argParser(collectOption);
  // Publish completion choices while retaining executor validation for JSON error envelopes.
  acknowledgeOption.argChoices = [...T3_RESET_ACKNOWLEDGE_REASONS];

  return new Command("reset")
    .description("Explicitly clear one verified stale T3 handoff lock or targeted receipt")
    .option(
      "--path <existing-checkout>",
      "Select one existing registered Git checkout root",
      collectOption,
    )
    .option("--lock", "Target only the checkout's shared lock file", countFlag)
    .option("--create", "Target only the checkout's create receipt", countFlag)
    .option("--intent <id>", "Target only one named switch intent receipt", collectOption)
    .option("-n, --dry-run", "Preview targeted reset eligibility without mutating files")
    .option("-j, --json", "Output a structured JSON envelope")
    .option("-y, --yes", "Confirm targeted reset non-interactively")
    .addOption(acknowledgeOption)
    .option(
      "--expected-digest <sha256>",
      "Pin the exact SHA-256 digest of the target file (required for non-interactive elevated resets)",
      collectOption,
    )
    .option(
      "--expected-lock-id <uuid>",
      "Pin the exact lockId UUID v4 when targeting --lock",
      collectOption,
    )
    .option(
      "--t3-reconcile",
      "Allow administrative T3 reads to verify receipt evidence before reset",
    )
    .option(
      "--t3-cli <executable>",
      "T3 executable command or absolute path (requires --t3-reconcile)",
      collectOption,
    )
    .option(
      "--t3-base-dir <absolute-directory>",
      "Selected T3 profile directory (requires --t3-reconcile)",
      collectOption,
    )
    .allowExcessArguments(true)
    .addHelpText(
      "after",
      `
Examples:
  $ aw t3 reset --path /repo/.worktrees/feat --lock --dry-run
  $ aw t3 reset --path /repo/.worktrees/feat --lock --yes
  $ aw t3 reset --path /repo/.worktrees/feat --intent default --dry-run --json
      `,
    )
    .action(async (options: T3ResetCommandOptions, command: Command) => {
      const exitCode = await executeT3Reset(options, command.args);
      // Set exitCode rather than calling process.exit() immediately so large piped JSON flushes.
      process.exitCode = exitCode;
    });
};

const T3_RESET_VALUE_OPTIONS = new Set([
  "--path",
  "--intent",
  "--acknowledge",
  "--expected-digest",
  "--expected-lock-id",
  "--t3-cli",
  "--t3-base-dir",
]);

export const argvRequestsJson = (argv: readonly string[]): boolean => {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") break;
    if (T3_RESET_VALUE_OPTIONS.has(arg)) {
      // Commander consumes the following token as this option's value (even `--` or `-j`).
      index++;
      continue;
    }
    if (arg === "--json" || arg === "-j" || /^-[A-Za-z]*j[A-Za-z]*$/u.test(arg)) {
      return true;
    }
  }
  return false;
};

export const emitT3ResetCliParseError = (
  argv: readonly string[],
  error: unknown,
  hooks: Pick<T3ResetExecutionHooks, "writeStdout" | "writeStderr"> = {},
): number => {
  const isCommanderError = error instanceof CommanderError;
  if (isCommanderError && error.exitCode === ZERO) {
    return ZERO;
  }
  const json = argvRequestsJson(argv);
  const customStdout = hooks.writeStdout !== undefined;
  const writeStdout = hooks.writeStdout ?? ((text: string) => console.log(text));
  const writeStderr = hooks.writeStderr ?? ((text: string) => console.error(text));
  // Screen raw Commander parse errors so supplied unknown options/values cannot echo canaries,
  // while preserving non-Commander runtime failures as T3_RESET_FAILED (exit 1).
  const code = isCommanderError ? "INVALID_OPTIONS" : "T3_RESET_FAILED";
  const exitCode = isCommanderError ? USAGE_EXIT_CODE : 1;
  const message = isCommanderError
    ? "Invalid or incomplete options for `aw t3 reset`. Run `aw t3 reset --help` for supported flags."
    : error instanceof Error && error.message.trim().length > 0
      ? error.message
      : "Unexpected error during T3 reset.";
  return emitOutcome(
    {
      ok: false,
      exitCode,
      error: {
        code,
        message,
        details: {
          mutationOutcome: "unchanged",
          changed: false,
          cleanup: {
            coordLockReleased: null,
            visibleLockReleased: null,
            dirSynced: null,
            sessionCleaned: null,
          },
        },
      },
      warnings: [],
    },
    json,
    writeStdout,
    writeStderr,
    customStdout,
  );
};

export const parseAndExecuteT3ResetArgv = async (
  resetArgs: readonly string[],
  hooks: T3ResetExecutionHooks = {},
): Promise<number> => {
  const cmd = createResetCommand();
  let capturedOptions: T3ResetCommandOptions | undefined;
  let capturedArgs: readonly unknown[] = [];
  cmd.exitOverride();
  cmd.configureOutput({
    writeErr: () => undefined,
    writeOut: () => undefined,
  });
  cmd.action((options: T3ResetCommandOptions, command: Command) => {
    capturedOptions = options;
    capturedArgs = command.args;
  });
  try {
    await cmd.parseAsync(["node", "reset", ...resetArgs], { from: "node" });
  } catch (error) {
    return emitT3ResetCliParseError(resetArgs, error, hooks);
  }
  if (!capturedOptions) {
    return ZERO;
  }
  return await executeT3Reset(capturedOptions, capturedArgs, hooks);
};

export function createCommand(): Command {
  return new Command("t3")
    .description("Manage explicit T3 Code handoff recovery")
    .addCommand(createResetCommand());
}
