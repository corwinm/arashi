#!/usr/bin/env bun
import { closeSync } from "fs";
import { buildProgram } from "./cli-program.ts";
import { argvRequestsJson, emitT3ResetCliParseError } from "./commands/t3.ts";

// FZF compatibility: close stdin only for list when piping output.
const argv = process.argv.slice(2);
let command = "";
for (const arg of argv) {
  if (arg.startsWith("-")) {
    continue;
  }
  command = arg;
  break;
}
if (!process.stdout.isTTY && command === "list") {
  try {
    closeSync(0);
  } catch {
    try {
      process.stdin.pause();
      process.stdin.destroy();
    } catch {
      // stdin closing is best-effort
    }
  }
}

const program = buildProgram();
const isT3Reset = argv[0] === "t3" && argv[1] === "reset";
if (isT3Reset) {
  const t3Cmd = program.commands.find((candidate) => candidate.name() === "t3");
  const resetCmd = t3Cmd?.commands.find((candidate) => candidate.name() === "reset");
  if (resetCmd) {
    resetCmd.exitOverride();
    if (argvRequestsJson(argv.slice(2))) {
      resetCmd.configureOutput({ writeErr: () => undefined });
    }
  }
  try {
    await program.parseAsync();
  } catch (error) {
    process.exitCode = emitT3ResetCliParseError(argv.slice(2), error);
  }
} else {
  program.parse();
}
