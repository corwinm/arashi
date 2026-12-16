import { T3HandoffError } from "./t3-error.ts";
import { projectUsesWorkspace, verifyT3Root, type T3HandoffReceipt } from "./t3-handoff.ts";
import {
  readT3HandoffState,
  identifier,
  receiptModel,
  receiptOptionId,
  sessionModeOption,
  record,
  records,
  resolveT3Selection,
  prepareT3Rpc,
  type JsonObject,
  type T3NativeEnvironment,
  type T3NativeDependencies,
  type t3Http,
} from "./t3-native.ts";

function uncertain(): never {
  throw new T3HandoffError(
    "T3_DISPATCH_UNCERTAIN",
    "No conclusive evidence for the saved thread and user message. Retry only to reconcile the same intent in T3.",
  );
}

function matchesThread(response: JsonObject, receipt: T3HandoffReceipt) {
  const thread = record(record(response.projection).thread);
  return (
    thread.id === receipt.native!.threadId &&
    thread.projectId === receipt.native!.projectId &&
    thread.worktreePath === null &&
    thread.deletedAt === null
  );
}

/** Both the launch response and the HTTP detail snapshot carry a v2 projection. */
export function verifyProjection(response: JsonObject, receipt: T3HandoffReceipt) {
  if (!matchesThread(response, receipt)) uncertain();
  const { threadId, messageId } = receipt.native!;
  const projection = record(response.projection);
  const messages = records(projection.messages).filter((message) => message.id === messageId);
  if (messages.length !== 1 || messages[0]!.role !== "user" || messages[0]!.threadId !== threadId)
    uncertain();
}

export async function launchT3Task(
  receipt: T3HandoffReceipt,
  environment: T3NativeEnvironment,
  dependencies: T3NativeDependencies,
  request: ReturnType<typeof t3Http>,
  token: string,
  prompt: string,
  save: (stage: string) => Promise<void>,
  recheck: () => Promise<void>,
) {
  const { config, projects } = await readT3HandoffState(environment, dependencies, request, token);
  const ids = receipt.native!;
  const preparation = receipt.preparation!;
  const matches = [];
  for (const candidate of projects) {
    if (
      candidate.deletedAt === null &&
      (await projectUsesWorkspace(candidate.workspaceRoot, receipt.workspacePath))
    )
      matches.push(candidate);
    else if (candidate.id === ids.projectId)
      throw new T3HandoffError(
        "T3_PROJECT_CHANGED",
        "Saved T3 project no longer uses this checkout.",
      );
  }
  if (matches.length > 1)
    throw new T3HandoffError(
      "T3_PROJECT_AMBIGUOUS",
      "Multiple T3 projects use this exact checkout. Reconcile them before continuing.",
    );
  const project = matches[0];
  if (
    (preparation.project !== "not-attempted" || ids.phase !== "preparing") &&
    project?.id !== ids.projectId
  )
    throw new T3HandoffError(
      "T3_PREPARATION_UNCERTAIN",
      "The attempted project is missing or changed. Reconcile the saved ID before continuing.",
    );
  if (project) {
    ids.projectId = project.id as string;
    receipt.project = { created: receipt.project.created ?? false, id: ids.projectId, title: null };
    preparation.project = "confirmed";
  }
  if (ids.phase === "accepted") {
    // Historical acceptance survives retention of only a partial message history.
    const detail = await request("/api/orchestration/threads/" + ids.threadId).catch(() => null);
    if (!detail || !matchesThread(detail, receipt))
      throw new T3HandoffError(
        "T3_THREAD_UNAVAILABLE",
        "T3 accepted the task, but the saved thread is unavailable or no longer matches this project. No task was resent.",
      );
    return;
  }
  if (ids.phase === "submitting") {
    const detail = await request("/api/orchestration/threads/" + ids.threadId);
    verifyProjection(detail, receipt);
  } else {
    await verifyT3Root(config.scratchWorkspaceRoot, receipt.workspacePath);
    const pinned = receipt.selection;
    const selection = resolveT3Selection(
      config,
      pinned ? { provider: pinned.instanceId, model: pinned.model } : environment.settings,
      pinned ? { defaultModelSelection: pinned } : project,
      { readiness: true },
    );
    if (
      pinned &&
      (pinned.instanceId !== selection.instanceId ||
        pinned.model !== selection.model ||
        pinned.options.length !== selection.options.length ||
        !pinned.options.every((saved) =>
          selection.options.some(
            (option) => saved.id === option.id && saved.value === option.value,
          ),
        ))
    )
      throw new T3HandoffError(
        "T3_OPTIONS_UNSUPPORTED",
        "The saved T3 model or options changed. Reconcile this intent.",
      );
    const provider = records(config.providers).find((p) => p.instanceId === selection.instanceId)!;
    const modes = provider.supportedRuntimeModes;
    const ceiling = record(record(config.managedPolicy).limits).maxRuntimeMode;
    const ranks: unknown[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];
    if (
      (modes !== undefined && (!Array.isArray(modes) || !modes.includes(receipt.permission))) ||
      (ceiling !== undefined && ranks.indexOf(ceiling) < ranks.indexOf(receipt.permission))
    )
      throw new T3HandoffError(
        "T3_OPTIONS_UNSUPPORTED",
        "The T3 provider or managed policy does not allow the requested permission.",
      );

    // An agent's own mode can bypass T3 runtime approvals. Check every model
    // on the instance, including the synthetic ACP session mode identifier.
    const agentModes = new Set([sessionModeOption]);
    for (const model of records(provider.models)) {
      for (const descriptor of records(record(model.capabilities).optionDescriptors)) {
        if (descriptor.role === "mode") agentModes.add(descriptor.id as string);
      }
    }
    if (
      receipt.permission !== "full-access" &&
      selection.options.some((option) => agentModes.has(option.id))
    )
      throw new T3HandoffError(
        "T3_OPTIONS_UNSUPPORTED",
        "The selected provider mode can bypass approvals. Choose a model without a session mode override.",
      );
    if (
      !receiptModel(selection.model) ||
      selection.options.some(
        (option) =>
          !receiptOptionId(option.id) ||
          (typeof option.value !== "boolean" && !identifier(option.value)),
      )
    )
      throw new T3HandoffError(
        "T3_OPTIONS_UNSUPPORTED",
        "The selected T3 model or options cannot be safely recorded for recovery.",
      );
    receipt.selection = pinned ?? selection;
    await save("selection");
    if (!project) {
      preparation.project = "requesting";
      await save("project-requesting");
      try {
        await recheck();
      } catch (error) {
        // The caller persists the failed state. Never roll back after a request starts.
        preparation.project = "not-attempted";
        throw error;
      }
      const created = await request("/api/projects/mutate", {
        type: "project.create",
        commandId: "arashi-project-" + ids.projectId,
        projectId: ids.projectId,
        title: receipt.branch,
        workspaceRoot: receipt.workspacePath,
        createWorkspaceRootIfMissing: false,
      });
      if (
        created.id !== ids.projectId ||
        created.deletedAt !== null ||
        !(await projectUsesWorkspace(created.workspaceRoot, receipt.workspacePath))
      )
        throw new T3HandoffError(
          "T3_PROJECT_CHANGED",
          "T3 did not confirm the exact project ID and checkout.",
        );
      receipt.project = { created: true, id: ids.projectId, title: null };
      preparation.project = "confirmed";
      await save("project-confirmed");
    }
    const payload = {
      commandId: "arashi-turn-" + ids.messageId,
      threadId: ids.threadId,
      projectId: ids.projectId,
      title: receipt.branch,
      modelSelection: receipt.selection,
      runtimeMode: receipt.permission,
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { messageId: ids.messageId, text: prompt, attachments: [] },
    };
    const launch = dependencies.launchThread;
    const invoke = launch
      ? () => launch(payload)
      : await prepareT3Rpc(environment.origin, request, "orchestration.launchThread", payload);
    preparation.thread = "requesting";
    ids.phase = "submitting";
    await save("submitting");
    try {
      await recheck();
    } catch (error) {
      preparation.thread = "not-attempted";
      ids.phase = "preparing";
      throw error;
    }
    const result = await invoke();
    if (result.threadId !== ids.threadId || result.resumed !== false) uncertain();
    verifyProjection(result, receipt);
  }
  preparation.thread = "confirmed";
  receipt.thread = { id: ids.threadId, title: null };
  ids.phase = "accepted";
  receipt.status = "succeeded";
  receipt.dispatch = { status: "succeeded" };
  delete receipt.error;
}
