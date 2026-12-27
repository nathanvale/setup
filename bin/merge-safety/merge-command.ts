import { parseSshInvocation } from "../delete-safety/delete-command";
import { GH_GLOBAL_OPTIONS_WITH_VALUE } from "../git-safety/git-policy";
import {
  extractCommandSubstitutions,
  extractWrappedShellCommand,
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";
import { MERGE_PR_REPAIR, type MergeCheckVerdict } from "./merge-policy";
import {
  checkGhApiArgs,
  checkHttpClientCommand,
  HTTP_CLIENT_EXECUTABLES,
  type ParsedSegment,
} from "./merge-request";
import {
  cloneShellBindings,
  createShellBindings,
  expandTrackedInvocation,
  extractShellInterpreterCommand,
  hasMergeSignature,
  isShellFlagClusterWithC,
  isTextOnlyProgramSegment,
  recordArrayBinding,
  recordFunctionBinding,
  recordScalarBindings,
  SHELL_INTERPRETERS,
  type ShellBindings,
} from "./merge-bindings";
import { parseShellStatements } from "./merge-shell";
import {
  extractAdditionalWrappedCommand,
  isHeredocExecConsumer,
  isQuotedArgExecProgram,
  isWrappedHeredocRunner,
  stripQuotedArgumentText,
} from "./merge-text";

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
const SHELL_SCRIPT_RUNNERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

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
      if (
        arg === "-c" ||
        arg === "--command" ||
        isShellFlagClusterWithC(arg)
      ) {
        return null;
      }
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

function checkSegmentBackstop(
  segment: ParsedSegment,
  words: readonly string[],
  cmdIndex: number,
  pipedTo: string | null,
  bindings: ShellBindings,
  attributed: boolean,
): MergeCheckVerdict {
  if (attributed) {
    if (
      segment.heredocBodies.length > 0 &&
      isWrappedHeredocRunner(words, cmdIndex, pipedTo, bindings) &&
      segment.heredocBodies.some((body) => hasMergeSignature(body))
    ) {
      return {
        decision: "refuse",
        cause: "refused: a merge could not be ruled out.",
        repair: MERGE_PR_REPAIR,
      };
    }
    return { decision: "allow" };
  }

  const checkHeredocs = isHeredocExecConsumer(
    words,
    cmdIndex,
    pipedTo,
    bindings,
  );
  const checkQuotedArgs = isQuotedArgExecProgram(
    words,
    cmdIndex,
    pipedTo,
    bindings,
  );
  const textToCheck = checkQuotedArgs
    ? segment.text
    : stripQuotedArgumentText(segment.text);
  const holdsSignature =
    hasMergeSignature(textToCheck) ||
    (checkHeredocs &&
      segment.heredocBodies.some((body) => hasMergeSignature(body)));
  if (!holdsSignature) return { decision: "allow" };
  return {
    decision: "refuse",
    cause: "refused: a merge could not be ruled out.",
    repair: MERGE_PR_REPAIR,
  };
}

function checkSegment(
  segment: ParsedSegment,
  pipedTo: string | null,
  options: MergeCommandOptions,
  depth: number,
  bindings: ShellBindings,
): MergeCheckVerdict {
  const { words, cmdIndex, head } = getCommandWords(segment.text);
  let attributed = false;

  if (recordScalarBindings(words, bindings)) {
    attributed = true;
  } else if (cmdIndex >= 0 && head) {
    const exe = normalizeExecutableName(head);
    const args = words.slice(cmdIndex + 1);
    const mergeScript = extractMergeScriptInvocation(exe, args);

    if (mergeScript !== null) {
      attributed = true;
      if (options.checkMergeScript) {
        const verdict = options.checkMergeScript(mergeScript);
        if (verdict.decision === "refuse") return verdict;
      }
    } else {
      const expandedList = expandTrackedInvocation(words, cmdIndex, bindings);
      const ghArgsList: (readonly string[])[] = [];
      if (expandedList.length > 0) {
        for (const expanded of expandedList) {
          const extracted = extractGhArgs(expanded, 0);
          if (extracted !== null) ghArgsList.push(extracted);
        }
      } else {
        const direct = extractGhArgs(words, cmdIndex);
        if (direct !== null) ghArgsList.push(direct);
      }
      if (ghArgsList.length > 0) {
        attributed = true;
        for (const ghArgs of ghArgsList) {
          const ghVerdict = checkGhInvocation(ghArgs, options.cwd, segment);
          if (ghVerdict.decision === "refuse") return ghVerdict;
        }
      } else if (exe !== null && HTTP_CLIENT_EXECUTABLES.has(exe)) {
        attributed = true;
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
          attributed = true;
          const remoteVerdict = checkCommandAtDepth(
            ssh.remoteCommand,
            { ...options, cwd: null },
            depth + 1,
            createShellBindings(),
          );
          if (remoteVerdict.decision === "refuse") return remoteVerdict;
        }
      } else if (exe !== null && SHELL_INTERPRETERS.has(exe)) {
        const shellWrapped = extractShellInterpreterCommand(exe, args);
        if (shellWrapped !== null) {
          attributed = true;
          const wrappedVerdict = checkCommandAtDepth(
            shellWrapped,
            options,
            depth + 1,
            cloneShellBindings(bindings),
          );
          if (wrappedVerdict.decision === "refuse") return wrappedVerdict;
        }
      } else {
        const wrapped =
          extractWrappedShellCommand(segment.text) ??
          (exe !== null
            ? extractAdditionalWrappedCommand(exe, args, cmdIndex, segment.text)
            : null);
        if (wrapped) {
          attributed = true;
          const wrappedVerdict = checkCommandAtDepth(
            wrapped,
            options,
            depth + 1,
            cloneShellBindings(bindings),
          );
          if (wrappedVerdict.decision === "refuse") return wrappedVerdict;
        }
      }
    }
  }

  for (const nested of extractCommandSubstitutions(segment.text)) {
    const nestedVerdict = checkCommandAtDepth(
      nested,
      options,
      depth + 1,
      cloneShellBindings(bindings),
    );
    if (nestedVerdict.decision === "refuse") return nestedVerdict;
  }

  if (!attributed && isTextOnlyProgramSegment(segment.text, pipedTo, bindings)) {
    attributed = true;
  }

  return checkSegmentBackstop(
    segment,
    words,
    cmdIndex,
    pipedTo,
    bindings,
    attributed,
  );
}

function checkCommandAtDepth(
  command: string,
  options: MergeCommandOptions,
  depth: number,
  bindings: ShellBindings,
): MergeCheckVerdict {
  if (depth > MAX_DEPTH) {
    return hasMergeSignature(command)
      ? {
          decision: "refuse",
          cause:
            "refused: shell nesting is too deep to verify this merge command safely.",
          repair: MERGE_PR_REPAIR,
        }
      : { decision: "allow" };
  }

  const { statements, unbalanced } = parseShellStatements(command);
  if (unbalanced) {
    return hasMergeSignature(command)
      ? {
          decision: "refuse",
          cause:
            "refused: shell syntax is unbalanced and cannot be verified safely.",
          repair: MERGE_PR_REPAIR,
        }
      : { decision: "allow" };
  }

  for (const statement of statements) {
    if (statement.kind === "function-def") {
      recordFunctionBinding(statement.name, statement.bodySegments, bindings);
      for (const bodySeg of statement.bodySegments) {
        const bodyVerdict = checkSegment(
          bodySeg,
          null,
          options,
          depth,
          bindings,
        );
        if (bodyVerdict.decision === "refuse") return bodyVerdict;
      }
      continue;
    }

    if (statement.kind === "array-assign") {
      recordArrayBinding(statement.name, statement.rawElementsText, bindings);
      for (const nested of extractCommandSubstitutions(
        statement.rawElementsText,
      )) {
        const nestedVerdict = checkCommandAtDepth(
          nested,
          options,
          depth + 1,
          cloneShellBindings(bindings),
        );
        if (nestedVerdict.decision === "refuse") return nestedVerdict;
      }
      continue;
    }

    const verdict = checkSegment(
      statement.segment,
      statement.pipedTo,
      options,
      depth,
      bindings,
    );
    if (verdict.decision === "refuse") return verdict;
  }

  return { decision: "allow" };
}

export function checkMergeBashCommand(
  options: MergeCommandOptions,
): MergeCheckVerdict {
  return checkCommandAtDepth(
    options.command,
    options,
    0,
    createShellBindings(),
  );
}
