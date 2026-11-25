import { expect, test } from "bun:test";
import {
  chmodSync,
  lutimesSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { testFolder } from "./support/test-folder.ts";

test("scan-log append comparison uses captured snapshots rather than live disk state", () => {
  const root = testFolder("fingerprint-scan-log-snapshot-");
  const stateDir = join(root, "state");
  const scanLog = join(stateDir, "scan-log.jsonl");
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scanLog, "alpha\n");
    const before = captureFingerprint(root);

    writeFileSync(scanLog, "bravo\nextra\n");
    const after = captureFingerprint(root);

    writeFileSync(scanLog, "alpha\nextra\n");
    const restoredPrefixComparison = compareFingerprints(before, after, {
      allowScanLogAppend: "state/scan-log.jsonl",
    });
    expect(restoredPrefixComparison.equal).toBe(false);
    expect(
      restoredPrefixComparison.differences.some(
        (diff) =>
          diff.path === "state/scan-log.jsonl" && diff.field === "sha256",
      ),
    ).toBe(true);

    chmodSync(scanLog, 0o000);
    const unreadableLiveComparison = compareFingerprints(before, after, {
      allowScanLogAppend: "state/scan-log.jsonl",
    });
    expect(unreadableLiveComparison.equal).toBe(false);
  } finally {
    chmodSync(scanLog, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});

test("symlink resolution follows each link component before applying parent traversal", () => {
  const root = testFolder("fingerprint-link-traversal-");
  const nestedDir = join(root, "op", "nested");
  const credential = join(root, "op", "credential");
  const hop = join(root, "hop");
  const alias = join(root, "alias");
  try {
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(credential, "secret-token\n");
    chmodSync(credential, 0o000);
    symlinkSync("op/nested", hop);
    symlinkSync("hop/../credential", alias);

    const before = captureFingerprint(root);
    expect(before.entries.get("alias")?.secret).toBe(true);

    const touchedAt = new Date(Date.now() + 5_000);
    lutimesSync(alias, touchedAt, touchedAt);
    const after = captureFingerprint(root);

    const comparison = compareFingerprints(before, after);
    expect(comparison.equal).toBe(false);
    expect(
      comparison.differences.some(
        (diff) => diff.path === "alias" && diff.field === "mtimeNs",
      ),
    ).toBe(true);
  } finally {
    chmodSync(credential, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});

test("symlink target comparison uses raw bytes so distinct non-UTF-8 targets differ", () => {
  const root = testFolder("fingerprint-raw-symlink-");
  const linkPath = join(root, "raw-link");
  try {
    symlinkSync(Buffer.from([0xff]), linkPath);
    const before = captureFingerprint(root);

    unlinkSync(linkPath);
    symlinkSync(Buffer.from([0xfe]), linkPath);
    const after = captureFingerprint(root);

    const comparison = compareFingerprints(before, after, {
      afterRevert: true,
    });
    expect(comparison.equal).toBe(false);
    expect(
      comparison.differences.some(
        (diff) => diff.path === "raw-link" && diff.field === "linkTarget",
      ),
    ).toBe(true);
    expect(before.entries.get("raw-link")?.linkTarget).not.toBe(
      after.entries.get("raw-link")?.linkTarget,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
