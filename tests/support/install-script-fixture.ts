import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { testFolder } from "./test-folder.ts";

export const repoRoot = join(import.meta.dir, "..", "..");
export const installScriptPath = join(repoRoot, "install.sh");
export const pinnedMiseVersion = "2026.11.13";

type FakeMiseOptions = {
  readonly label: string;
  readonly logPath: string;
  readonly childVersionLogPath: string;
  readonly versionOutput?: string;
  readonly versionExitCode?: number;
};

type MisePinScenario = {
  readonly prefix: string;
  readonly pathMise?: Omit<FakeMiseOptions, "logPath" | "childVersionLogPath">;
  readonly localMise?: Omit<FakeMiseOptions, "logPath" | "childVersionLogPath">;
};

type MisePinResult = {
  readonly exitCode: number | null;
  readonly stderrLines: readonly string[];
  readonly logLines: readonly string[];
  readonly childMiseVersions: readonly string[];
  readonly downloaded: boolean;
  readonly binDir: string;
  readonly localBin: string;
  readonly localMiseExists: boolean;
  readonly pathMisePath: string;
  readonly localMisePath: string;
};

function readNonEmptyLines(filePath: string): readonly string[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "");
}

function packMiseStage(stageDir: string, tarballPath: string): void {
  const tar = Bun.spawnSync(
    ["tar", "-czf", tarballPath, "-C", stageDir, "mise"],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (tar.exitCode !== 0) {
    throw new Error(`tar failed: ${tar.stderr.toString()}`);
  }
}

function writeFakeMise(filePath: string, options: FakeMiseOptions): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const versionBody =
    options.versionExitCode !== undefined && options.versionExitCode !== 0
      ? `exit ${options.versionExitCode}`
      : options.versionOutput !== undefined
        ? `printf '%s\\n' '${options.versionOutput}'\n  exit 0`
        : "exit 0";
  writeFileSync(
    filePath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  ${versionBody}
fi
if [ "$1" = "exec" ]; then
  sh -c 'mise --version' >> "${options.childVersionLogPath}"
fi
printf '%s|%s|%s\\n' '${options.label}' "$PATH" "$*" >> "${options.logPath}"
exit 0
`,
  );
  chmodSync(filePath, 0o755);
}

function createPinnedMiseTarball(
  root: string,
  logPath: string,
  childVersionLogPath: string,
): string {
  const stageDir = join(root, "pinned-mise-stage");
  const misePath = join(stageDir, "mise", "bin", "mise");
  writeFakeMise(misePath, {
    label: "pinned",
    logPath,
    childVersionLogPath,
    versionOutput: `${pinnedMiseVersion} macos-arm64 (2026-11-13)`,
  });

  const tarballPath = join(root, "pinned-mise.tar.gz");
  packMiseStage(stageDir, tarballPath);
  return tarballPath;
}

function createLocalDownloadStubs(
  binDir: string,
  tarballPath: string,
  curlLogPath: string,
): void {
  writeFileSync(
    join(binDir, "curl"),
    `#!/bin/sh
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      out="$2"
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done
printf '%s\\n' "$url" >> "${curlLogPath}"
cp "${tarballPath}" "$out"
`,
  );
  chmodSync(join(binDir, "curl"), 0o755);

  writeFileSync(join(binDir, "sha256sum"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(binDir, "sha256sum"), 0o755);
}

function runInstallScript(home: string, binDir: string, tmpDir: string) {
  return Bun.spawnSync(["bash", installScriptPath], {
    cwd: repoRoot,
    env: {
      HOME: home,
      PATH: `${binDir}:/usr/bin:/bin`,
      TMPDIR: tmpDir,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
}

export function createFakeMiseTarball(root: string): {
  readonly tarballPath: string;
  readonly markerPath: string;
} {
  const stageDir = join(root, "fake-mise-stage");
  const miseBinDir = join(stageDir, "mise", "bin");
  const markerPath = join(root, "fake-mise-ran");
  mkdirSync(miseBinDir, { recursive: true });
  writeFileSync(
    join(miseBinDir, "mise"),
    `#!/bin/sh\nprintf 'ran\\n' > "${markerPath}"\nexit 0\n`,
  );
  chmodSync(join(miseBinDir, "mise"), 0o755);

  const tarballPath = join(root, "fake-mise.tar.gz");
  packMiseStage(stageDir, tarballPath);
  return { tarballPath, markerPath };
}

export function sha256OfFile(filePath: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(readFileSync(filePath));
  return hasher.digest("hex");
}

export function createFakeCurl(
  binDir: string,
  tarballPath: string,
  tarballSha256: string,
): void {
  const curlStub = `#!/bin/sh
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      out="$2"
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done
case "$url" in
  */SHASUMS256.txt)
    printf '%s  ./mise-v2026.11.13-macos-arm64.tar.gz\\n' "${tarballSha256}" > "$out"
    printf '%s  ./mise-v2026.11.13-macos-x64.tar.gz\\n' "${tarballSha256}" >> "$out"
    printf '%s  ./mise-v2026.11.13-linux-arm64.tar.gz\\n' "${tarballSha256}" >> "$out"
    printf '%s  ./mise-v2026.11.13-linux-x64.tar.gz\\n' "${tarballSha256}" >> "$out"
    ;;
  *.tar.gz)
    cp "${tarballPath}" "$out"
    ;;
  *)
    exit 22
    ;;
esac
`;
  writeFileSync(join(binDir, "curl"), curlStub);
  chmodSync(join(binDir, "curl"), 0o755);
}

export function runMisePinScenario(scenario: MisePinScenario): MisePinResult {
  const root = testFolder(scenario.prefix);
  try {
    const home = join(root, "home");
    const binDir = join(root, "stub-bin");
    const miseLogPath = join(root, "mise.log");
    const childVersionLogPath = join(root, "child-mise-version.log");
    const curlLogPath = join(root, "curl.log");
    const localBin = join(home, ".local", "bin");
    const pathMisePath = join(binDir, "mise");
    const localMisePath = join(localBin, "mise");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    if (scenario.pathMise !== undefined) {
      writeFakeMise(pathMisePath, {
        ...scenario.pathMise,
        logPath: miseLogPath,
        childVersionLogPath,
      });
    }
    if (scenario.localMise !== undefined) {
      writeFakeMise(localMisePath, {
        ...scenario.localMise,
        logPath: miseLogPath,
        childVersionLogPath,
      });
    }
    const tarballPath = createPinnedMiseTarball(
      root,
      miseLogPath,
      childVersionLogPath,
    );
    createLocalDownloadStubs(binDir, tarballPath, curlLogPath);

    const child = runInstallScript(home, binDir, root);
    const stderrLines = child.stderr
      .toString()
      .trim()
      .split("\n")
      .filter((line) => line !== "");

    return {
      exitCode: child.exitCode,
      stderrLines,
      logLines: readNonEmptyLines(miseLogPath),
      childMiseVersions: readNonEmptyLines(childVersionLogPath),
      downloaded: existsSync(curlLogPath),
      binDir,
      localBin,
      localMiseExists: existsSync(localMisePath),
      pathMisePath,
      localMisePath,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
