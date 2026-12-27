import { parseSshInvocation } from "../delete-safety/delete-command";
import { GH_GLOBAL_OPTIONS_WITH_VALUE } from "../git-safety/git-policy";
import {
  extractCommandSubstitutions,
  extractWrappedShellCommand,
  getCommandWords,
  normalizeExecutableName,
  tokenizeShell,
} from "../git-safety/shell-tokenizer";
import { MERGE_PR_REPAIR, type MergeCheckVerdict } from "./merge-policy";
import {
  checkGhApiArgs,
  checkHttpClientCommand,
  HTTP_CLIENT_EXECUTABLES,
  type ParsedSegment,
} from "./merge-request";

export interface MergeScriptInvocation {
  readonly repository: string | undefined;
  readonly pullRequestNumber: string | undefined;
  readonly why: string | undefined;
}

export interface MergeCommandOptions {
  readonly command: string;
  readonly cwd: string | null;
  readonly checkMergeScript?: (
    invocation: MergeScriptInvocation,
  ) => MergeCheckVerdict;
}

const MAX_DEPTH = 6;
const LEADING_CONTROL_FLOW_KEYWORD =
  /^(?:if|then|elif|else|fi|while|until|do|done|esac|!)(?=\s|$)/;
const MERGE_FALLBACK_PATTERN =
  /\b(?:gh|ghh|merge-pr\.sh|mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b|\/pulls\/\d+\/merge/i;
const SHELL_SCRIPT_RUNNERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

function stripLeadingControlFlowKeywords(segment: string): string {
  let current = segment.trim();
  while (current.length > 0) {
    const match = current.match(LEADING_CONTROL_FLOW_KEYWORD);
    if (!match) break;
    current = current.slice(match[0].length).trimStart();
  }
  return current;
}

function splitSegmentsWithContext(command: string): {
  readonly segments: readonly ParsedSegment[];
  readonly unbalanced: boolean;
} {
  const { tokens, unbalanced } = tokenizeShell(command);
  const segments: ParsedSegment[] = [];
  let currentText = "";
  let currentHeredocs: string[] = [];
  let pendingPipeSource: string | null = null;

  const flush = (nextPipeSource: string | null): void => {
    const normalized = stripLeadingControlFlowKeywords(currentText);
    if (normalized.length > 0) {
      segments.push({
        text: normalized,
        heredocBodies: currentHeredocs,
        pipedFrom: pendingPipeSource,
      });
      pendingPipeSource = nextPipeSource === "|" ? normalized : null;
    } else if (nextPipeSource !== "|") {
      pendingPipeSource = null;
    }
    currentText = "";
    currentHeredocs = [];
  };

  for (const token of tokens) {
    if (token.type === "operator") {
      flush(token.value);
    } else if (token.type === "heredoc-body") {
      if (currentText.trim().length > 0) {
        currentHeredocs.push(token.value);
      } else if (segments.length > 0) {
        const last = segments[segments.length - 1];
        if (last) {
          segments[segments.length - 1] = {
            ...last,
            heredocBodies: [...last.heredocBodies, token.value],
          };
        }
      }
    } else {
      currentText += token.value;
    }
  }
  flush(null);

  return { segments, unbalanced };
}

function parseBooleanFlagValue(rawValue: string): boolean {
  const normalized = rawValue.trim().toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "f";
}

function extractGhArgs(
  words: readonly string[],
  cmdIndex: number,
): readonly string[] | null {
  const head = normalizeExecutableName(words[cmdIndex] ?? null);
  if (head === "gh") {
    return words.slice(cmdIndex + 1);
  }
  if (head === "ghh") {
    if (words[cmdIndex + 1] !== "exec") return null;
    const dashIndex = words.indexOf("--", cmdIndex + 2);
    if (dashIndex === -1) return null;
    const afterDash = words.slice(dashIndex + 1);
    if (normalizeExecutableName(afterDash[0] ?? null) === "gh") {
      return afterDash.slice(1);
    }
    return afterDash;
  }
  return null;
}

function skipGhGlobalOptions(args: readonly string[], start: number): number {
  let i = start;
  while (i < args.length) {
    const word = args[i] ?? "";
    if (word === "--" || !word.startsWith("-")) return i;
    if (word.includes("=")) {
      i++;
      continue;
    }
    i += GH_GLOBAL_OPTIONS_WITH_VALUE.has(word) ? 2 : 1;
  }
  return i;
}

function checkGhPrArgs(afterPr: readonly string[]): MergeCheckVerdict {
  const preActionFlags: string[] = [];
  let action: string | null = null;
  let actionIndex = -1;

  for (let i = 0; i < afterPr.length; i++) {
    const word = afterPr[i] ?? "";
    if (word === "--") return { decision: "allow" };
    if (!word.startsWith("-")) {
      action = word;
      actionIndex = i;
      break;
    }
    preActionFlags.push(word);
    if (
      !word.includes("=") &&
      GH_GLOBAL_OPTIONS_WITH_VALUE.has(word) &&
      i + 1 < afterPr.length
    ) {
      preActionFlags.push(afterPr[i + 1] ?? "");
      i++;
    }
  }

  if (action !== "merge") return { decision: "allow" };

  const allFlags = [...preActionFlags, ...afterPr.slice(actionIndex + 1)];
  let disableAuto = false;
  let enableAuto = false;

  for (const flag of allFlags) {
    if (flag === "--") break;
    if (flag === "--disable-auto") {
      disableAuto = true;
    } else if (flag.startsWith("--disable-auto=")) {
      disableAuto = parseBooleanFlagValue(flag.slice("--disable-auto=".length));
    } else if (flag === "--auto") {
      enableAuto = true;
    } else if (flag.startsWith("--auto=")) {
      enableAuto = parseBooleanFlagValue(flag.slice("--auto=".length));
    }
  }

  if (disableAuto && !enableAuto) {
    return { decision: "allow" };
  }

  return {
    decision: "refuse",
    cause: "refused: direct `gh pr merge` is not allowed.",
    repair: MERGE_PR_REPAIR,
  };
}

function checkGhInvocation(
  ghArgs: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  const subIndex = skipGhGlobalOptions(ghArgs, 0);
  const subcommand = ghArgs[subIndex];
  if (subcommand === "pr") {
    return checkGhPrArgs(ghArgs.slice(subIndex + 1));
  }
  if (subcommand === "api") {
    return checkGhApiArgs(ghArgs.slice(subIndex + 1), cwd, segment);
  }
  return { decision: "allow" };
}

function extractMergeScriptInvocation(
  exe: string | null,
  args: readonly string[],
): MergeScriptInvocation | null {
  if (exe === "merge-pr.sh") {
    return {
      repository: args[0],
      pullRequestNumber: args[1],
      why: args[2],
    };
  }
  if (exe !== null && SHELL_SCRIPT_RUNNERS.has(exe)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (arg === "-c" || arg === "--command") return null;
      if (arg === "--") {
        const script = args[i + 1];
        if (normalizeExecutableName(script ?? null) === "merge-pr.sh") {
          return {
            repository: args[i + 2],
            pullRequestNumber: args[i + 3],
            why: args[i + 4],
          };
        }
        return null;
      }
      if (arg.startsWith("-")) continue;
      if (normalizeExecutableName(arg) === "merge-pr.sh") {
        return {
          repository: args[i + 1],
          pullRequestNumber: args[i + 2],
          why: args[i + 3],
        };
      }
      return null;
    }
  }
  return null;
}

function checkSegment(
  segment: ParsedSegment,
  options: MergeCommandOptions,
  depth: number,
): MergeCheckVerdict {
  const { words, cmdIndex, head } = getCommandWords(segment.text);

  if (cmdIndex >= 0 && head) {
    const exe = normalizeExecutableName(head);
    const args = words.slice(cmdIndex + 1);
    const mergeScript = extractMergeScriptInvocation(exe, args);

    if (mergeScript !== null) {
      if (options.checkMergeScript) {
        const verdict = options.checkMergeScript(mergeScript);
        if (verdict.decision === "refuse") return verdict;
      }
    } else {
      const ghArgs = extractGhArgs(words, cmdIndex);
      if (ghArgs !== null) {
        const ghVerdict = checkGhInvocation(ghArgs, options.cwd, segment);
        if (ghVerdict.decision === "refuse") return ghVerdict;
      } else if (exe !== null && HTTP_CLIENT_EXECUTABLES.has(exe)) {
        const httpVerdict = checkHttpClientCommand(
          exe,
          args,
          options.cwd,
          segment,
        );
        if (httpVerdict.decision === "refuse") return httpVerdict;
      } else if (exe === "ssh") {
        const ssh = parseSshInvocation(words, cmdIndex);
        if (ssh) {
          const remoteVerdict = checkCommandAtDepth(
            ssh.remoteCommand,
            { ...options, cwd: null },
            depth + 1,
          );
          if (remoteVerdict.decision === "refuse") return remoteVerdict;
        }
      }
    }
  }

  const wrapped = extractWrappedShellCommand(segment.text);
  if (wrapped) {
    const wrappedVerdict = checkCommandAtDepth(wrapped, options, depth + 1);
    if (wrappedVerdict.decision === "refuse") return wrappedVerdict;
  }

  for (const nested of extractCommandSubstitutions(segment.text)) {
    const nestedVerdict = checkCommandAtDepth(nested, options, depth + 1);
    if (nestedVerdict.decision === "refuse") return nestedVerdict;
  }

  return { decision: "allow" };
}

function checkCommandAtDepth(
  command: string,
  options: MergeCommandOptions,
  depth: number,
): MergeCheckVerdict {
  if (depth > MAX_DEPTH) {
    return MERGE_FALLBACK_PATTERN.test(command)
      ? {
          decision: "refuse",
          cause:
            "refused: shell nesting is too deep to verify this merge command safely.",
          repair: MERGE_PR_REPAIR,
        }
      : { decision: "allow" };
  }

  const { segments, unbalanced } = splitSegmentsWithContext(command);
  if (unbalanced) {
    return MERGE_FALLBACK_PATTERN.test(command)
      ? {
          decision: "refuse",
          cause:
            "refused: shell syntax is unbalanced and cannot be verified safely.",
          repair: MERGE_PR_REPAIR,
        }
      : { decision: "allow" };
  }

  for (const segment of segments) {
    const verdict = checkSegment(segment, options, depth);
    if (verdict.decision === "refuse") return verdict;
  }

  return { decision: "allow" };
}

export function checkMergeBashCommand(
  options: MergeCommandOptions,
): MergeCheckVerdict {
  return checkCommandAtDepth(options.command, options, 0);
}
