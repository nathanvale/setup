import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const installScriptPath = join(repoRoot, "install.sh");
const pinnedMiseVersion = "2026.11.13";

type FakeMiseOptions = {
  readonly label: string;
  readonly logPath: string;
  readonly versionOutput?: string;
  readonly versionExitCode?: number;
};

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
printf '%s|%s|%s\\n' '${options.label}' "$PATH" "$*" >> "${options.logPath}"
exit 0
`,
  );
  chmodSync(filePath, 0o755);
}

function createPinnedMiseTarball(root: string, logPath: string): string {
  const stageDir = join(root, "pinned-mise-stage");
  const misePath = join(stageDir, "mise", "bin", "mise");
  writeFakeMise(misePath, {
    label: "pinned",
    logPath,
    versionOutput: `${pinnedMiseVersion} macos-arm64 (2026-11-13)`,
  });

  const tarballPath = join(root, "pinned-mise.tar.gz");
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

function createFakeMiseTarball(root: string): {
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
  return { tarballPath, markerPath };
}

function sha256OfFile(filePath: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(readFileSync(filePath));
  return hasher.digest("hex");
}

function createFakeCurl(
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

describe("install.sh pinned mise verification", () => {
  test("refuses a tampered mise archive even when a fetched SHASUMS256.txt matches it", () => {
    const root = testFolder("install-sh-tampered-");
    try {
      const home = join(root, "home");
      const binDir = join(root, "stub-bin");
      mkdirSync(home, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const { tarballPath, markerPath } = createFakeMiseTarball(root);
      const tamperedSha256 = sha256OfFile(tarballPath);
      expect(tamperedSha256.length).toBe(64);
      createFakeCurl(binDir, tarballPath, tamperedSha256);

      const child = Bun.spawnSync(["bash", installScriptPath], {
        cwd: repoRoot,
        env: {
          HOME: home,
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: root,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });

      expect(child.exitCode).not.toBe(0);
      expect(existsSync(join(home, ".local", "bin", "mise"))).toBe(false);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses an unsupported platform before downloading anything", () => {
    const root = testFolder("install-sh-platform-");
    try {
      const home = join(root, "home");
      const binDir = join(root, "stub-bin");
      mkdirSync(home, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const curlCalledPath = join(root, "curl-called");
      writeFileSync(
        join(binDir, "uname"),
        `#!/bin/sh
if [ "$1" = "-s" ]; then
  printf 'FreeBSD\\n'
else
  printf 'riscv64\\n'
fi
`,
      );
      chmodSync(join(binDir, "uname"), 0o755);
      writeFileSync(
        join(binDir, "curl"),
        `#!/bin/sh\nprintf 'called\\n' > "${curlCalledPath}"\nexit 1\n`,
      );
      chmodSync(join(binDir, "curl"), 0o755);

      const child = Bun.spawnSync(["bash", installScriptPath], {
        cwd: repoRoot,
        env: {
          HOME: home,
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: root,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });

      expect(child.exitCode).not.toBe(0);
      expect(existsSync(curlCalledPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

type MisePinScenario = {
  readonly prefix: string;
  readonly pathMise?: Omit<FakeMiseOptions, "logPath">;
  readonly localMise?: Omit<FakeMiseOptions, "logPath">;
};

type MisePinResult = {
  readonly exitCode: number | null;
  readonly stderrLines: readonly string[];
  readonly logLines: readonly string[];
  readonly downloaded: boolean;
  readonly localBin: string;
  readonly localMiseExists: boolean;
  readonly pathMisePath: string;
  readonly localMisePath: string;
};

function runMisePinScenario(scenario: MisePinScenario): MisePinResult {
  const root = testFolder(scenario.prefix);
  try {
    const home = join(root, "home");
    const binDir = join(root, "stub-bin");
    const miseLogPath = join(root, "mise.log");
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
      });
    }
    if (scenario.localMise !== undefined) {
      writeFakeMise(localMisePath, {
        ...scenario.localMise,
        logPath: miseLogPath,
      });
    }
    const tarballPath = createPinnedMiseTarball(root, miseLogPath);
    createLocalDownloadStubs(binDir, tarballPath, curlLogPath);

    const child = runInstallScript(home, binDir, root);
    const logLines = existsSync(miseLogPath)
      ? readFileSync(miseLogPath, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line !== "")
      : [];
    const stderrLines = child.stderr
      .toString()
      .trim()
      .split("\n")
      .filter((line) => line !== "");

    return {
      exitCode: child.exitCode,
      stderrLines,
      logLines,
      downloaded: existsSync(curlLogPath),
      localBin,
      localMiseExists: existsSync(localMisePath),
      pathMisePath,
      localMisePath,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("install.sh mise version pin", () => {
  test("skips an older mise on PATH, installs the pinned copy, and puts ~/.local/bin first on PATH", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-old-path-mise-",
      pathMise: {
        label: "old-path",
        versionOutput: "2026.11.3 macos-arm64 (2026-11-03)",
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.localMiseExists).toBe(true);
    expect(result.downloaded).toBe(true);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(result.logLines.every((line) => line.startsWith("pinned|"))).toBe(
      true,
    );
    expect(
      result.logLines.every((line) =>
        line.split("|")[1]?.startsWith(`${result.localBin}:`),
      ),
    ).toBe(true);
    expect(result.stderrLines).toHaveLength(1);
    expect(result.stderrLines[0]).toContain(result.pathMisePath);
    expect(result.stderrLines[0]).toContain("2026.11.3");
    expect(result.stderrLines[0]).toContain(pinnedMiseVersion);
  });

  test("uses a mise on PATH that matches the pin without downloading", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-pinned-path-mise-",
      pathMise: {
        label: "pinned-path",
        versionOutput: `${pinnedMiseVersion} macos-arm64 (2026-11-13)`,
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(false);
    expect(result.stderrLines).toEqual([]);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(
      result.logLines.every((line) => line.startsWith("pinned-path|")),
    ).toBe(true);
  });

  test("uses ~/.local/bin/mise at the pin when none is on PATH without downloading", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-pinned-local-mise-",
      localMise: {
        label: "pinned-local",
        versionOutput: `${pinnedMiseVersion} linux-x64 (2026-11-13)`,
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(false);
    expect(result.stderrLines).toEqual([]);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(
      result.logLines.every((line) => line.startsWith("pinned-local|")),
    ).toBe(true);
  });

  test("replaces an older ~/.local/bin/mise with the pinned copy", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-old-local-mise-",
      localMise: {
        label: "old-local",
        versionOutput: "2026.10.1 macos-arm64 (2026-10-01)",
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(true);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(result.logLines.every((line) => line.startsWith("pinned|"))).toBe(
      true,
    );
    expect(result.stderrLines).toHaveLength(1);
    expect(result.stderrLines[0]).toContain(result.localMisePath);
    expect(result.stderrLines[0]).toContain("2026.10.1");
    expect(result.stderrLines[0]).toContain(pinnedMiseVersion);
  });

  test("treats a mise whose --version exits non-zero as not the pin", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-failing-version-mise-",
      pathMise: {
        label: "broken-path",
        versionExitCode: 1,
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(true);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(result.logLines.every((line) => line.startsWith("pinned|"))).toBe(
      true,
    );
    expect(result.stderrLines).toHaveLength(1);
    expect(result.stderrLines[0]).toContain(result.pathMisePath);
    expect(result.stderrLines[0]).toContain(pinnedMiseVersion);
  });

  test("treats a mise whose --version prints nothing as not the pin", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-empty-version-mise-",
      pathMise: {
        label: "silent-path",
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(true);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(result.logLines.every((line) => line.startsWith("pinned|"))).toBe(
      true,
    );
    expect(result.stderrLines).toHaveLength(1);
    expect(result.stderrLines[0]).toContain(result.pathMisePath);
    expect(result.stderrLines[0]).toContain(pinnedMiseVersion);
  });
});
