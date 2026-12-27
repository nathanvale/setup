import {
  detectHarnessFromRawText,
  detectHarnessFromValue,
  formatDenyJson,
  type HookHarness,
  type HookIo,
} from "../hook-payload";
import {
  checkMergeBashCommand,
  type MergeScriptInvocation,
} from "./merge-command";
import {
  checkConnectorTool,
  checkStandingPermission,
  isPlainRecord,
  MERGE_PR_REPAIR,
  type MergeCheckVerdict,
  MISTAKE_GUARD_LIMIT,
} from "./merge-policy";
import { checkSessionTypedYes } from "./merge-session";

export interface MergeSafetyRuntimeDeps {
  readonly readStdin?: () => Promise<string>;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

export interface MergeToolCallInput {
  readonly toolName: string;
  readonly toolInput: Record<string, unknown> | undefined;
  readonly cwd: string | null;
  readonly transcriptPath: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

interface ParsedMergeHookPayload {
  readonly harness: HookHarness;
  readonly eventName: string | undefined;
  readonly toolName: string;
  readonly toolInput: Record<string, unknown> | undefined;
  readonly cwd: string | null;
  readonly transcriptPath: string | undefined;
}

function readRunCommandInput(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return typeof args?.CommandLine === "string"
    ? { command: args.CommandLine }
    : {};
}

function parseMergeHookPayload(value: unknown): ParsedMergeHookPayload | null {
  if (!isPlainRecord(value)) return null;

  if (Object.hasOwn(value, "toolCall")) {
    const toolCall = value.toolCall;
    if (!isPlainRecord(toolCall) || typeof toolCall.name !== "string") {
      return null;
    }
    const cwd = typeof value.cwd === "string" ? value.cwd : null;
    const eventName =
      typeof value.hookEventName === "string" ? value.hookEventName : undefined;
    const args = isPlainRecord(toolCall.args) ? toolCall.args : undefined;
    const toolName = toolCall.name === "run_command" ? "Bash" : toolCall.name;
    const toolInput =
      toolCall.name === "run_command"
        ? readRunCommandInput(args)
        : args;
    const transcriptPath =
      typeof value.transcript_path === "string"
        ? value.transcript_path
        : undefined;
    return {
      harness: "antigravity",
      eventName,
      toolName,
      toolInput,
      cwd,
      transcriptPath,
    };
  }

  if (typeof value.tool_name !== "string") return null;
  if (value.tool_input !== undefined && !isPlainRecord(value.tool_input)) {
    return null;
  }
  const cwd = typeof value.cwd === "string" ? value.cwd : null;
  const eventName =
    typeof value.hook_event_name === "string"
      ? value.hook_event_name
      : undefined;
  const transcriptPath =
    typeof value.transcript_path === "string"
      ? value.transcript_path
      : undefined;

  return {
    harness: "claude-or-codex",
    eventName,
    toolName: value.tool_name,
    toolInput: isPlainRecord(value.tool_input) ? value.tool_input : undefined,
    cwd,
    transcriptPath,
  };
}

function verifyMergeScriptInvocation(
  invocation: MergeScriptInvocation,
  input: MergeToolCallInput,
): MergeCheckVerdict {
  const repository = invocation.repository?.trim();
  const rawNumber = invocation.pullRequestNumber?.trim();
  const why = invocation.why;

  if (!repository || repository.length === 0) {
    return {
      decision: "refuse",
      cause: "refused: merge-pr.sh requires REPO, NUMBER, and WHY arguments.",
      repair: MERGE_PR_REPAIR,
    };
  }

  if (!rawNumber || !/^\d+$/.test(rawNumber)) {
    return {
      decision: "refuse",
      cause: `refused: merge-pr.sh requires a numeric pull request NUMBER for ${repository}.`,
      repair: MERGE_PR_REPAIR,
    };
  }

  const pullRequestNumber = Number.parseInt(rawNumber, 10);
  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) {
    return {
      decision: "refuse",
      cause: `refused: merge-pr.sh requires a positive pull request NUMBER for ${repository}.`,
      repair: MERGE_PR_REPAIR,
    };
  }

  const now = input.now ?? (() => new Date());
  const standing = checkStandingPermission({
    repository,
    env: input.env,
    now,
  });
  if (standing.status === "allowed") {
    return { decision: "allow" };
  }

  if (standing.status === "malformed") {
    return {
      decision: "refuse",
      cause: `refused: merge of ${repository}#${pullRequestNumber} cannot be checked: the ${standing.detail}, so neither standing permission nor a typed yes is trusted.`,
      repair: `fix ${standing.path} so it holds a JSON array of { "repository", "from", "until" (optional), "source" } entries, or move it aside if it is not wanted, then run the merge again.`,
    };
  }

  if (!why || why.trim().length === 0) {
    return {
      decision: "refuse",
      cause: `refused: merge of ${repository}#${pullRequestNumber} is missing WHY with Nathan's quoted words.`,
      repair: `ask Nathan in this session, then run \`tools/merge-pr.sh ${repository} ${pullRequestNumber} 'Nathan 19:26: "Yes, merge ${pullRequestNumber}"'\` with his exact words.`,
    };
  }

  return checkSessionTypedYes({
    repository,
    pullRequestNumber,
    why,
    transcriptPath: input.transcriptPath,
  });
}

export function checkMergeToolCall(
  input: MergeToolCallInput,
): MergeCheckVerdict {
  if (input.toolName === "Bash") {
    const command = input.toolInput?.command;
    if (typeof command !== "string") {
      return {
        decision: "refuse",
        cause:
          "refused: the Bash tool input has no command string, so merge-safety cannot check what would run.",
        repair:
          "send the shell command as a string in the tool input's `command` field (or `CommandLine` for run_command)",
      };
    }
    return checkMergeBashCommand({
      command,
      cwd: input.cwd,
      checkMergeScript: (invocation) =>
        verifyMergeScriptInvocation(invocation, input),
    });
  }

  return checkConnectorTool(input.toolName, input.toolInput);
}

function emitRefusal(
  cause: string,
  repair: string,
  harness: HookHarness,
  io: HookIo,
): number {
  const message = `${cause} Repair: ${repair.replace(/\.$/, "")}. ${MISTAKE_GUARD_LIMIT}`;
  io.writeStderr(`${message}\n`);
  io.writeStdout(`${formatDenyJson(message, harness)}\n`);
  return harness === "antigravity" ? 0 : 2;
}

export async function runMergeSafetyHook(
  deps: MergeSafetyRuntimeDeps = {},
): Promise<number> {
  const readStdin = deps.readStdin ?? (() => Bun.stdin.text());
  const io: HookIo = {
    writeStdout: deps.writeStdout ?? ((text) => process.stdout.write(text)),
    writeStderr: deps.writeStderr ?? ((text) => process.stderr.write(text)),
  };
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  let harness: HookHarness = "claude-or-codex";

  try {
    const rawText = await readStdin();
    harness = detectHarnessFromRawText(rawText);

    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch {
      return emitRefusal(
        "refused: malformed hook payload in merge-safety.",
        MERGE_PR_REPAIR,
        harness,
        io,
      );
    }

    harness = detectHarnessFromValue(raw);
    const payload = parseMergeHookPayload(raw);
    if (payload === null) {
      return emitRefusal(
        "refused: malformed hook payload in merge-safety.",
        MERGE_PR_REPAIR,
        harness,
        io,
      );
    }
    harness = payload.harness;

    if (
      payload.eventName !== undefined &&
      payload.eventName !== "PreToolUse"
    ) {
      return 0;
    }

    const verdict = checkMergeToolCall({
      toolName: payload.toolName,
      toolInput: payload.toolInput,
      cwd: payload.cwd,
      transcriptPath: payload.transcriptPath,
      env,
      now,
    });
    if (verdict.decision === "refuse") {
      return emitRefusal(verdict.cause, verdict.repair, harness, io);
    }
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return emitRefusal(
      `refused: merge-safety internal error (${detail}).`,
      MERGE_PR_REPAIR,
      harness,
      io,
    );
  }
}

if (import.meta.main) {
  process.exitCode = await runMergeSafetyHook();
}
