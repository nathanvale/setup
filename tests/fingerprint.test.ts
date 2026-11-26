import { expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
  secretPathPattern,
} from "./support/fingerprint.ts";
import { testFolder } from "./support/test-folder.ts";

test("equal-length in-place rewrite of a fixture file turns the comparison red", () => {
  const root = testFolder("fingerprint-rewrite-");
  try {
    const filePath = join(root, "config.txt");
    writeFileSync(filePath, "alpha-1234\n");

    const before = captureFingerprint(root);
    const descriptor = openSync(filePath, "r+");
    try {
      writeSync(descriptor, Buffer.from("bravo-5678\n"), 0, 11, 0);
    } finally {
      closeSync(descriptor);
    }
    const after = captureFingerprint(root);

    const comparison = compareFingerprints(before, after);
    expect(comparison.equal).toBe(false);
    expect(comparison.differences).toHaveLength(1);
    expect(comparison.differences[0]?.path).toBe("config.txt");
    expect(comparison.differences[0]?.field).toBe("sha256");
    expect(comparison.differences[0]?.before).not.toContain("alpha-1234");
    expect(comparison.differences[0]?.after).not.toContain("bravo-5678");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("touch of a mode 000 secret-shaped fixture file turns comparison red without opening it", () => {
  const root = testFolder("fingerprint-secret-");
  const secretFile = join(root, ".env");
  const realSecretDir = join(root, "real-store", "op");
  const resolvedSecretFile = join(realSecretDir, "session.json");
  const linkedRoot = join(root, "linked-view");
  try {
    expect(secretPathPattern.test(".env")).toBe(true);
    expect(secretPathPattern.test("nested/.env.local")).toBe(true);
    expect(secretPathPattern.test("op/config")).toBe(true);
    expect(secretPathPattern.test("gh/hosts.yml")).toBe(true);
    expect(secretPathPattern.test("gcloud/credentials.db")).toBe(true);
    expect(secretPathPattern.test("login.keychain")).toBe(true);
    expect(secretPathPattern.test("login.keychain-db")).toBe(true);
    expect(secretPathPattern.test("config/settings.json")).toBe(false);

    writeFileSync(secretFile, "SECRET=top-secret-value\n");
    chmodSync(secretFile, 0o000);

    mkdirSync(realSecretDir, { recursive: true });
    writeFileSync(resolvedSecretFile, "token-secret-value\n");
    chmodSync(resolvedSecretFile, 0o000);
    symlinkSync(realSecretDir, linkedRoot);

    const before = captureFingerprint(root);
    const beforeResolved = captureFingerprint(linkedRoot);

    const touchedAt = new Date(Date.now() + 5_000);
    utimesSync(secretFile, touchedAt, touchedAt);
    utimesSync(resolvedSecretFile, touchedAt, touchedAt);

    const after = captureFingerprint(root);
    const afterResolved = captureFingerprint(linkedRoot);

    const comparison = compareFingerprints(before, after);
    expect(comparison.equal).toBe(false);
    expect(
      comparison.differences.some(
        (diff) => diff.path === ".env" && diff.field === "mtimeNs",
      ),
    ).toBe(true);

    const resolvedComparison = compareFingerprints(
      beforeResolved,
      afterResolved,
    );
    expect(resolvedComparison.equal).toBe(false);
    expect(
      resolvedComparison.differences.some(
        (diff) => diff.path === "session.json" && diff.field === "mtimeNs",
      ),
    ).toBe(true);
  } finally {
    chmodSync(secretFile, 0o600);
    chmodSync(resolvedSecretFile, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});

test("untouched fixture compares equal twice", () => {
  const root = testFolder("fingerprint-untouched-");
  try {
    mkdirSync(join(root, "nested"), { recursive: true });
    writeFileSync(join(root, "nested", "note.txt"), "hello world\n");
    symlinkSync("note.txt", join(root, "nested", "alias"));

    const first = captureFingerprint(root);
    const second = captureFingerprint(root);
    const third = captureFingerprint(root);

    expect(compareFingerprints(first, second)).toEqual({
      equal: true,
      differences: [],
    });
    expect(compareFingerprints(second, third)).toEqual({
      equal: true,
      differences: [],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each exception option admits only its own path", () => {
  const root = testFolder("fingerprint-exceptions-");
  try {
    mkdirSync(join(root, "state", "migration"), { recursive: true });
    const scanLog = join(root, "state", "scan-log.jsonl");
    const otherLog = join(root, "state", "other.jsonl");
    const regularFile = join(root, "pointer.md");
    const linkFile = join(root, "pointer-link");

    writeFileSync(scanLog, '{"date":"2026-11-26","clean":true}\n');
    writeFileSync(otherLog, "untouched\n");
    writeFileSync(regularFile, "same content\n");
    symlinkSync("pointer.md", linkFile);

    const before = captureFingerprint(root);

    appendFileSync(scanLog, '{"date":"2026-11-27","clean":true}\n');
    const afterScanAppend = captureFingerprint(root);
    expect(compareFingerprints(before, afterScanAppend).equal).toBe(false);
    expect(
      compareFingerprints(before, afterScanAppend, {
        allowScanLogAppend: "state/scan-log.jsonl",
      }),
    ).toEqual({ equal: true, differences: [] });

    writeFileSync(otherLog, "changed\n");
    const afterOtherChange = captureFingerprint(root);
    const otherChangeResult = compareFingerprints(before, afterOtherChange, {
      allowScanLogAppend: "state/scan-log.jsonl",
    });
    expect(otherChangeResult.equal).toBe(false);
    expect(
      otherChangeResult.differences.every(
        (diff) => diff.path === "state/other.jsonl",
      ),
    ).toBe(true);

    writeFileSync(otherLog, "untouched\n");
    writeFileSync(scanLog, '{"date":"2026-11-28","clean":true}\n');
    const afterScanOverwrite = captureFingerprint(root);
    expect(
      compareFingerprints(before, afterScanOverwrite, {
        allowScanLogAppend: "state/scan-log.jsonl",
      }).equal,
    ).toBe(false);

    const beforeLedger = captureFingerprint(root);
    const ledgerDir = join(root, "state", "migration", "config-split-1");
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(join(ledgerDir, "ledger.jsonl"), '{"state":"done"}\n');
    const afterLedger = captureFingerprint(root);
    expect(compareFingerprints(beforeLedger, afterLedger).equal).toBe(false);
    expect(
      compareFingerprints(beforeLedger, afterLedger, {
        allowLedgerFolder: "state/migration/config-split-1",
      }),
    ).toEqual({ equal: true, differences: [] });

    const siblingLedgerDir = join(
      root,
      "state",
      "migration",
      "config-split-1-extra",
    );
    mkdirSync(siblingLedgerDir, { recursive: true });
    writeFileSync(join(siblingLedgerDir, "rogue.txt"), "nope\n");
    const afterSiblingLedger = captureFingerprint(root);
    const siblingResult = compareFingerprints(
      beforeLedger,
      afterSiblingLedger,
      {
        allowLedgerFolder: "state/migration/config-split-1",
      },
    );
    expect(siblingResult.equal).toBe(false);
    expect(
      siblingResult.differences.some(
        (diff) =>
          diff.path === "state/migration/config-split-1-extra/rogue.txt",
      ),
    ).toBe(true);

    rmSync(siblingLedgerDir, { recursive: true, force: true });
    const beforeRevert = captureFingerprint(root);
    const tempFile = join(root, "pointer.md.tmp");
    writeFileSync(tempFile, "same content\n");
    renameSync(tempFile, regularFile);
    unlinkSync(linkFile);
    symlinkSync("pointer.md", linkFile);
    const afterRecreate = captureFingerprint(root);
    expect(compareFingerprints(beforeRevert, afterRecreate).equal).toBe(false);
    expect(
      compareFingerprints(beforeRevert, afterRecreate, { afterRevert: true }),
    ).toEqual({ equal: true, differences: [] });

    writeFileSync(regularFile, "different content\n");
    const afterContentDrift = captureFingerprint(root);
    expect(
      compareFingerprints(beforeRevert, afterContentDrift, {
        afterRevert: true,
      }).equal,
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("secret-shaped fixture file renamed away and back passes under revert while touch fails read-only", () => {
  const root = testFolder("fingerprint-secret-revert-");
  const secretFile = join(root, ".env");
  const movedFile = join(root, "moved-secret");
  try {
    writeFileSync(secretFile, "TOKEN=do-not-open\n");
    chmodSync(secretFile, 0o000);

    const before = captureFingerprint(root);
    renameSync(secretFile, movedFile);
    renameSync(movedFile, secretFile);
    const afterRenameBack = captureFingerprint(root);

    expect(
      compareFingerprints(before, afterRenameBack, { afterRevert: true }),
    ).toEqual({ equal: true, differences: [] });

    const touchedAt = new Date(Date.now() + 5_000);
    utimesSync(secretFile, touchedAt, touchedAt);
    const afterTouch = captureFingerprint(root);

    const readOnlyComparison = compareFingerprints(before, afterTouch);
    expect(readOnlyComparison.equal).toBe(false);
    expect(
      readOnlyComparison.differences.some(
        (diff) =>
          diff.path === ".env" &&
          (diff.field === "mtimeNs" || diff.field === "ctimeNs"),
      ),
    ).toBe(true);
  } finally {
    chmodSync(secretFile, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});

test("unreadable secret directory fails closed even when only a child is touched", () => {
  const root = testFolder("fingerprint-unreadable-dir-");
  const secretDir = join(root, "op");
  const secretChild = join(secretDir, "session.json");
  try {
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(secretChild, '{"token":"secret"}\n');
    chmodSync(secretDir, 0o300);

    const before = captureFingerprint(root);
    const touchedAt = new Date(Date.now() + 5_000);
    utimesSync(secretChild, touchedAt, touchedAt);
    const after = captureFingerprint(root);

    const comparison = compareFingerprints(before, after);
    expect(comparison.equal).toBe(false);
    expect(
      comparison.differences.some(
        (diff) => diff.path === "op" && diff.field === "unreadable",
      ),
    ).toBe(true);
    expect(compareFingerprints(before, before).equal).toBe(false);
  } finally {
    chmodSync(secretDir, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan-log allowance never applies to a secret-shaped path", () => {
  const root = testFolder("fingerprint-secret-scan-log-");
  const secretDir = join(root, "op");
  const secretLog = join(secretDir, "scan-log.jsonl");
  try {
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(secretLog, '{"entry":1}\n');
    chmodSync(secretLog, 0o000);

    const before = captureFingerprint(root);
    const touchedAt = new Date(Date.now() + 5_000);
    utimesSync(secretLog, touchedAt, touchedAt);
    const afterTouch = captureFingerprint(root);

    const touchComparison = compareFingerprints(before, afterTouch, {
      allowScanLogAppend: "op/scan-log.jsonl",
    });
    expect(touchComparison.equal).toBe(false);
    expect(
      touchComparison.differences.some(
        (diff) => diff.path === "op/scan-log.jsonl" && diff.field === "mtimeNs",
      ),
    ).toBe(true);

    chmodSync(secretLog, 0o600);
    appendFileSync(secretLog, '{"entry":2}\n');
    chmodSync(secretLog, 0o000);
    const afterAppend = captureFingerprint(root);

    const appendComparison = compareFingerprints(before, afterAppend, {
      allowScanLogAppend: "op/scan-log.jsonl",
    });
    expect(appendComparison.equal).toBe(false);
    expect(
      appendComparison.differences.some(
        (diff) => diff.path === "op/scan-log.jsonl" && diff.field === "size",
      ),
    ).toBe(true);
  } finally {
    chmodSync(secretLog, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});

test("after-revert keeps inode checks for replaced directories", () => {
  const root = testFolder("fingerprint-revert-dir-");
  const targetDir = join(root, "dir");
  const replacementDir = join(root, "dir-replacement");
  try {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "note.txt"), "same\n");

    const before = captureFingerprint(root);
    mkdirSync(replacementDir, { recursive: true });
    writeFileSync(join(replacementDir, "note.txt"), "same\n");
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(replacementDir, targetDir);
    const after = captureFingerprint(root);

    const comparison = compareFingerprints(before, after, {
      afterRevert: true,
    });
    expect(comparison.equal).toBe(false);
    expect(
      comparison.differences.some(
        (diff) => diff.path === "dir" && diff.field === "inode",
      ),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan-log allowance rejects a file replaced by rename", () => {
  const root = testFolder("fingerprint-scan-log-replace-");
  const stateDir = join(root, "state");
  const scanLog = join(stateDir, "scan-log.jsonl");
  const replacementLog = join(stateDir, "scan-log.jsonl.tmp");
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scanLog, '{"date":"2026-11-26","clean":true}\n');

    const before = captureFingerprint(root);
    const beforeInode = lstatSync(scanLog, { bigint: true }).ino;

    writeFileSync(replacementLog, '{"date":"2026-11-26","clean":true}\n');
    expect(lstatSync(replacementLog, { bigint: true }).ino).not.toBe(
      beforeInode,
    );
    renameSync(replacementLog, scanLog);
    const afterSameContentReplace = captureFingerprint(root);

    const sameContentComparison = compareFingerprints(
      before,
      afterSameContentReplace,
      { allowScanLogAppend: "state/scan-log.jsonl" },
    );
    expect(sameContentComparison.equal).toBe(false);
    expect(
      sameContentComparison.differences.some(
        (diff) =>
          diff.path === "state/scan-log.jsonl" && diff.field === "inode",
      ),
    ).toBe(true);

    const beforeAppended = captureFingerprint(root);
    const beforeAppendedInode = lstatSync(scanLog, { bigint: true }).ino;
    writeFileSync(
      replacementLog,
      '{"date":"2026-11-26","clean":true}\n{"date":"2026-11-27","clean":true}\n',
    );
    expect(lstatSync(replacementLog, { bigint: true }).ino).not.toBe(
      beforeAppendedInode,
    );
    renameSync(replacementLog, scanLog);
    const afterAppendedReplace = captureFingerprint(root);

    const appendedReplaceComparison = compareFingerprints(
      beforeAppended,
      afterAppendedReplace,
      { allowScanLogAppend: "state/scan-log.jsonl" },
    );
    expect(appendedReplaceComparison.equal).toBe(false);
    expect(
      appendedReplaceComparison.differences.some(
        (diff) =>
          diff.path === "state/scan-log.jsonl" && diff.field === "inode",
      ),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("marks SSH keys, certificate files, and .ssh or .gnupg paths as secret without hashing", () => {
  const root = testFolder("fingerprint-ssh-cert-");
  const rsaKey = join(root, "id_rsa");
  const pemFile = join(root, "a.pem");
  writeFileSync(rsaKey, "PRIVATE KEY MATERIAL\n");
  writeFileSync(pemFile, "CERT MATERIAL\n");
  chmodSync(rsaKey, 0o000);
  chmodSync(pemFile, 0o000);
  try {
    expect(secretPathPattern.test(".ssh/config")).toBe(true);
    expect(secretPathPattern.test(".ssh/id_ed25519")).toBe(true);
    expect(secretPathPattern.test(".gnupg/secring.gpg")).toBe(true);
    expect(secretPathPattern.test("id_rsa")).toBe(true);
    expect(secretPathPattern.test("keys/id_ed25519")).toBe(true);
    expect(secretPathPattern.test("cert.pem")).toBe(true);
    expect(secretPathPattern.test("server.key")).toBe(true);
    expect(secretPathPattern.test("bundle.p12")).toBe(true);
    expect(secretPathPattern.test("bundle.pfx")).toBe(true);
    expect(secretPathPattern.test("app.keystore")).toBe(true);
    expect(secretPathPattern.test("vault.kdbx")).toBe(true);
    expect(secretPathPattern.test(".claude/rules/keynotes.md")).toBe(false);
    expect(secretPathPattern.test("code/dotfiles-private/x")).toBe(false);

    const snapshot = captureFingerprint(root);
    const rsaEntry = snapshot.entries.get("id_rsa");
    const pemEntry = snapshot.entries.get("a.pem");
    expect(rsaEntry?.secret).toBe(true);
    expect(rsaEntry?.sha256).toBeNull();
    expect(pemEntry?.secret).toBe(true);
    expect(pemEntry?.sha256).toBeNull();
  } finally {
    chmodSync(rsaKey, 0o600);
    chmodSync(pemFile, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});
