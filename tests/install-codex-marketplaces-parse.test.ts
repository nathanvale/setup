import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { parseCodexMarketplaceOutput } from "../src/shared/codex-marketplaces.ts";
import {
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
  writeFakeCodexBinary,
} from "./support/codex-marketplace-fixture.ts";
import { readStubCalls, runSetupCli } from "./support/install-fixture.ts";
import { runWithoutMutation } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function envelopeMessage(parsed: unknown): string {
  return String(Reflect.get(Object(parsed), "message"));
}

describe("Codex marketplace list --json entry validation", () => {
  test("positive control: recorded real list --json output including openai-curated is accepted", () => {
    const parsed = parseCodexMarketplaceOutput(
      JSON.stringify(recordedCodexMarketplacePayload),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.size).toBe(12);
    expect(parsed?.get("openai-curated")).toEqual({
      sourceType: null,
      source: null,
    });
    expect(parsed?.get("nathanvale")).toEqual({
      sourceType: "git",
      source: "git@github.com:nathanvale/skills.git",
    });
    expect(parsed?.get("nathanvale-vendored")).toEqual({
      sourceType: "git",
      source: "git@github.com:nathanvale/skills-vendored.git",
    });
    expect(parsed?.get("mattpocock")).toEqual({
      sourceType: "git",
      source: "https://github.com/mattpocock/skills.git",
    });
    expect(parsed?.get("monash-plugins")).toEqual({
      sourceType: "git",
      source: "git@github.com:nathanvale/monash-plugins.git",
    });
  });

  const malformedEntries: readonly {
    readonly label: string;
    readonly entry: Record<string, unknown>;
  }[] = [
    {
      label: "empty name",
      entry: { name: "", root: "/fixture/marketplaces/a" },
    },
    {
      label: "whitespace-only spaces name",
      entry: { name: "   ", root: "/fixture/marketplaces/a" },
    },
    {
      label: "whitespace-only tab and newline name",
      entry: { name: "\t\n", root: "/fixture/marketplaces/a" },
    },
    {
      label: "leading-padded name",
      entry: { name: " mattpocock", root: "/fixture/marketplaces/mattpocock" },
    },
    {
      label: "trailing-padded name",
      entry: { name: "mattpocock ", root: "/fixture/marketplaces/mattpocock" },
    },
    {
      label: "both-sides-padded name",
      entry: {
        name: " mattpocock ",
        root: "/fixture/marketplaces/mattpocock",
      },
    },
    {
      label: "missing root",
      entry: { name: "openai-curated" },
    },
    {
      label: "null root",
      entry: { name: "openai-curated", root: null },
    },
    {
      label: "numeric root",
      entry: { name: "openai-curated", root: 42 },
    },
    {
      label: "boolean root",
      entry: { name: "openai-curated", root: true },
    },
    {
      label: "object root",
      entry: { name: "openai-curated", root: { path: "/fixture/plugins" } },
    },
    {
      label: "array root",
      entry: { name: "openai-curated", root: ["/fixture/plugins"] },
    },
    {
      label: "empty string root",
      entry: { name: "openai-curated", root: "" },
    },
    {
      label: "whitespace-only root",
      entry: { name: "openai-curated", root: "   " },
    },
  ];

  test("parseCodexMarketplaceOutput refuses every incomplete or padded entry form alone and alongside valid recorded entries", () => {
    for (const testCase of malformedEntries) {
      const soloPayload = JSON.stringify({ marketplaces: [testCase.entry] });
      expect(
        parseCodexMarketplaceOutput(soloPayload),
        `${testCase.label} (solo)`,
      ).toBeNull();

      const mixedPayload = JSON.stringify({
        marketplaces: [
          ...recordedCodexMarketplacePayload.marketplaces.filter(
            (item) => item.name !== "openai-curated",
          ),
          testCase.entry,
        ],
      });
      expect(
        parseCodexMarketplaceOutput(mixedPayload),
        `${testCase.label} (mixed)`,
      ).toBeNull();
    }
  });

  const cliRefusalCases: readonly {
    readonly label: string;
    readonly entry: Record<string, unknown>;
  }[] = [
    {
      label: "whitespace-only name",
      entry: { name: "   ", root: "/fixture/marketplaces/blank" },
    },
    {
      label: "padded name",
      entry: {
        name: " nathanvale ",
        root: "/fixture/marketplaces/nathanvale",
        marketplaceSource: {
          sourceType: "git",
          source: "git@github.com:nathanvale/skills.git",
        },
      },
    },
    {
      label: "missing root",
      entry: {
        name: "openai-curated",
      },
    },
    {
      label: "non-string root",
      entry: {
        name: "openai-curated",
        root: 123,
      },
    },
    {
      label: "empty root",
      entry: {
        name: "openai-curated",
        root: "",
      },
    },
  ];

  test("check reports DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE and install fails with Repair and zero add calls", () => {
    const root = testFolder("setup-71-list-entry-refusal-");
    try {
      for (const [index, testCase] of cliRefusalCases.entries()) {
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

        const rawListStdout = JSON.stringify({
          marketplaces: [
            ...recordedCodexMarketplacePayload.marketplaces.filter(
              (item) => item.name !== "openai-curated",
            ),
            testCase.entry,
          ],
        });
        writeFakeCodexBinary(join(caseRoot, "stub-bin"), cleanEnv.logFile, {
          rawListStdout,
        });

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          cleanEnv.home,
          cleanEnv.stateHome,
          cleanEnv.env,
        );
        expect(checked.exitCode, `${testCase.label} (check)`).toBe(3);
        expect(checked.parsed, `${testCase.label} (check)`).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
            data: { ok: false, codexMarketplaces: [] },
          },
        });
        expect(
          envelopeMessage(checked.parsed),
          `${testCase.label} (check)`,
        ).toContain("Repair:");

        const callsBeforeInstall = readStubCalls(cleanEnv.logFile).length;
        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          cleanEnv.env,
        );
        expect(installed.exitCode, `${testCase.label} (install)`).toBe(3);
        expect(installed.parsed, `${testCase.label} (install)`).toMatchObject({
          result: { outcome: "failed" },
        });
        expect(
          envelopeMessage(installed.parsed),
          `${testCase.label} (install)`,
        ).toContain("Repair:");

        const newCalls = readStubCalls(cleanEnv.logFile).slice(
          callsBeforeInstall,
        );
        expect(
          newCalls.some((line) =>
            line.startsWith("codex plugin marketplace add "),
          ),
          `${testCase.label} (no add calls)`,
        ).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
