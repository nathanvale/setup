import { parseSshInvocation } from "../delete-safety/delete-command";
import { GH_GLOBAL_OPTIONS_WITH_VALUE } from "../git-safety/git-policy";
import { extractGhArgs, skipGhGlobalOptions } from "./merge-gh-args";
import {
  extractCommandSubstitutions,
  extractWrappedShellCommand,
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";
import {
  MERGE_PR_REPAIR,
  type MergeCheckVerdict,
  UNSENT_MERGE_WORDS_CAUSE,
  UNSENT_MERGE_WORDS_REPAIR,
} from "./merge-policy";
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
  substituteScalarVariables,
  substituteScalarWords,
} from "./merge-bindings";
import { commandMaySendToGitHub } from "./merge-route";
import { parseShellStatements } from "./merge-shell";
import {
  extractAdditionalWrappedCommand,
  isHeredocExecConsumer,
  isQuotedArgExecProgram,
  isShellStdinRunner,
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

interface CommandScanOptions extends MergeCommandOptions {
  readonly maySend: boolean;
}

const MAX_DEPTH = 6;
const SHELL_SCRIPT_RUNNERS = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "source",
  ".",
]);

function parseBooleanFlagValue(rawValue: string): boolean {
  const normalized = rawValue.trim().toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "f";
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
      if (arg === "-o" || arg === "+o") {
        i++;
        continue;
      }
      if (arg.startsWith("-") || arg.startsWith("+")) continue;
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

const MERGE_WORDS_VERDICT: MergeCheckVerdict = {
  decision: "refuse",
  cause: UNSENT_MERGE_WORDS_CAUSE,
  repair: UNSENT_MERGE_WORDS_REPAIR,
};

function extractEchoOrPrintfArgs(segmentText: string): string | null {
  const { words, cmdIndex, head } = getCommandWords(segmentText);
  const exe = normalizeExecutableName(head);
  if (cmdIndex < 0 || (exe !== "echo" && exe !== "printf")) return null;
  const args = words.slice(cmdIndex + 1);
  let start = 0;
  if (exe === "echo") {
    while (start < args.length && /^-[neE]+$/.test(args[start] ?? "")) {
      start++;
    }
  }
  const joined = args.slice(start).join(" ").trim();
  return joined.length > 0 ? joined : null;
}

function collectXargsStdinChunks(segment: ParsedSegment): readonly string[] {
  const chunks: string[] = [
    ...segment.heredocBodies,
    ...segment.herestringBodies,
  ];
  if (segment.pipedFrom !== null) {
    const printed = extractEchoOrPrintfArgs(segment.pipedFrom);
    if (printed !== null) chunks.push(printed);
  }
  return chunks;
}

function checkExpandedInvocationWords(
  expanded: readonly string[],
  segment: ParsedSegment,
  options: CommandScanOptions,
  depth: number,
  bindings: ShellBindings,
): { readonly attributed: boolean; readonly verdict: MergeCheckVerdict } {
  const head = expanded[0] ?? null;
  const exe = normalizeExecutableName(head);
  const args = expanded.slice(1);
  const mergeScript = extractMergeScriptInvocation(exe, args);
  if (mergeScript !== null) {
    if (options.checkMergeScript) {
      const verdict = options.checkMergeScript(mergeScript);
      if (verdict.decision === "refuse") {
        return { attributed: true, verdict };
      }
    }
    return { attributed: true, verdict: { decision: "allow" } };
  }
  const ghArgs = extractGhArgs(expanded, 0);
  if (ghArgs !== null) {
    return {
      attributed: true,
      verdict: checkGhInvocation(ghArgs, options.cwd, segment),
    };
  }
  if (exe !== null && HTTP_CLIENT_EXECUTABLES.has(exe)) {
    return {
      attributed: true,
      verdict: checkHttpClientCommand(exe, args, options.cwd, segment),
    };
  }
  if (exe !== null && SHELL_INTERPRETERS.has(exe)) {
    const shellWrapped = extractShellInterpreterCommand(exe, args);
    if (shellWrapped !== null) {
      return {
        attributed: true,
        verdict: checkCommandAtDepth(
          shellWrapped,
          options,
          depth + 1,
          cloneShellBindings(bindings),
        ),
      };
    }
  }
  return { attributed: false, verdict: { decision: "allow" } };
}

function checkSegmentBackstop(
  segment: ParsedSegment,
  words: readonly string[],
  cmdIndex: number,
  pipelineTail: readonly string[],
  bindings: ShellBindings,
  attributed: boolean,
  maySend: boolean,
): MergeCheckVerdict {
  if (!maySend) return { decision: "allow" };
  const inlineBodies = [...segment.heredocBodies, ...segment.herestringBodies];
  if (attributed) {
    if (
      inlineBodies.length > 0 &&
      isWrappedHeredocRunner(words, cmdIndex, pipelineTail, bindings) &&
      inlineBodies.some((body) => hasMergeSignature(body))
    ) {
      return MERGE_WORDS_VERDICT;
    }
    return { decision: "allow" };
  }

  const checkHeredocs = isHeredocExecConsumer(
    words,
    cmdIndex,
    pipelineTail,
    bindings,
  );
  const checkQuotedArgs = isQuotedArgExecProgram(
    words,
    cmdIndex,
    pipelineTail,
    bindings,
  );
  const textToCheck = checkQuotedArgs
    ? segment.text
    : stripQuotedArgumentText(segment.text);
  const holdsSignature =
    hasMergeSignature(textToCheck) ||
    (checkHeredocs && inlineBodies.some((body) => hasMergeSignature(body)));
  if (!holdsSignature) return { decision: "allow" };
  return MERGE_WORDS_VERDICT;
}

function checkSegment(
  segment: ParsedSegment,
  pipelineTail: readonly string[],
  options: CommandScanOptions,
  depth: number,
  bindings: ShellBindings,
): MergeCheckVerdict {
  const { words: rawWords, cmdIndex, head: rawHead } = getCommandWords(
    segment.text,
  );
  let attributed = false;

  if (recordScalarBindings(rawWords, bindings)) {
    attributed = true;
  } else if (cmdIndex >= 0 && rawHead) {
    const words = substituteScalarWords(rawWords, bindings);
    const head = words[cmdIndex] ?? rawHead;
    const resolvedSegment: ParsedSegment =
      segment.pipedFrom !== null
        ? {
            ...segment,
            pipedFrom: substituteScalarVariables(segment.pipedFrom, bindings),
          }
        : segment;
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
      const expandedList = expandTrackedInvocation(rawWords, cmdIndex, bindings).map(
        (expanded) => substituteScalarWords(expanded, bindings),
      );
      if (expandedList.length > 0) {
        for (const expanded of expandedList) {
          const result = checkExpandedInvocationWords(
            expanded,
            resolvedSegment,
            options,
            depth,
            bindings,
          );
          if (result.attributed) attributed = true;
          if (result.verdict.decision === "refuse") return result.verdict;
        }
      } else {
        const direct = extractGhArgs(words, cmdIndex);
        if (direct !== null) {
          attributed = true;
          const ghVerdict = checkGhInvocation(
            direct,
            options.cwd,
            resolvedSegment,
          );
          if (ghVerdict.decision === "refuse") return ghVerdict;
        } else if (exe !== null && HTTP_CLIENT_EXECUTABLES.has(exe)) {
          attributed = true;
          const httpVerdict = checkHttpClientCommand(
            exe,
            args,
            options.cwd,
            resolvedSegment,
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
            if (exe === "xargs") {
              for (const chunk of collectXargsStdinChunks(resolvedSegment)) {
                const combinedVerdict = checkCommandAtDepth(
                  `${wrapped} ${chunk}`,
                  options,
                  depth + 1,
                  cloneShellBindings(bindings),
                );
                if (combinedVerdict.decision === "refuse") {
                  return combinedVerdict;
                }
              }
            }
          }
        }
      }
    }

    const inlineBodies = [...segment.heredocBodies, ...segment.herestringBodies];
    if (
      inlineBodies.length > 0 &&
      isShellStdinRunner(words, cmdIndex, pipelineTail, bindings)
    ) {
      for (const body of inlineBodies) {
        const bodyVerdict = checkCommandAtDepth(
          body,
          options,
          depth + 1,
          cloneShellBindings(bindings),
        );
        if (bodyVerdict.decision === "refuse") return bodyVerdict;
      }
    }

    if (
      (exe === "echo" || exe === "printf") &&
      isShellStdinRunner([], -1, pipelineTail, bindings)
    ) {
      const printed = extractEchoOrPrintfArgs(
        substituteScalarVariables(segment.text, bindings),
      );
      if (printed !== null) {
        const printedVerdict = checkCommandAtDepth(
          printed,
          options,
          depth + 1,
          cloneShellBindings(bindings),
        );
        if (printedVerdict.decision === "refuse") return printedVerdict;
      }
    }
  }

  for (const nested of [
    ...extractCommandSubstitutions(segment.text),
    ...segment.expansionCommands,
  ]) {
    const nestedVerdict = checkCommandAtDepth(
      nested,
      options,
      depth + 1,
      cloneShellBindings(bindings),
    );
    if (nestedVerdict.decision === "refuse") return nestedVerdict;
  }

  if (
    !attributed &&
    isTextOnlyProgramSegment(segment.text, pipelineTail, bindings)
  ) {
    attributed = true;
  }

  return checkSegmentBackstop(
    segment,
    rawWords,
    cmdIndex,
    pipelineTail,
    bindings,
    attributed,
    options.maySend,
  );
}

function checkCommandAtDepth(
  command: string,
  scanOptions: CommandScanOptions,
  depth: number,
  bindings: ShellBindings,
): MergeCheckVerdict {
  if (depth > MAX_DEPTH) {
    return hasMergeSignature(command)
      ? {
          decision: "refuse",
          cause:
            "refused: shell nesting is too deep to verify this merge command safely.",
          repair: UNSENT_MERGE_WORDS_REPAIR,
        }
      : { decision: "allow" };
  }

  const { statements, unbalanced } = parseShellStatements(command);
  const options: CommandScanOptions = {
    ...scanOptions,
    maySend: scanOptions.maySend || commandMaySendToGitHub(command),
  };
  if (unbalanced) {
    return hasMergeSignature(command)
      ? {
          decision: "refuse",
          cause:
            "refused: shell syntax is unbalanced and cannot be verified safely.",
          repair: UNSENT_MERGE_WORDS_REPAIR,
        }
      : { decision: "allow" };
  }

  for (const statement of statements) {
    if (statement.kind === "function-def") {
      recordFunctionBinding(statement.name, statement.bodySegments, bindings);
      for (const bodySeg of statement.bodySegments) {
        const bodyVerdict = checkSegment(
          bodySeg,
          [],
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
      statement.pipelineTail,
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
    { ...options, maySend: false },
    0,
    createShellBindings(),
  );
}
