import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const hostLayoutGateName = "needs-zsh-host-layout";
const niceRefusalReason = "nice(5) refused in this environment";
const zshStartupSilenceTest = "zsh-startup-silence-test.sh";
const zshEffectiveBehaviorTest = "zsh-effective-behavior-test.sh";

const systemEtcDir = join("/", "etc");
const defaultSystemPathsFile = join(systemEtcDir, "paths");
const defaultSystemPathsDir = join(systemEtcDir, "paths.d");
const defaultHomebrewPrefix = join("/", "opt", "homebrew");

export type ZshHostLayoutOptions = {
  readonly probeSystemPath?: () => string | null;
  readonly probeNicePermission?: () => string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly report?: (line: string) => void;
};

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function listSystemPathFiles(pathsFile: string, pathsDir: string): string[] {
  const files: string[] = [];
  if (isRegularFile(pathsFile)) files.push(pathsFile);
  let names: string[];
  try {
    names = readdirSync(pathsDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return files;
  }
  for (const name of names) {
    const candidate = join(pathsDir, name);
    if (isRegularFile(candidate)) files.push(candidate);
  }
  return files;
}

function stripTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "");
}

function matchesPrefix(entry: string, normalizedPrefix: string): boolean {
  const normalizedEntry = stripTrailingSlashes(entry);
  return (
    normalizedEntry === normalizedPrefix ||
    normalizedEntry.startsWith(`${normalizedPrefix}/`)
  );
}

function firstMatchingPrefixEntry(
  filePath: string,
  normalizedPrefix: string,
): string | null {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (entry === "" || entry.startsWith("#")) continue;
    if (matchesPrefix(entry, normalizedPrefix)) return entry;
  }
  return null;
}

export function probeZshSystemPath(
  options: {
    readonly pathsFile?: string;
    readonly pathsDir?: string;
    readonly homebrewPrefix?: string;
  } = {},
): string | null {
  const pathsFile = options.pathsFile ?? defaultSystemPathsFile;
  const pathsDir = options.pathsDir ?? defaultSystemPathsDir;
  const normalizedPrefix = stripTrailingSlashes(
    options.homebrewPrefix ?? defaultHomebrewPrefix,
  );
  for (const filePath of listSystemPathFiles(pathsFile, pathsDir)) {
    const entry = firstMatchingPrefixEntry(filePath, normalizedPrefix);
    if (entry !== null) {
      return `${filePath} puts ${entry} on the login-shell system PATH (optional integrations cannot be made absent)`;
    }
  }
  return null;
}

export function probeZshNicePermission(): string | null {
  try {
    const probe = Bun.spawnSync(["/bin/zsh", "-f", "-c", "nice -n 5 true"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const ok =
      probe.exitCode === 0 &&
      probe.stdout.toString() === "" &&
      probe.stderr.toString() === "";
    return ok ? null : niceRefusalReason;
  } catch {
    return niceRefusalReason;
  }
}

function missingHostLayoutReason(
  testName: string,
  probeSystemPath: () => string | null,
  probeNicePermission: () => string | null,
): string | null {
  if (testName === zshStartupSilenceTest) {
    return probeSystemPath() ?? probeNicePermission();
  }
  if (testName === zshEffectiveBehaviorTest) {
    return probeNicePermission();
  }
  return null;
}

export function shouldSkipZshHostLayout(
  testName: string,
  options: ZshHostLayoutOptions = {},
): string | null {
  const probeSystemPath = options.probeSystemPath ?? probeZshSystemPath;
  const probeNicePermission =
    options.probeNicePermission ?? probeZshNicePermission;
  const reason = missingHostLayoutReason(
    testName,
    probeSystemPath,
    probeNicePermission,
  );
  if (reason === null) return null;
  const env = options.env ?? process.env;
  if (env.CI === "true") {
    throw new Error(
      `${hostLayoutGateName}: ${testName} cannot run (${reason}) under CI=true; refusing to skip zsh host-layout tests in CI`,
    );
  }
  const report =
    options.report ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  report(`${hostLayoutGateName}: skipped ${testName}, ${reason}`);
  return reason;
}
