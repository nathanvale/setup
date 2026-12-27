import {
  getCommandWords,
  normalizeExecutableName,
  parseGitInvocation,
  splitShellWords,
  tokenizeShell,
} from "../git-safety/shell-tokenizer";
import { ghReadsStdinAsRequest } from "./merge-gh-args";
import { MERGE_MUTATION_PATTERN } from "./merge-policy";
import { HTTP_CLIENT_EXECUTABLES, type ParsedSegment } from "./merge-request";

export interface CommandTemplate {
  readonly before: readonly string[];
  readonly after: readonly string[];
}

export interface ShellBindings {
  readonly functions: Map<string, readonly CommandTemplate[]>;
  readonly variables: Map<string, readonly CommandTemplate[]>;
  readonly scalars: Map<string, string>;
}

export const SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "pwsh",
  "powershell",
]);

export function isShellFlagClusterWithC(arg: string): boolean {
  return /^-[A-Za-z]+$/.test(arg) && arg.includes("c");
}

export function extractShellInterpreterCommand(
  exe: string,
  args: readonly string[],
): string | null {
  if (!SHELL_INTERPRETERS.has(exe)) return null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") return null;
    if (arg === "-o" || arg === "+o") {
      i++;
      continue;
    }
    if (
      arg === "-c" ||
      arg === "--command" ||
      arg === "-Command" ||
      isShellFlagClusterWithC(arg)
    ) {
      const next = args[i + 1];
      return next === "--" ? (args[i + 2] ?? null) : (next ?? null);
    }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      continue;
    }
    return null;
  }

  return null;
}

const REST_MERGE_SIGNATURE_PATTERN = /\/pulls\/\d+\/merge(?![A-Za-z0-9_-])/i;
const PR_MERGE_SIGNATURE_PATTERN =
  /(?<![A-Za-z0-9_-])pr(?:[ \t]+(?:(?:-R|--repo)(?:=[^\s]+|[ \t]+[^\s-]+)?))*[ \t]+merge(?![A-Za-z0-9_-])/;
const DISABLE_AUTO_ON_PATTERN = /--disable-auto(?!=false\b|=0\b|=f\b)(?=\s|$|=)/i;
const ENABLE_AUTO_ON_PATTERN = /--auto(?!=false\b|=0\b|=f\b)(?=\s|$|=)/i;
const STANDALONE_REDIRECT_PATTERN =
  /^(?:\d+|&)?(?:>>?|<<?|<&|>&|<>|>\||&>>?)$/;
const ATTACHED_REDIRECT_PATTERN =
  /^(?:\d+|&)?(?:>>?|<<?|<&|>&|<>|>\||&>>?).+$/;
const POSITIONAL_WITH_REDIRECT_PATTERN =
  /^(\$(?:@|\*|\d+|\{(?:@|\*|\d+)\}))(?:\d+|&)?(?:>>?|<<?|<&|>&|<>|>\||&>>?).*$/;
const ENV_ASSIGN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TRACKED_RUNNER_EXECUTABLES = new Set<string>([
  "gh",
  "ghh",
  ...HTTP_CLIENT_EXECUTABLES,
  ...SHELL_INTERPRETERS,
  "eval",
  "source",
  ".",
  "ssh",
  "xargs",
  "env",
  "sudo",
  "exec",
  "timeout",
  "nohup",
  "watch",
  "time",
  "command",
  "builtin",
  "script",
  "parallel",
  "nice",
  "chronic",
  "stdbuf",
  "chrt",
  "ionice",
  "setsid",
]);
const SHELL_PIPE_EXEC_TARGETS = new Set<string>([
  ...SHELL_INTERPRETERS,
  "eval",
  "source",
  ".",
  "ssh",
  "xargs",
  "env",
  "sudo",
  "exec",
  "timeout",
  "nohup",
  "time",
  "command",
  "builtin",
]);
const VAR_REF_PATTERN =
  /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?:\[(?:@|\*|\d+)\])?\})$/;
const POSITIONAL_PARAM_PATTERN = /^\$(?:@|\*|\d+|\{(?:@|\*|\d+)\})$/;
const DECLARATION_KEYWORDS = new Set([
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
]);
const SCALAR_ASSIGN_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const SCALAR_SUBST_PATTERN =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

export function createShellBindings(): ShellBindings {
  return {
    functions: new Map(),
    variables: new Map(),
    scalars: new Map(),
  };
}

export function cloneShellBindings(bindings: ShellBindings): ShellBindings {
  return {
    functions: new Map(bindings.functions),
    variables: new Map(bindings.variables),
    scalars: new Map(bindings.scalars),
  };
}

export function substituteScalarVariables(
  text: string,
  bindings: ShellBindings,
): string {
  if (bindings.scalars.size === 0 || !text.includes("$")) return text;
  return text.replace(
    SCALAR_SUBST_PATTERN,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      if (name === undefined) return match;
      const value = bindings.scalars.get(name);
      return value !== undefined ? value : match;
    },
  );
}

export function substituteScalarWords(
  words: readonly string[],
  bindings: ShellBindings,
): readonly string[] {
  if (bindings.scalars.size === 0) return words;
  return words.map((word) => substituteScalarVariables(word, bindings));
}

function lineHasPrMergeSignature(line: string): boolean {
  if (!PR_MERGE_SIGNATURE_PATTERN.test(line)) {
    return false;
  }
  const disablesAuto = DISABLE_AUTO_ON_PATTERN.test(line);
  const enablesAuto = ENABLE_AUTO_ON_PATTERN.test(line);
  return !disablesAuto || enablesAuto;
}

export function hasMergeSignature(text: string): boolean {
  if (MERGE_MUTATION_PATTERN.test(text)) return true;
  if (REST_MERGE_SIGNATURE_PATTERN.test(text)) return true;
  const clauses = text.split(/[\n;|&]+/);
  for (const clause of clauses) {
    if (lineHasPrMergeSignature(clause)) return true;
  }
  return false;
}

function extractVariableRefName(word: string): string | null {
  const match = word.match(VAR_REF_PATTERN);
  return match?.[1] ?? match?.[2] ?? null;
}

function splitCommandTemplate(words: readonly string[]): CommandTemplate {
  const posIndex = words.findIndex((word) =>
    POSITIONAL_PARAM_PATTERN.test(word),
  );
  if (posIndex < 0) {
    return { before: words, after: [] };
  }
  const before = words.slice(0, posIndex);
  const after = words
    .slice(posIndex + 1)
    .filter((word) => !POSITIONAL_PARAM_PATTERN.test(word));
  return { before, after };
}

function stripRedirectionWords(words: readonly string[]): readonly string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (STANDALONE_REDIRECT_PATTERN.test(word)) {
      i++;
      continue;
    }
    if (ATTACHED_REDIRECT_PATTERN.test(word)) {
      continue;
    }
    const glued = word.match(POSITIONAL_WITH_REDIRECT_PATTERN);
    if (glued?.[1]) {
      cleaned.push(glued[1]);
      continue;
    }
    cleaned.push(word);
  }
  return cleaned;
}

function extractCommandTemplate(segmentText: string): CommandTemplate {
  const withoutRedirects = stripRedirectionWords(splitShellWords(segmentText));
  let start = 0;
  while (
    start < withoutRedirects.length &&
    ENV_ASSIGN_PATTERN.test(withoutRedirects[start] ?? "")
  ) {
    start++;
  }
  return splitCommandTemplate(withoutRedirects.slice(start));
}

function extractFirstPipelineSegments(text: string): readonly string[] {
  const { tokens } = tokenizeShell(text);
  const segments: string[] = [];
  let current = "";
  let inPipeTail = false;

  const flush = (nextOp: string | null): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0 && !inPipeTail) {
      segments.push(trimmed);
    }
    inPipeTail = nextOp === "|";
    current = "";
  };

  for (const token of tokens) {
    if (token.type === "operator") {
      flush(token.value);
    } else if (token.type === "text") {
      current += token.value;
    }
  }
  flush(null);

  return segments;
}

function resolveCommandTemplate(
  template: CommandTemplate,
  bindings: ShellBindings,
): readonly CommandTemplate[] {
  if (template.before.length === 0) return [];
  const head = template.before[0] ?? "";
  const restBefore = template.before.slice(1);
  const exe = normalizeExecutableName(head);

  if (exe !== null && TRACKED_RUNNER_EXECUTABLES.has(exe)) {
    return [{ before: [head, ...restBefore], after: template.after }];
  }

  const varName = extractVariableRefName(head);
  if (varName !== null) {
    const tracked = bindings.variables.get(varName);
    if (tracked !== undefined) {
      return tracked.map((inner) => ({
        before: [...inner.before, ...restBefore],
        after: [...template.after, ...inner.after],
      }));
    }
  }

  const trackedFunc = bindings.functions.get(head);
  if (trackedFunc !== undefined) {
    return trackedFunc.map((inner) => ({
      before: [...inner.before, ...restBefore],
      after: [...template.after, ...inner.after],
    }));
  }

  return [];
}

export function recordFunctionBinding(
  name: string,
  bodySegments: readonly ParsedSegment[],
  bindings: ShellBindings,
): void {
  const resolved: CommandTemplate[] = [];
  for (const segment of bodySegments) {
    if (segment.pipedFrom !== null) continue;
    const candidate = extractCommandTemplate(segment.text);
    for (const template of resolveCommandTemplate(candidate, bindings)) {
      resolved.push(template);
    }
  }
  if (resolved.length > 0) {
    bindings.functions.set(name, resolved);
  } else {
    bindings.functions.delete(name);
  }
}

export function recordArrayBinding(
  name: string,
  rawElementsText: string,
  bindings: ShellBindings,
): void {
  const template = splitCommandTemplate(
    stripRedirectionWords(splitShellWords(rawElementsText)),
  );
  const resolved = resolveCommandTemplate(template, bindings);
  if (resolved.length > 0) {
    bindings.variables.set(name, resolved);
  } else {
    bindings.variables.delete(name);
  }
}

export function recordScalarBindings(
  words: readonly string[],
  bindings: ShellBindings,
): boolean {
  if (words.length === 0) return false;
  let start = 0;
  const first = words[0] ?? "";
  if (DECLARATION_KEYWORDS.has(first)) {
    start = 1;
    while (start < words.length && /^[-+][A-Za-z]+$/.test(words[start] ?? "")) {
      start++;
    }
    if (start >= words.length) return false;
  }

  const assignments: { readonly name: string; readonly value: string }[] = [];
  for (let i = start; i < words.length; i++) {
    const match = (words[i] ?? "").match(SCALAR_ASSIGN_PATTERN);
    if (!match?.[1]) return false;
    assignments.push({ name: match[1], value: match[2] ?? "" });
  }

  for (const assignment of assignments) {
    const expandedValue = substituteScalarVariables(assignment.value, bindings);
    bindings.scalars.set(assignment.name, expandedValue);

    const resolved: CommandTemplate[] = [];
    for (const segmentText of extractFirstPipelineSegments(expandedValue)) {
      const candidate = extractCommandTemplate(segmentText);
      for (const template of resolveCommandTemplate(candidate, bindings)) {
        resolved.push(template);
      }
    }
    if (resolved.length > 0) {
      bindings.variables.set(assignment.name, resolved);
    } else {
      bindings.variables.delete(assignment.name);
    }
  }
  return true;
}

export function isTrackedCommandHead(
  words: readonly string[],
  cmdIndex: number,
  bindings: ShellBindings,
): boolean {
  if (cmdIndex < 0 || cmdIndex >= words.length) return false;
  const head = words[cmdIndex] ?? "";
  const varName = extractVariableRefName(head);
  if (varName !== null) {
    return bindings.variables.has(varName);
  }
  return bindings.functions.has(head);
}

export function expandTrackedInvocation(
  words: readonly string[],
  cmdIndex: number,
  bindings: ShellBindings,
): readonly (readonly string[])[] {
  if (cmdIndex < 0 || cmdIndex >= words.length) return [];
  const head = words[cmdIndex] ?? "";
  const rest = words.slice(cmdIndex + 1);

  const varName = extractVariableRefName(head);
  if (varName !== null) {
    const tracked = bindings.variables.get(varName);
    if (tracked !== undefined) {
      return tracked.map((template) => [
        ...template.before,
        ...rest,
        ...template.after,
      ]);
    }
    return [];
  }

  const trackedFunc = bindings.functions.get(head);
  if (trackedFunc !== undefined) {
    return trackedFunc.map((template) => [
      ...template.before,
      ...rest,
      ...template.after,
    ]);
  }

  return [];
}

export function isTextOnlyProgramSegment(
  segmentText: string,
  pipelineTail: readonly string[],
  bindings: ShellBindings,
): boolean {
  const { head } = getCommandWords(segmentText);
  const exe = normalizeExecutableName(head);
  if (exe === null) return false;

  if (exe === "echo" || exe === "printf") {
    for (const stage of pipelineTail) {
      const pipeCmd = getCommandWords(stage);
      const nextHead = normalizeExecutableName(pipeCmd.head);
      if (nextHead !== null && SHELL_PIPE_EXEC_TARGETS.has(nextHead)) {
        return false;
      }
      if (ghReadsStdinAsRequest(stage)) return false;
      if (isTrackedCommandHead(pipeCmd.words, pipeCmd.cmdIndex, bindings)) {
        return false;
      }
    }
    return true;
  }

  if (exe === "grep" || exe === "rg" || exe === "ag" || exe === "ack") {
    return true;
  }

  if (exe === "git") {
    const git = parseGitInvocation(segmentText);
    if (!git) return false;
    if (
      git.subcommand === "log" &&
      git.args.some((arg) => arg === "--grep" || arg.startsWith("--grep="))
    ) {
      return true;
    }
    if (
      git.subcommand === "commit" &&
      git.args.some(
        (arg) =>
          arg === "-m" ||
          arg === "--message" ||
          arg.startsWith("--message=") ||
          (/^-[A-Za-z]+$/.test(arg) && arg.includes("m")),
      )
    ) {
      return true;
    }
  }

  return false;
}
