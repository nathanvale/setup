import { GH_GLOBAL_OPTIONS_WITH_VALUE } from "../git-safety/git-policy";
import {
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";

const STDIN_FIELD_PATTERN = /^[^=]+=@-$/;

export function extractGhArgs(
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

export function skipGhGlobalOptions(
  args: readonly string[],
  start: number,
): number {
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

function findGhPrAction(afterPr: readonly string[]): string | null {
  for (let i = 0; i < afterPr.length; i++) {
    const word = afterPr[i] ?? "";
    if (word === "--") return null;
    if (!word.startsWith("-")) return word;
    if (!word.includes("=") && GH_GLOBAL_OPTIONS_WITH_VALUE.has(word)) i++;
  }
  return null;
}

export function isGhSendingInvocation(ghArgs: readonly string[]): boolean {
  const subIndex = skipGhGlobalOptions(ghArgs, 0);
  const subcommand = ghArgs[subIndex];
  if (subcommand === "api") return true;
  if (subcommand === "pr") {
    return findGhPrAction(ghArgs.slice(subIndex + 1)) === "merge";
  }
  return false;
}

function readsStdinAsRequest(apiArgs: readonly string[]): boolean {
  for (let i = 0; i < apiArgs.length; i++) {
    const arg = apiArgs[i] ?? "";
    if (arg === "--input" && apiArgs[i + 1] === "-") return true;
    if (arg === "--input=-") return true;
    if ((arg === "-F" || arg === "--field") && STDIN_FIELD_PATTERN.test(apiArgs[i + 1] ?? "")) {
      return true;
    }
    if (arg.startsWith("--field=") && STDIN_FIELD_PATTERN.test(arg.slice(8))) {
      return true;
    }
    if (/^-F[^=]/.test(arg) && STDIN_FIELD_PATTERN.test(arg.slice(2))) {
      return true;
    }
  }
  return false;
}

export function ghReadsStdinAsRequest(segmentText: string): boolean {
  const { words, cmdIndex } = getCommandWords(segmentText);
  if (cmdIndex < 0) return false;
  const exe = normalizeExecutableName(words[cmdIndex] ?? null);
  if (exe !== "gh" && exe !== "ghh") return false;
  const ghArgs = extractGhArgs(words, cmdIndex);
  if (ghArgs === null) return true;
  const subIndex = skipGhGlobalOptions(ghArgs, 0);
  if (ghArgs[subIndex] !== "api") return false;
  return readsStdinAsRequest(ghArgs.slice(subIndex + 1));
}
