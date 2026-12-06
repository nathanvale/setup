import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  claudePostPayload,
  claudePrePayload,
  createSandbox,
  expectAllowed,
  expectClaudeOrCodexDeny,
  runDeleteSafety,
  sessionLedgerPath,
  systemTmpRoot,
} from "./support/delete-safety-fixture.ts";

const tempDirs: string[] = [];
const outsideTempDir = join(sep, "usr");

interface LedgerRow {
  readonly host: string;
  readonly path: string;
}

function readLedgerRows(stateHome: string, sessionSlug: string): LedgerRow[] {
  const filePath = sessionLedgerPath(stateHome, sessionSlug);
  const raw = readFileSync(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      return {
        host: String(Reflect.get(Object(parsed), "host")),
        path: String(Reflect.get(Object(parsed), "path")),
      };
    });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("delete-safety recorder limits", () => {
  test("never records TMPDIR or a folder at or above a temp root alongside mktemp -d", () => {
    const sandbox = createSandbox(tempDirs);
    const created = join(sandbox.tmpDir, "mine.a1b2c3");
    const otherAgent = join(sandbox.tmpDir, "other-agent");
    mkdirSync(created, { recursive: true });
    mkdirSync(otherAgent, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          'echo "$TMPDIR"; mktemp -d -t mine.XXXXXX',
          `${sandbox.tmpDir}\n${sandbox.root}\n${otherAgent}\n${created}\n`,
          sandbox.workspaceCwd,
          "rec-tmpdir",
        ),
      }),
    );

    const rows = readLedgerRows(sandbox.stateHome, "rec-tmpdir");
    expect(rows).toEqual([{ host: "local", path: realpathSync(created) }]);

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          'rm -rf "$TMPDIR"',
          sandbox.workspaceCwd,
          "rec-tmpdir",
        ),
      }),
      "did not record",
    );
    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf ${otherAgent}`,
          sandbox.workspaceCwd,
          "rec-tmpdir",
        ),
      }),
      "did not record",
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf ${created}`,
          sandbox.workspaceCwd,
          "rec-tmpdir",
        ),
      }),
    );
  });

  test("records only the mktemp folder from D=$(mktemp -d) && echo $D && dirname $D", () => {
    const sandbox = createSandbox(tempDirs);
    const created = join(sandbox.tmpDir, "tmp.a1b2c3d4e5");
    mkdirSync(created, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          'D=$(mktemp -d) && echo "$D" && dirname "$D"',
          `${created}\n${sandbox.tmpDir}\n`,
          sandbox.workspaceCwd,
          "rec-dirname",
        ),
      }),
    );

    const rows = readLedgerRows(sandbox.stateHome, "rec-dirname");
    expect(rows).toEqual([{ host: "local", path: realpathSync(created) }]);

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          'rm -rf "$TMPDIR"',
          sandbox.workspaceCwd,
          "rec-dirname",
        ),
      }),
      "did not record",
    );
  });

  test("matches macOS -t prefix shapes and explicit -p or --tmpdir templates only", () => {
    const sandbox = createSandbox(tempDirs);
    const macStyle = join(sandbox.tmpDir, "mine.XXXXXX.a1b2c3d4");
    const customParent = join(sandbox.tmpDir, "custom-parent");
    const customChild = join(customParent, "job.z9y8x7");
    const nestedUnrelated = join(customChild, "grandchild");
    mkdirSync(macStyle, { recursive: true });
    mkdirSync(nestedUnrelated, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "mktemp -d -t mine.XXXXXX",
          `${macStyle}\n${customChild}\n`,
          sandbox.workspaceCwd,
          "rec-mac-t",
        ),
      }),
    );
    expect(readLedgerRows(sandbox.stateHome, "rec-mac-t")).toEqual([
      { host: "local", path: realpathSync(macStyle) },
    ]);

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          `mktemp -d -p ${customParent} job.XXXXXX`,
          `${customParent}\n${customChild}\n${nestedUnrelated}\n`,
          sandbox.workspaceCwd,
          "rec-custom-p",
        ),
      }),
    );
    expect(readLedgerRows(sandbox.stateHome, "rec-custom-p")).toEqual([
      { host: "local", path: realpathSync(customChild) },
    ]);
  });

  test("records ssh mktemp output only on the host that ran mktemp and only for matching templates", () => {
    const sandbox = createSandbox(tempDirs);
    const localCreated = join(sandbox.tmpDir, "local-a.123456");
    const remoteCreated = join(systemTmpRoot, "remote-b.654321");
    const unrelatedRemote = join(systemTmpRoot, "unrelated-dir");
    mkdirSync(localCreated, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "mktemp -d -t local-a.XXXXXX && ssh mac-mini 'mktemp -d -t remote-b.XXXXXX'",
          `${localCreated}\n${remoteCreated}\n${unrelatedRemote}\n`,
          sandbox.workspaceCwd,
          "rec-ssh-host",
        ),
      }),
    );

    const rows = readLedgerRows(sandbox.stateHome, "rec-ssh-host");
    expect(rows).toEqual([
      { host: "local", path: realpathSync(localCreated) },
      { host: "mac-mini", path: remoteCreated },
    ]);

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `ssh mac-mini 'rm -rf ${unrelatedRemote}'`,
          sandbox.workspaceCwd,
          "rec-ssh-host",
        ),
      }),
      "did not record",
    );
  });
});

describe("delete-safety symlinked TMPDIR and sandbox under temp root", () => {
  test("stores real paths when TMPDIR is reached through a symlink and sandbox sits under a temp root", () => {
    const sandbox = createSandbox(tempDirs);
    const realTmp = join(sandbox.root, "real-var-tmp");
    const linkedTmp = join(sandbox.root, "linked-var-tmp");
    const repoUnderTemp = join(sandbox.root, "repo-clone");
    mkdirSync(realTmp, { recursive: true });
    mkdirSync(repoUnderTemp, { recursive: true });
    symlinkSync(realTmp, linkedTmp);

    const createdViaLink = join(linkedTmp, "setup-ds.abc123");
    const createdReal = join(realTmp, "setup-ds.abc123");
    mkdirSync(createdViaLink, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        envOverrides: { TMPDIR: linkedTmp },
        payload: claudePostPayload(
          "mktemp -d -t setup-ds.XXXXXX",
          `${linkedTmp}\n${outsideTempDir}\n${createdViaLink}\n`,
          repoUnderTemp,
          "symlink-real-path",
        ),
      }),
    );

    const rows = readLedgerRows(sandbox.stateHome, "symlink-real-path");
    expect(rows).toEqual([{ host: "local", path: realpathSync(createdReal) }]);

    expectAllowed(
      runDeleteSafety({
        sandbox,
        envOverrides: { TMPDIR: linkedTmp },
        payload: claudePrePayload(
          `rm -rf ${createdViaLink}`,
          repoUnderTemp,
          "symlink-real-path",
        ),
      }),
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        envOverrides: { TMPDIR: linkedTmp },
        payload: claudePrePayload(
          `rm -rf ${createdReal}`,
          repoUnderTemp,
          "symlink-real-path",
        ),
      }),
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        envOverrides: { TMPDIR: linkedTmp },
        payload: claudePrePayload(
          "rm -rf ./local-artifact",
          outsideTempDir,
          "symlink-real-path",
        ),
      }),
    );
  });
});
