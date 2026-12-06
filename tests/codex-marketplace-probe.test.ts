import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCodexMarketplaceOutput } from "../src/shared/codex-marketplaces.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(60_000);

const probeMarketplaceName = "setup-probe-marketplace";

function resolveCodexProbe(
  pathEnv: string,
  report: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
): { readonly binary: string } | { readonly skipReason: string } {
  const codexBinary = Bun.which("codex", { PATH: pathEnv });
  if (codexBinary !== null) return { binary: codexBinary };
  const skipReason = "codex-marketplace-probe: skipped, codex is not on PATH";
  report(skipReason);
  return { skipReason };
}

describe("real codex marketplace probe (AC-8)", () => {
  test("control: skips and reports why when codex is absent from PATH", () => {
    const emptyDir = testFolder("setup-71-ac8-empty-");
    const messages: string[] = [];
    try {
      const resolved = resolveCodexProbe(emptyDir, (line) => {
        messages.push(line);
      });
      expect("skipReason" in resolved).toBe(true);
      if (!("skipReason" in resolved)) return;
      expect(resolved.skipReason).toContain("codex");
      expect(resolved.skipReason).toContain("skipped");
      expect(messages).toEqual([resolved.skipReason]);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test("runs real codex marketplace add then list --json in a temporary CODEX_HOME, or skips when codex is absent", () => {
    const resolved = resolveCodexProbe(process.env.PATH ?? "");
    if ("skipReason" in resolved) {
      expect(resolved.skipReason.length).toBeGreaterThan(0);
      return;
    }

    const root = testFolder("setup-71-ac8-codex-home-");
    try {
      const codexHome = join(root, "codex-home");
      const marketplaceDir = join(root, "marketplace");
      const manifestDir = join(marketplaceDir, ".agents", "plugins");
      mkdirSync(codexHome, { recursive: true });
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(
        join(manifestDir, "marketplace.json"),
        `${JSON.stringify(
          {
            name: probeMarketplaceName,
            interface: { displayName: "Setup Probe" },
            plugins: [],
          },
          null,
          2,
        )}\n`,
      );

      const probeEnv = {
        ...process.env,
        CODEX_HOME: codexHome,
      };
      const addRun = Bun.spawnSync(
        [
          resolved.binary,
          "plugin",
          "marketplace",
          "add",
          marketplaceDir,
          "--json",
        ],
        {
          env: probeEnv,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        },
      );
      expect({
        signalCode: addRun.signalCode ?? null,
        exitedDueToTimeout: addRun.exitedDueToTimeout,
        exitCode: addRun.exitCode,
      }).toEqual({
        signalCode: null,
        exitedDueToTimeout: false,
        exitCode: 0,
      });
      const addParsed: unknown = JSON.parse(addRun.stdout.toString());
      expect(addParsed).toEqual({
        marketplaceName: probeMarketplaceName,
        installedRoot: marketplaceDir,
        alreadyAdded: false,
      });

      const listRun = Bun.spawnSync(
        [resolved.binary, "plugin", "marketplace", "list", "--json"],
        {
          env: probeEnv,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        },
      );
      expect({
        signalCode: listRun.signalCode ?? null,
        exitedDueToTimeout: listRun.exitedDueToTimeout,
        exitCode: listRun.exitCode,
      }).toEqual({
        signalCode: null,
        exitedDueToTimeout: false,
        exitCode: 0,
      });

      const listed = parseCodexMarketplaceOutput(listRun.stdout.toString());
      expect(listed).not.toBeNull();
      expect(listed?.get(probeMarketplaceName)).toEqual({
        sourceType: "local",
        source: marketplaceDir,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
