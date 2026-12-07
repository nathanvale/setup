import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  antigravityPrePayload,
  claudePostPayload,
  claudePrePayload,
  codexPostPayload,
  codexPrePayload,
  createSandbox,
  expectAllowed,
  expectAntigravityDeny,
  expectClaudeOrCodexDeny,
  macPrivateTmpRoot,
  runDeleteSafety,
  sessionLedgerPath,
  systemTmpRoot,
} from "./support/delete-safety-fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("delete-safety PreToolUse refusals", () => {
  test("refuses unrecorded temp-root delete across Claude, Codex, and Antigravity", () => {
    const sandbox = createSandbox(tempDirs);
    const unrecorded = join(sandbox.tmpDir, "not-mine");
    mkdirSync(unrecorded, { recursive: true });
    const command = `rm -rf ${unrecorded}`;

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(command, sandbox.workspaceCwd),
      }),
      "did not record",
    );
    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: codexPrePayload(command, sandbox.workspaceCwd),
      }),
      "did not record",
    );
    expectAntigravityDeny(
      runDeleteSafety({
        sandbox,
        payload: antigravityPrePayload(command, sandbox.workspaceCwd),
      }),
      "did not record",
    );
  });

  test("refuses glob or wildcard targets inside a temp root even when the parent folder is recorded", () => {
    const sandbox = createSandbox(tempDirs);
    const recorded = join(sandbox.tmpDir, "setup-ds.glob12");
    mkdirSync(recorded, { recursive: true });
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "mktemp -d -t setup-ds.XXXXXX",
          `${recorded}\n`,
          sandbox.workspaceCwd,
        ),
      }),
    );

    const wildcardPatterns = [
      `${recorded}/*`,
      `${recorded}/item-?`,
      `${recorded}/item-[0-9]`,
      `${recorded}/{a,b}`,
    ];
    for (const target of wildcardPatterns) {
      expectClaudeOrCodexDeny(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(`rm -rf ${target}`, sandbox.workspaceCwd),
        }),
        "wildcard",
      );
    }
  });

  test("refuses command substitution in a delete target inside a temp root", () => {
    const sandbox = createSandbox(tempDirs);
    const result = runDeleteSafety({
      sandbox,
      payload: claudePrePayload(
        `rm -rf ${sandbox.tmpDir}/$(echo sub)`,
        sandbox.workspaceCwd,
      ),
    });
    expectClaudeOrCodexDeny(result, "command substitution");
  });

  test("refuses ssh remote delete of an unrecorded path and isolates recorded hosts", () => {
    const sandbox = createSandbox(tempDirs);
    const remotePath = join(systemTmpRoot, "setup-ds.rem123");

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `ssh mac-mini 'rm -rf ${remotePath}'`,
          sandbox.workspaceCwd,
        ),
      }),
      "mac-mini",
    );

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "ssh mac-mini 'mktemp -d -t setup-ds.XXXXXX'",
          `${remotePath}\n`,
          sandbox.workspaceCwd,
        ),
      }),
    );

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `ssh mac-mini "rm -rf ${remotePath}"`,
          sandbox.workspaceCwd,
        ),
      }),
    );

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `ssh other-host 'rm -rf ${remotePath}'`,
          sandbox.workspaceCwd,
        ),
      }),
      "other-host",
    );
  });

  test("refuses unknown variable targets that could resolve inside a temp root", () => {
    const sandbox = createSandbox(tempDirs);
    for (const command of ['rm -rf "$X"', 'rm -rf "${X}/y"']) {
      expectClaudeOrCodexDeny(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
        "unknown",
      );
    }
  });

  test("fails closed on malformed hook input", () => {
    const sandbox = createSandbox(tempDirs);
    expectClaudeOrCodexDeny(
      runDeleteSafety({ sandbox, rawStdin: "{not-json" }),
      "malformed",
    );
  });

  test("class matrix: refuses every delete verb and shell wrapper targeting an unrecorded temp path", () => {
    const sandbox = createSandbox(tempDirs);
    const target = join(sandbox.tmpDir, "unrecorded-matrix");
    mkdirSync(target, { recursive: true });
    const verbs = [
      `rm -rf ${target}`,
      `rmdir ${target}`,
      `trash ${target}`,
      `find ${target} -delete`,
      `find ${target} -exec rm -rf {} +`,
    ];
    const wrappers = [
      (cmd: string) => cmd,
      (cmd: string) => `bash -c "${cmd}"`,
      (cmd: string) => `sh -c '${cmd}'`,
      (cmd: string) => `true && ${cmd}`,
    ];
    for (const verb of verbs) {
      for (const wrap of wrappers) {
        expectClaudeOrCodexDeny(
          runDeleteSafety({
            sandbox,
            payload: claudePrePayload(wrap(verb), sandbox.workspaceCwd),
          }),
          "did not record",
        );
      }
    }
  });
});

describe("delete-safety positive controls and macOS link resolution", () => {
  test("allows deleting a recorded mktemp -d folder and a path under it", () => {
    const sandbox = createSandbox(tempDirs);
    const created = join(sandbox.tmpDir, "setup-ds.abc123");
    mkdirSync(join(created, "nested"), { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "mktemp -d -t setup-ds.XXXXXX",
          `${created}\n`,
          sandbox.workspaceCwd,
          "Session_One!",
        ),
      }),
    );

    const ledgerFile = sessionLedgerPath(sandbox.stateHome, "session-one");
    expect(statSync(ledgerFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(ledgerFile, "utf8")).toContain(realpathSync(created));

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf ${join(created, "nested")}`,
          sandbox.workspaceCwd,
          "Session_One!",
        ),
      }),
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf ${created}`,
          sandbox.workspaceCwd,
          "Session_One!",
        ),
      }),
    );
  });

  test('allows same-command D=$(mktemp -d ...) && ... && rm -rf "$D" and its subpath', () => {
    const sandbox = createSandbox(tempDirs);
    const commands = [
      'D=$(mktemp -d -t setup-ds.XXXXXX) && mkdir -p "$D/sub" && rm -rf "$D/sub" && rm -rf "$D"',
      'D=$(ssh mac-mini "mktemp -d -t setup-ds.XXXXXX") && ssh mac-mini "rm -rf $D"',
    ];
    for (const command of commands) {
      expectAllowed(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
      );
      expectAllowed(
        runDeleteSafety({
          sandbox,
          payload: antigravityPrePayload(command, sandbox.workspaceCwd),
        }),
      );
    }
  });

  test("passes deletes outside every temp root, non-shell tools, and non-delete commands untouched", () => {
    const sandbox = createSandbox(tempDirs);
    const payloads = [
      claudePrePayload("rm -rf ./dist", sandbox.workspaceCwd),
      claudePrePayload('rm -rf "$HOME/project/dist"', sandbox.workspaceCwd),
      claudePrePayload("git status", sandbox.workspaceCwd),
      {
        session_id: "sess-1",
        cwd: sandbox.workspaceCwd,
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_input: { file_path: "README.md" },
      },
      antigravityPrePayload("rm -rf /tmp/x", sandbox.workspaceCwd, "read_file"),
    ];
    for (const payload of payloads) {
      expectAllowed(runDeleteSafety({ sandbox, payload }));
    }
  });

  test("records Codex string tool_response and ignores non-directories or paths outside temp roots", () => {
    const sandbox = createSandbox(tempDirs);
    const validDir = join(sandbox.tmpDir, "setup-ds.cdx123");
    const regularFile = join(sandbox.tmpDir, "setup-ds.txt123");
    const outsideDir = join(sep, "usr");
    mkdirSync(validDir, { recursive: true });
    writeFileSync(regularFile, "not a directory\n");

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: codexPostPayload(
          "mktemp -d -t setup-ds.XXXXXX",
          `${validDir}\n${regularFile}\n${outsideDir}\n`,
          sandbox.workspaceCwd,
          "codex-rec",
        ),
      }),
    );

    const ledgerFile = sessionLedgerPath(sandbox.stateHome, "codex-rec");
    const ledgerText = readFileSync(ledgerFile, "utf8");
    expect(ledgerText).toContain(realpathSync(validDir));
    expect(ledgerText).not.toContain(regularFile);
    expect(ledgerText).not.toContain(outsideDir);

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: codexPrePayload(
          `rm -rf ${validDir}`,
          sandbox.workspaceCwd,
          "codex-rec",
        ),
      }),
    );
    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: codexPrePayload(
          `rm -rf ${regularFile}`,
          sandbox.workspaceCwd,
          "codex-rec",
        ),
      }),
      "did not record",
    );
  });

  test("treats /tmp/x and /private/tmp/x and symlinked TMPDIR as the same target", () => {
    const sandbox = createSandbox(tempDirs);
    const realBase = join(sandbox.root, "real-tmp");
    const linkedBase = join(sandbox.root, "linked-tmp");
    mkdirSync(realBase, { recursive: true });
    symlinkSync(realBase, linkedBase);
    const createdViaLink = join(linkedBase, "tmp.a1b2c3d4");
    mkdirSync(createdViaLink, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        envOverrides: { TMPDIR: linkedBase },
        payload: claudePostPayload(
          "mktemp -d",
          `${createdViaLink}\n`,
          sandbox.workspaceCwd,
          "link-sess",
        ),
      }),
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        envOverrides: { TMPDIR: linkedBase },
        payload: claudePrePayload(
          `rm -rf ${join(realBase, "tmp.a1b2c3d4")}`,
          sandbox.workspaceCwd,
          "link-sess",
        ),
      }),
    );

    const macAliasDir = join(systemTmpRoot, "tmp.mac12345");
    const macPrivateAliasDir = join(macPrivateTmpRoot, "tmp.mac12345");
    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `ssh mac-mini 'rm -rf ${macPrivateAliasDir}'`,
          sandbox.workspaceCwd,
          "mac-sess",
        ),
      }),
      "did not record",
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "ssh mac-mini 'mktemp -d'",
          `${macAliasDir}\n`,
          sandbox.workspaceCwd,
          "mac-sess",
        ),
      }),
    );
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `ssh mac-mini 'rm -rf ${macPrivateAliasDir}'`,
          sandbox.workspaceCwd,
          "mac-sess",
        ),
      }),
    );

    if (
      sandbox.tmpDir.startsWith(`${systemTmpRoot}/`) ||
      sandbox.tmpDir.startsWith(`${macPrivateTmpRoot}/`)
    ) {
      const localAlias = join(sandbox.tmpDir, "tmp.loc12345");
      mkdirSync(localAlias, { recursive: true });
      const swappedTarget = localAlias.startsWith(`${macPrivateTmpRoot}/`)
        ? join(systemTmpRoot, localAlias.slice(macPrivateTmpRoot.length + 1))
        : join(macPrivateTmpRoot, localAlias.slice(systemTmpRoot.length + 1));

      expectAllowed(
        runDeleteSafety({
          sandbox,
          payload: claudePostPayload(
            "mktemp -d",
            `${localAlias}\n`,
            sandbox.workspaceCwd,
            "mac-local-sess",
          ),
        }),
      );
      expectAllowed(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(
            `rm -rf ${swappedTarget}`,
            sandbox.workspaceCwd,
            "mac-local-sess",
          ),
        }),
      );
    }
  });
});
