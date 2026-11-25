import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const installScriptPath = join(repoRoot, "install.sh");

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
    printf '%s  ./mise-v2026.9.10-macos-arm64.tar.gz\\n' "${tarballSha256}" > "$out"
    printf '%s  ./mise-v2026.9.10-macos-x64.tar.gz\\n' "${tarballSha256}" >> "$out"
    printf '%s  ./mise-v2026.9.10-linux-arm64.tar.gz\\n' "${tarballSha256}" >> "$out"
    printf '%s  ./mise-v2026.9.10-linux-x64.tar.gz\\n' "${tarballSha256}" >> "$out"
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
          TMPDIR: process.env.TMPDIR ?? "/tmp",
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
          TMPDIR: process.env.TMPDIR ?? "/tmp",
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
