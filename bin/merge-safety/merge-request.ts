import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  getCommandWords,
  normalizeExecutableName,
} from "../git-safety/shell-tokenizer";
import {
  GITHUB_API_GRAPHQL_URL_PATTERN,
  GITHUB_API_REST_MERGE_URL_PATTERN,
  INLINE_QUERY_REPAIR,
  isPlainRecord,
  MERGE_MUTATION_PATTERN,
  MERGE_PR_REPAIR,
  type MergeCheckVerdict,
  REST_MERGE_PATH_PATTERN,
} from "./merge-policy";

export interface ParsedSegment {
  readonly text: string;
  readonly heredocBodies: readonly string[];
  readonly herestringBodies: readonly string[];
  readonly expansionCommands: readonly string[];
  readonly pipedFrom: string | null;
}

export const HTTP_CLIENT_EXECUTABLES = new Set([
  "curl",
  "wget",
  "http",
  "https",
]);

const GH_API_OPTIONS_WITH_VALUE = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--input",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
]);

const CURL_DATA_FLAGS = new Set([
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--json",
]);

const CURL_DATA_EQUALS_PREFIXES = [
  "--data=",
  "--data-raw=",
  "--data-binary=",
  "--data-ascii=",
  "--data-urlencode=",
  "--json=",
] as const;

const HTTPIE_FILE_ITEM_PATTERN = /^[^=]+:?=@(.+)$/;

const MERGE_MUTATION_NAMES = new Set([
  "mergePullRequest",
  "enablePullRequestAutoMerge",
  "enqueuePullRequest",
]);

const WGET_DATA_FLAGS = new Set(["--post-data", "--body-data"]);
const WGET_FILE_FLAGS = new Set(["--post-file", "--body-file"]);

function readLocalFileText(
  rawPath: string,
  cwd: string | null,
): string | null {
  const filePath = isAbsolute(rawPath)
    ? rawPath
    : cwd !== null
      ? resolve(cwd, rawPath)
      : null;
  if (filePath === null) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function normalizeApiEndpoint(rawEndpoint: string): string {
  const withoutOrigin = rawEndpoint.replace(/^https?:\/\/[^/]+\//i, "");
  const queryIndex = withoutOrigin.indexOf("?");
  const pathOnly =
    queryIndex >= 0 ? withoutOrigin.slice(0, queryIndex) : withoutOrigin;
  return pathOnly.replace(/^\/+/, "");
}

function skipGraphqlTrivia(document: string, start: number): number {
  let i = start;
  while (i < document.length) {
    const ch = document[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < document.length && document[i] !== "\n") i++;
      continue;
    }
    break;
  }
  return i;
}

function skipGraphqlStringLiteral(
  document: string,
  start: number,
): { readonly next: number; readonly unterminated: boolean } {
  if (document.startsWith('"""', start)) {
    let i = start + 3;
    while (i < document.length) {
      if (document[i] === "\\" && document.startsWith('"""', i + 1)) {
        i += 4;
        continue;
      }
      if (document.startsWith('"""', i)) {
        return { next: i + 3, unterminated: false };
      }
      i++;
    }
    return { next: document.length, unterminated: true };
  }
  let i = start + 1;
  while (i < document.length) {
    const ch = document[i] ?? "";
    if (ch === "\\" && i + 1 < document.length) {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { next: i + 1, unterminated: false };
    }
    if (ch === "\n" || ch === "\r") {
      return { next: i, unterminated: true };
    }
    i++;
  }
  return { next: document.length, unterminated: true };
}

function hasGraphqlMergeMutation(document: string): boolean {
  let i = 0;
  let prevToken = "";

  while (i < document.length) {
    i = skipGraphqlTrivia(document, i);
    if (i >= document.length) break;
    const ch = document[i] ?? "";

    if (ch === '"') {
      const skipped = skipGraphqlStringLiteral(document, i);
      if (
        skipped.unterminated &&
        MERGE_MUTATION_PATTERN.test(document.slice(i))
      ) {
        return true;
      }
      prevToken = "string";
      i = skipped.next;
      continue;
    }

    if (/[_A-Za-z]/.test(ch)) {
      const nameStart = i;
      i++;
      while (i < document.length && /[_0-9A-Za-z]/.test(document[i] ?? "")) {
        i++;
      }
      const name = document.slice(nameStart, i);
      if (MERGE_MUTATION_NAMES.has(name) && prevToken !== "$" && prevToken !== "@") {
        const afterName = skipGraphqlTrivia(document, i);
        if (document[afterName] !== ":") {
          return true;
        }
      }
      prevToken = name;
      continue;
    }

    prevToken = ch;
    i++;
  }

  return false;
}

function hasGraphqlBodyMergeMutation(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        return (
          typeof parsed.query === "string" &&
          hasGraphqlMergeMutation(parsed.query)
        );
      }
      if (Array.isArray(parsed)) {
        return parsed.some(
          (item) =>
            isPlainRecord(item) &&
            typeof item.query === "string" &&
            hasGraphqlMergeMutation(item.query),
        );
      }
      return false;
    } catch {
      return hasGraphqlMergeMutation(text);
    }
  }
  return hasGraphqlMergeMutation(text);
}

function checkGraphqlQueryText(
  text: string,
  sourceLabel: string,
): MergeCheckVerdict {
  if (hasGraphqlBodyMergeMutation(text)) {
    return {
      decision: "refuse",
      cause: `refused: GraphQL merge mutation in ${sourceLabel} is not allowed.`,
      repair: MERGE_PR_REPAIR,
    };
  }
  return { decision: "allow" };
}

function extractPrintedCommandText(segmentText: string): string | null {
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
  return args.slice(start).join(" ");
}

function checkStdinGraphqlSource(
  segment: ParsedSegment,
  sourceLabel: string,
): MergeCheckVerdict {
  const inlineBodies = [...segment.heredocBodies, ...segment.herestringBodies];
  if (inlineBodies.length > 0) {
    for (const body of inlineBodies) {
      const verdict = checkGraphqlQueryText(body, `${sourceLabel} heredoc`);
      if (verdict.decision === "refuse") return verdict;
    }
    return { decision: "allow" };
  }
  if (segment.pipedFrom !== null) {
    const printed = extractPrintedCommandText(segment.pipedFrom);
    if (printed !== null) {
      return checkGraphqlQueryText(printed, `${sourceLabel} stdin`);
    }
    const pipeVerdict = checkGraphqlQueryText(
      segment.pipedFrom,
      `${sourceLabel} stdin`,
    );
    if (pipeVerdict.decision === "refuse") return pipeVerdict;
  }
  return {
    decision: "refuse",
    cause: `refused: ${sourceLabel} reads a GraphQL query from stdin that cannot be inspected.`,
    repair: INLINE_QUERY_REPAIR,
  };
}

function checkGraphqlFieldArg(
  rawPair: string,
  allowFileRead: boolean,
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  const eqIndex = rawPair.indexOf("=");
  if (eqIndex < 0) return { decision: "allow" };
  const fieldName = rawPair.slice(0, eqIndex).trim();
  if (fieldName !== "query") return { decision: "allow" };
  const value = rawPair.slice(eqIndex + 1);
  if (allowFileRead && value.startsWith("@")) {
    const fileSpec = value.slice(1);
    if (fileSpec === "-") {
      return checkStdinGraphqlSource(segment, "gh api graphql");
    }
    const content = readLocalFileText(fileSpec, cwd);
    if (content === null) {
      return {
        decision: "refuse",
        cause: `refused: gh api graphql query file ${fileSpec} cannot be read.`,
        repair: INLINE_QUERY_REPAIR,
      };
    }
    return checkGraphqlQueryText(content, "gh api graphql");
  }
  return checkGraphqlQueryText(value, "gh api graphql");
}

function checkGhApiGraphql(
  apiArgs: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  for (let i = 0; i < apiArgs.length; i++) {
    const arg = apiArgs[i] ?? "";
    if (arg === "--") break;

    if (arg === "-f" || arg === "--raw-field") {
      const pair = apiArgs[i + 1] ?? "";
      i++;
      const verdict = checkGraphqlFieldArg(pair, false, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--raw-field=")) {
      const verdict = checkGraphqlFieldArg(
        arg.slice("--raw-field=".length),
        false,
        cwd,
        segment,
      );
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("-f") && arg.length > 2) {
      const verdict = checkGraphqlFieldArg(arg.slice(2), false, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }

    if (arg === "-F" || arg === "--field") {
      const pair = apiArgs[i + 1] ?? "";
      i++;
      const verdict = checkGraphqlFieldArg(pair, true, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--field=")) {
      const verdict = checkGraphqlFieldArg(
        arg.slice("--field=".length),
        true,
        cwd,
        segment,
      );
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("-F") && arg.length > 2) {
      const verdict = checkGraphqlFieldArg(arg.slice(2), true, cwd, segment);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }

    if (arg === "--input" || arg.startsWith("--input=")) {
      const inputSpec =
        arg === "--input"
          ? (apiArgs[++i] ?? "")
          : arg.slice("--input=".length);
      if (inputSpec === "-") {
        const stdinVerdict = checkStdinGraphqlSource(segment, "gh api graphql");
        if (stdinVerdict.decision === "refuse") return stdinVerdict;
        continue;
      }
      const content = readLocalFileText(inputSpec, cwd);
      if (content === null) {
        return {
          decision: "refuse",
          cause: `refused: gh api graphql input file ${inputSpec} cannot be read.`,
          repair: INLINE_QUERY_REPAIR,
        };
      }
      const fileVerdict = checkGraphqlQueryText(content, "gh api graphql");
      if (fileVerdict.decision === "refuse") return fileVerdict;
    }
  }

  for (const body of [...segment.heredocBodies, ...segment.herestringBodies]) {
    const verdict = checkGraphqlQueryText(body, "gh api graphql heredoc");
    if (verdict.decision === "refuse") return verdict;
  }

  return { decision: "allow" };
}

export function checkGhApiArgs(
  apiArgs: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  let endpoint: string | null = null;
  let afterDoubleDash = false;

  for (let i = 0; i < apiArgs.length; i++) {
    const arg = apiArgs[i] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (!arg.includes("=") && GH_API_OPTIONS_WITH_VALUE.has(arg)) {
        i++;
      }
      continue;
    }
    endpoint = arg;
    break;
  }

  if (endpoint === null) return { decision: "allow" };
  const normalized = normalizeApiEndpoint(endpoint);

  if (REST_MERGE_PATH_PATTERN.test(normalized)) {
    return {
      decision: "refuse",
      cause: `refused: gh api merge endpoint ${normalized} is not allowed.`,
      repair: MERGE_PR_REPAIR,
    };
  }

  if (normalized.toLowerCase() === "graphql") {
    return checkGhApiGraphql(apiArgs, cwd, segment);
  }

  return { decision: "allow" };
}

function checkHttpBodyValue(
  value: string,
  allowAtFile: boolean,
  cwd: string | null,
  segment: ParsedSegment,
  exe: string,
): MergeCheckVerdict {
  if (allowAtFile && value.startsWith("@")) {
    const fileSpec = value.slice(1);
    if (fileSpec === "-") {
      return checkStdinGraphqlSource(segment, `${exe} graphql`);
    }
    const content = readLocalFileText(fileSpec, cwd);
    if (content === null) {
      return {
        decision: "refuse",
        cause: `refused: ${exe} graphql body file ${fileSpec} cannot be read.`,
        repair: INLINE_QUERY_REPAIR,
      };
    }
    return checkGraphqlQueryText(content, `${exe} graphql`);
  }
  return checkGraphqlQueryText(value, `${exe} graphql`);
}

export function checkHttpClientCommand(
  exe: string,
  args: readonly string[],
  cwd: string | null,
  segment: ParsedSegment,
): MergeCheckVerdict {
  const hasRestMergeUrl = args.some((arg) =>
    GITHUB_API_REST_MERGE_URL_PATTERN.test(arg),
  );
  if (hasRestMergeUrl) {
    return {
      decision: "refuse",
      cause: `refused: ${exe} request to GitHub pull request merge endpoint is not allowed.`,
      repair: MERGE_PR_REPAIR,
    };
  }

  const hasGraphqlUrl = args.some((arg) =>
    GITHUB_API_GRAPHQL_URL_PATTERN.test(arg),
  );
  if (!hasGraphqlUrl) return { decision: "allow" };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (CURL_DATA_FLAGS.has(arg)) {
      const value = args[++i] ?? "";
      const verdict = checkHttpBodyValue(value, true, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("-d") && arg.length > 2) {
      const verdict = checkHttpBodyValue(arg.slice(2), true, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    const equalsPrefix = CURL_DATA_EQUALS_PREFIXES.find((prefix) =>
      arg.startsWith(prefix),
    );
    if (equalsPrefix !== undefined) {
      const value = arg.slice(equalsPrefix.length);
      const verdict = checkHttpBodyValue(value, true, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (exe === "http" || exe === "https") {
      const httpieFileMatch = arg.match(HTTPIE_FILE_ITEM_PATTERN);
      if (httpieFileMatch?.[1]) {
        const verdict = checkHttpBodyValue(
          `@${httpieFileMatch[1]}`,
          true,
          cwd,
          segment,
          exe,
        );
        if (verdict.decision === "refuse") return verdict;
        continue;
      }
    }
    if (WGET_DATA_FLAGS.has(arg)) {
      const value = args[++i] ?? "";
      const verdict = checkHttpBodyValue(value, false, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--post-data=") || arg.startsWith("--body-data=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      const verdict = checkHttpBodyValue(value, false, cwd, segment, exe);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (WGET_FILE_FLAGS.has(arg)) {
      const fileSpec = args[++i] ?? "";
      const content = readLocalFileText(fileSpec, cwd);
      if (content === null) {
        return {
          decision: "refuse",
          cause: `refused: ${exe} graphql body file ${fileSpec} cannot be read.`,
          repair: INLINE_QUERY_REPAIR,
        };
      }
      const verdict = checkGraphqlQueryText(content, `${exe} graphql`);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    if (arg.startsWith("--post-file=") || arg.startsWith("--body-file=")) {
      const fileSpec = arg.slice(arg.indexOf("=") + 1);
      const content = readLocalFileText(fileSpec, cwd);
      if (content === null) {
        return {
          decision: "refuse",
          cause: `refused: ${exe} graphql body file ${fileSpec} cannot be read.`,
          repair: INLINE_QUERY_REPAIR,
        };
      }
      const verdict = checkGraphqlQueryText(content, `${exe} graphql`);
      if (verdict.decision === "refuse") return verdict;
      continue;
    }
    const inlineVerdict = checkGraphqlQueryText(arg, `${exe} graphql`);
    if (inlineVerdict.decision === "refuse") return inlineVerdict;
  }

  for (const body of [...segment.heredocBodies, ...segment.herestringBodies]) {
    const verdict = checkGraphqlQueryText(body, `${exe} graphql heredoc`);
    if (verdict.decision === "refuse") return verdict;
  }
  if (segment.pipedFrom !== null) {
    if (exe === "http" || exe === "https") {
      return checkStdinGraphqlSource(segment, `${exe} graphql`);
    }
    const printed = extractPrintedCommandText(segment.pipedFrom);
    const verdict = checkGraphqlQueryText(
      printed ?? segment.pipedFrom,
      `${exe} graphql stdin`,
    );
    if (verdict.decision === "refuse") return verdict;
  }

  return { decision: "allow" };
}
