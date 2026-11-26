import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createFakeCurl,
  createFakeMiseTarball,
  installScriptPath,
  pinnedMiseVersion,
  repoRoot,
  runMisePinScenario,
  sha256OfFile,
} from "./support/install-script-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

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

  test("keeps a pinned PATH mise first for child processes when an older ~/.local/bin/mise exists", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-pinned-path-stale-local-",
      pathMise: {
        label: "pinned-path",
        versionOutput: `${pinnedMiseVersion} macos-arm64 (2026-11-13)`,
      },
      localMise: {
        label: "old-local",
        versionOutput: "2026.10.1 macos-arm64 (2026-10-01)",
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(false);
    expect(result.stderrLines).toEqual([]);
    expect(result.logLines.length).toBeGreaterThan(0);
    expect(
      result.logLines.every((line) => line.startsWith("pinned-path|")),
    ).toBe(true);
    expect(
      result.logLines.every((line) =>
        line.split("|")[1]?.startsWith(`${result.binDir}:`),
      ),
    ).toBe(true);
    expect(result.childMiseVersions.length).toBeGreaterThan(0);
    expect(
      result.childMiseVersions.every((line) =>
        line.startsWith(`${pinnedMiseVersion} `),
      ),
    ).toBe(true);
  });

  test("resolves mise by name in child processes to the installed pin when the PATH mise was older", () => {
    const result = runMisePinScenario({
      prefix: "install-sh-child-gets-installed-pin-",
      pathMise: {
        label: "old-path",
        versionOutput: "2026.11.3 macos-arm64 (2026-11-03)",
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.downloaded).toBe(true);
    expect(result.childMiseVersions.length).toBeGreaterThan(0);
    expect(
      result.childMiseVersions.every((line) =>
        line.startsWith(`${pinnedMiseVersion} `),
      ),
    ).toBe(true);
  });
});
