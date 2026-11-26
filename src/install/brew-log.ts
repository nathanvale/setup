import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";

type BrewLogWriteResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

type DirectoryInspection =
  | { readonly status: "present" }
  | { readonly status: "missing" }
  | { readonly status: "unsafe"; readonly reason: string };

const logOpenFlags =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW;

const maxReportedEntries = 10;
const ansiEscapePattern = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`,
  "g",
);
const installingFailedPattern = /^Installing\s+(.+?)\s+has failed!?$/;
const failedToInstallPattern = /^(?:Error:\s+)?(.+?)\s+failed to install[.!]?$/;
const brewBundleSummaryPattern =
  /^Homebrew Bundle failed!|\bBrewfile dependenc(?:y|ies)\b/i;

function matchFailedEntry(line: string): string | null {
  const cleaned = line.replace(ansiEscapePattern, "").trim();
  if (cleaned.length === 0 || brewBundleSummaryPattern.test(cleaned)) {
    return null;
  }
  const installingMatch = installingFailedPattern.exec(cleaned);
  if (installingMatch?.[1] !== undefined) {
    return installingMatch[1].trim();
  }
  const failedMatch = failedToInstallPattern.exec(cleaned);
  if (failedMatch?.[1] !== undefined) {
    return failedMatch[1].trim();
  }
  return null;
}

function parseFailedBrewEntries(output: string): readonly string[] {
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const entry = matchFailedEntry(line);
    if (entry !== null && entry.length > 0 && !seen.has(entry)) {
      seen.add(entry);
      entries.push(entry);
    }
  }
  return entries;
}

function formatFailedBrewEntries(entries: readonly string[]): string | null {
  if (entries.length === 0) return null;
  if (entries.length <= maxReportedEntries) {
    return entries.join(", ");
  }
  const shown = entries.slice(0, maxReportedEntries).join(", ");
  const remaining = entries.length - maxReportedEntries;
  return `${shown} (and ${String(remaining)} more)`;
}

export function formatBrewFailureDetails(details: {
  readonly brewLogPath: string | null;
  readonly brewLogError: string | null;
  readonly failedBrewEntries: readonly string[];
}): string {
  const parts: string[] = [];
  const entriesText = formatFailedBrewEntries(details.failedBrewEntries);
  if (entriesText !== null) {
    parts.push(`Failed Brewfile entries: ${entriesText}.`);
  }
  if (details.brewLogPath !== null) {
    parts.push(`Output saved to ${details.brewLogPath}.`);
  } else if (details.brewLogError !== null) {
    parts.push(`Could not save output log (${details.brewLogError}).`);
  }
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

function errorCode(error: unknown): string | null {
  const code: unknown = Reflect.get(Object(error), "code");
  return typeof code === "string" ? code : null;
}

function describeFsError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function inspectDirectoryPath(
  dirPath: string,
): Promise<DirectoryInspection> {
  try {
    const stat = await lstat(dirPath);
    if (stat.isSymbolicLink()) {
      return { status: "unsafe", reason: `symlink refused at ${dirPath}` };
    }
    if (!stat.isDirectory()) {
      return { status: "unsafe", reason: `${dirPath} is not a directory` };
    }
    return { status: "present" };
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "unsafe", reason: describeFsError(error) };
  }
}

async function ensureSafeDirectory(
  dirPath: string,
  recursive: boolean,
): Promise<string | null> {
  const initial = await inspectDirectoryPath(dirPath);
  if (initial.status === "present") return null;
  if (initial.status === "unsafe") return initial.reason;
  try {
    await mkdir(dirPath, { recursive, mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      return describeFsError(error);
    }
  }
  const verified = await inspectDirectoryPath(dirPath);
  if (verified.status === "present") return null;
  if (verified.status === "unsafe") return verified.reason;
  return `${dirPath} could not be created`;
}

function formatBrewBundleLogContent(stdout: string, stderr: string): string {
  const sections: string[] = [];
  if (stdout.length > 0) {
    const body = stdout.endsWith("\n") ? stdout : `${stdout}\n`;
    sections.push(`=== stdout ===\n${body}`);
  }
  if (stderr.length > 0) {
    const body = stderr.endsWith("\n") ? stderr : `${stderr}\n`;
    sections.push(`=== stderr ===\n${body}`);
  }
  return sections.join("");
}

async function openUniqueLogFile(
  logsDir: string,
  stamp: string,
): Promise<{ readonly path: string; readonly handle: FileHandle }> {
  const baseName = `brew-bundle-${stamp}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? "" : `-${String(attempt)}`;
    const filePath = join(logsDir, `${baseName}${suffix}.log`);
    try {
      const handle = await open(filePath, logOpenFlags, 0o600);
      return { path: filePath, handle };
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`Could not allocate brew bundle log file in ${logsDir}.`);
}

async function writeBrewBundleFailureLog(
  stateRoot: string,
  stdout: string,
  stderr: string,
): Promise<BrewLogWriteResult> {
  const stateRootError = await ensureSafeDirectory(stateRoot, true);
  if (stateRootError !== null) {
    return { ok: false, reason: stateRootError };
  }
  const logsDir = join(stateRoot, "logs");
  const logsDirError = await ensureSafeDirectory(logsDir, false);
  if (logsDirError !== null) {
    return { ok: false, reason: logsDirError };
  }
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const { path: logPath, handle } = await openUniqueLogFile(logsDir, stamp);
    try {
      if (!(await handle.stat()).isFile()) {
        return { ok: false, reason: `${logPath} is not a regular file` };
      }
      await handle.writeFile(
        formatBrewBundleLogContent(stdout, stderr),
        "utf8",
      );
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    return { ok: true, path: logPath };
  } catch (error) {
    return { ok: false, reason: describeFsError(error) };
  }
}

export async function collectBrewFailure(
  stateRoot: string,
  stdout: string,
  stderr: string,
): Promise<{
  readonly brewLogPath: string | null;
  readonly brewLogError: string | null;
  readonly failedBrewEntries: readonly string[];
}> {
  const logWrite = await writeBrewBundleFailureLog(stateRoot, stdout, stderr);
  const failedBrewEntries = parseFailedBrewEntries(`${stdout}\n${stderr}`);
  return {
    brewLogPath: logWrite.ok ? logWrite.path : null,
    brewLogError: logWrite.ok ? null : logWrite.reason,
    failedBrewEntries,
  };
}
