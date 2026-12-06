import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import {
  loadCodexMarketplaceSpecs,
  parseCodexMarketplaceOutput,
} from "../src/shared/codex-marketplaces.ts";
import {
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
  writeFakeCodexBinary,
} from "./support/codex-marketplace-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { readStubCalls, runSetupCli } from "./support/install-fixture.ts";
import { runWithoutMutation } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function writeFixtureRepoWithMarketplaces(
  root: string,
  marketplacesJson: string,
): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config"), { recursive: true });
  writeFileSync(
    join(fixtureRepo, "config", "links.json"),
    JSON.stringify({ version: 1, links: [] }),
  );
  writeFileSync(
    join(fixtureRepo, "config", "seeds.json"),
    JSON.stringify({ version: 1, seeds: [] }),
  );
  for (const name of ["brew", "mise"]) {
    symlinkSync(
      join(repoRoot, "config", name),
      join(fixtureRepo, "config", name),
    );
  }
  for (const name of ["owned-key", "pointer"]) {
    symlinkSync(join(repoRoot, name), join(fixtureRepo, name));
  }
  writeFileSync(
    join(fixtureRepo, "config", "codex-marketplaces.json"),
    marketplacesJson,
  );
  return fixtureRepo;
}

function envelopeMessage(parsed: unknown): string {
  return String(Reflect.get(Object(parsed), "message"));
}

describe("Codex marketplace drift repair and stricter parsing", () => {
  test("missing Codex marketplace drift message includes Repair: run setup install.", () => {
    const root = testFolder("setup-71-missing-repair-");
    try {
      const cleanEnv = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], cleanEnv.env)
          .exitCode,
      ).toBe(0);

      writeFakeCodexBinary(join(root, "stub-bin"), cleanEnv.logFile, {
        listPayload: {
          marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
            (entry) => entry.name !== "monash-plugins",
          ),
        },
      });
      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
          data: { ok: false },
        },
      });
      const message = envelopeMessage(checked.parsed);
      expect(message).toContain("monash-plugins (missing)");
      expect(message).toContain("Repair: run setup install.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("generic check drift with a source-drifted Codex marketplace includes its remove-then-install repair", () => {
    const root = testFolder("setup-71-generic-source-drift-");
    try {
      const cleanEnv = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], cleanEnv.env)
          .exitCode,
      ).toBe(0);

      rmSync(join(cleanEnv.home, ".codex", "AGENTS.md"));
      writeFakeCodexBinary(join(root, "stub-bin"), cleanEnv.logFile, {
        listPayload: {
          marketplaces: recordedCodexMarketplacePayload.marketplaces.map(
            (entry) =>
              entry.name === "mattpocock"
                ? {
                    ...entry,
                    marketplaceSource: {
                      sourceType: "git",
                      source: "https://github.com/other/skills.git",
                    },
                  }
                : entry,
          ),
        },
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_CHECK_DRIFT", data: { ok: false } },
      });
      const message = envelopeMessage(checked.parsed);
      expect(message).toContain("mattpocock (different)");
      expect(message).toContain("Repair:");
      expect(message).toContain("codex plugin marketplace remove mattpocock");
      expect(message).toContain("setup install");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("generic check drift with a missing Codex marketplace includes a repair", () => {
    const root = testFolder("setup-71-generic-missing-drift-");
    try {
      const cleanEnv = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], cleanEnv.env)
          .exitCode,
      ).toBe(0);

      rmSync(join(cleanEnv.home, ".codex", "AGENTS.md"));
      writeFakeCodexBinary(join(root, "stub-bin"), cleanEnv.logFile, {
        listPayload: {
          marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
            (entry) => entry.name !== "monash-plugins",
          ),
        },
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_CHECK_DRIFT", data: { ok: false } },
      });
      const message = envelopeMessage(checked.parsed);
      expect(message).toContain("monash-plugins (missing)");
      expect(message).toContain("Repair:");
      expect(message.toLowerCase()).toContain("setup install");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parseCodexMarketplaceOutput accepts string, null, and absent sourceType and source, and refuses non-string values", () => {
    const validPayload = JSON.stringify({
      marketplaces: [
        { name: "absent-source-obj", root: "/fixture/a" },
        {
          name: "null-fields",
          root: "/fixture/b",
          marketplaceSource: { sourceType: null, source: null },
        },
        { name: "absent-fields", root: "/fixture/c", marketplaceSource: {} },
        {
          name: "string-fields",
          root: "/fixture/d",
          marketplaceSource: {
            sourceType: "git",
            source: "https://github.com/mattpocock/skills.git",
          },
        },
      ],
    });
    const parsedValid = parseCodexMarketplaceOutput(validPayload);
    expect(parsedValid).not.toBeNull();
    expect(parsedValid?.get("absent-source-obj")).toEqual({
      sourceType: null,
      source: null,
    });
    expect(parsedValid?.get("null-fields")).toEqual({
      sourceType: null,
      source: null,
    });
    expect(parsedValid?.get("absent-fields")).toEqual({
      sourceType: null,
      source: null,
    });
    expect(parsedValid?.get("string-fields")).toEqual({
      sourceType: "git",
      source: "https://github.com/mattpocock/skills.git",
    });

    const malformedCases: readonly {
      readonly label: string;
      readonly marketplaceSource: Record<string, unknown>;
    }[] = [
      {
        label: "numeric sourceType",
        marketplaceSource: {
          sourceType: 42,
          source: "https://github.com/mattpocock/skills.git",
        },
      },
      {
        label: "boolean sourceType with null source",
        marketplaceSource: { sourceType: true, source: null },
      },
      {
        label: "object sourceType",
        marketplaceSource: {
          sourceType: { kind: "git" },
          source: "https://github.com/mattpocock/skills.git",
        },
      },
      {
        label: "array sourceType",
        marketplaceSource: {
          sourceType: ["git"],
          source: "https://github.com/mattpocock/skills.git",
        },
      },
      {
        label: "numeric source",
        marketplaceSource: { sourceType: "git", source: 123 },
      },
      {
        label: "boolean source",
        marketplaceSource: { sourceType: "git", source: false },
      },
      {
        label: "object source",
        marketplaceSource: { sourceType: "git", source: { url: "x" } },
      },
      {
        label: "array source",
        marketplaceSource: { sourceType: "git", source: ["x"] },
      },
    ];

    for (const testCase of malformedCases) {
      const badPayload = JSON.stringify({
        marketplaces: [
          {
            name: "mattpocock",
            root: "/fixture/mattpocock",
            marketplaceSource: testCase.marketplaceSource,
          },
        ],
      });
      expect(
        parseCodexMarketplaceOutput(badPayload),
        testCase.label,
      ).toBeNull();
    }
  });

  test("list --json with non-string sourceType or source is refused in both check and install with Repair", () => {
    const root = testFolder("setup-71-bad-nested-source-");
    try {
      const payloads = [
        JSON.stringify({
          marketplaces: [
            {
              name: "mattpocock",
              root: join(root, "mattpocock"),
              marketplaceSource: {
                sourceType: 99,
                source: "https://github.com/mattpocock/skills.git",
              },
            },
          ],
        }),
        JSON.stringify({
          marketplaces: [
            {
              name: "mattpocock",
              root: join(root, "mattpocock"),
              marketplaceSource: { sourceType: "git", source: 99 },
            },
          ],
        }),
      ];

      for (const [index, rawListStdout] of payloads.entries()) {
        const caseRoot = join(root, `case-${String(index)}`);
        const cleanEnv = makeMarketplaceFixtureEnv(caseRoot, {
          listPayload: recordedCodexMarketplacePayload,
        });
        expect(
          runSetupCli(
            ["install", "--profile", "desktop", "--json"],
            cleanEnv.env,
          ).exitCode,
        ).toBe(0);

        writeFakeCodexBinary(join(caseRoot, "stub-bin"), cleanEnv.logFile, {
          rawListStdout,
        });

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          cleanEnv.home,
          cleanEnv.stateHome,
          cleanEnv.env,
        );
        expect(checked.exitCode).toBe(3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
            data: { ok: false, codexMarketplaces: [] },
          },
        });
        expect(envelopeMessage(checked.parsed)).toContain("Repair:");

        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          cleanEnv.env,
        );
        expect(installed.exitCode).toBe(3);
        expect(installed.parsed).toMatchObject({
          result: { outcome: "failed" },
        });
        expect(envelopeMessage(installed.parsed)).toContain("Repair:");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("manifest entries with surrounding whitespace in name or source are refused by loader, install, and check", async () => {
    const root = testFolder("setup-71-manifest-whitespace-");
    const previousPath = process.env.PATH;
    try {
      const cleanRepo = writeFixtureRepoWithMarketplaces(
        join(root, "clean"),
        JSON.stringify({
          marketplaces: [
            {
              name: "mattpocock",
              source: "https://github.com/mattpocock/skills.git",
            },
          ],
        }),
      );
      expect(loadCodexMarketplaceSpecs(cleanRepo)).toEqual({
        ok: true,
        specs: [
          {
            name: "mattpocock",
            source: "https://github.com/mattpocock/skills.git",
          },
        ],
      });

      const whitespaceCases = [
        {
          label: "leading space in name",
          name: " mattpocock",
          source: "https://github.com/mattpocock/skills.git",
        },
        {
          label: "trailing space in name",
          name: "mattpocock ",
          source: "https://github.com/mattpocock/skills.git",
        },
        {
          label: "leading space in source",
          name: "mattpocock",
          source: " https://github.com/mattpocock/skills.git",
        },
        {
          label: "trailing newline in source",
          name: "mattpocock",
          source: "https://github.com/mattpocock/skills.git\n",
        },
      ];

      for (const [index, testCase] of whitespaceCases.entries()) {
        const caseRoot = join(root, `case-${String(index)}`);
        const fixtureRepo = writeFixtureRepoWithMarketplaces(
          caseRoot,
          JSON.stringify({
            marketplaces: [{ name: testCase.name, source: testCase.source }],
          }),
        );
        const loaded = loadCodexMarketplaceSpecs(fixtureRepo);
        expect(loaded.ok, testCase.label).toBe(false);
        if (loaded.ok) continue;
        expect(loaded.reason.toLowerCase(), testCase.label).toContain(
          "whitespace",
        );

        const { home, stateHome, logFile, env } = makeMarketplaceFixtureEnv(
          caseRoot,
          { listPayload: recordedCodexMarketplacePayload },
        );
        process.env.PATH = env.PATH;

        const beforeHome = captureFingerprint(home);
        const beforeState = captureFingerprint(stateHome);
        const { contract, setup } = setupCli({
          repoRoot: fixtureRepo,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });
        const run = runInProcess(contract, setup);

        for (const subcommand of ["install", "check"] as const) {
          const out = await run([subcommand, "--profile", "desktop", "--json"]);
          expect(out, `${testCase.label} (${subcommand})`).toMatchObject({
            kind: "envelope",
            exitCode: 3,
            envelope: {
              result: {
                causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
                outcome: "refused",
              },
            },
          });
          if (out.kind !== "envelope") {
            throw new Error(`Unexpected result kind: ${out.kind}`);
          }
          expect(out.envelope.message.toLowerCase()).toContain("whitespace");
          expect(out.envelope.message).toContain("Repair:");
        }
        expect(readStubCalls(logFile)).toEqual([]);
        expect(
          compareFingerprints(beforeHome, captureFingerprint(home)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
        ).toBe(true);
      }
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
