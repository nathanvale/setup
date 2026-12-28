import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CliRun,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import {
  blockEnd,
  blockStart,
  expectedPointers,
  expectedPointerText,
  makeFixtureEnv,
  runWithoutMutation,
} from "./support/pointer-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

describe("setup install writes agy's instruction block in ~/.gemini/GEMINI.md", () => {
  test("install puts setup's block first in an existing GEMINI.md, keeps the rest byte for byte, and a second install changes nothing", () => {
    const root = testFolder("pointers-gemini-block-");
    try {
      const { home, env } = makeFixtureEnv(root);
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const context7Text =
        "<!-- context7 -->\nUse Context7 for library docs.\n<!-- context7 -->\n";
      const geminiPath = join(home, ".gemini", "GEMINI.md");
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(geminiPath, context7Text);
      const gemini = expectedPointers.find((item) => item.harness === "gemini");
      if (gemini === undefined) throw new Error("gemini pointer missing");

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(readFileSync(geminiPath, "utf8")).toBe(
        `${expectedPointerText(gemini)}\n${context7Text}`,
      );

      const again = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(again.parsed).toMatchObject({
        result: { data: { changedCount: 0 } },
      });
      expect(readFileSync(geminiPath, "utf8")).toBe(
        `${expectedPointerText(gemini)}\n${context7Text}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install refuses a GEMINI.md holding two setup blocks with a cause and a Repair line, changing nothing", () => {
    const root = testFolder("pointers-gemini-malformed-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const block = `${blockStart}\nold\n${blockEnd}\n`;
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(join(home, ".gemini", "GEMINI.md"), `${block}${block}`);

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID" },
      });
      expect(refused.stdout).toContain("~/.gemini/GEMINI.md");
      expect(refused.stdout).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("install refuses a GEMINI.md that is not UTF-8 text with a cause and a Repair line, changing nothing", () => {
    const root = testFolder("pointers-gemini-not-utf8-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(
        join(home, ".gemini", "GEMINI.md"),
        Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]),
      );

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID" },
      });
      expect(refused.stdout).toContain("UTF-8");
      expect(refused.stdout).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function pointerFor(ran: CliRun, harness: string): unknown {
    const result: unknown = Reflect.get(Object(ran.parsed), "result");
    const data: unknown = Reflect.get(Object(result), "data");
    const pointers: unknown = Reflect.get(Object(data), "pointers");
    return Array.isArray(pointers)
      ? pointers.find(
          (item) => Reflect.get(Object(item), "harness") === harness,
        )
      : undefined;
  }

  test("setup check ignores ~/code/dotfiles references outside setup's block in GEMINI.md, still flags them inside the block, and keeps whole-file pointers scanning the whole file", () => {
    const root = testFolder("pointers-gemini-check-scope-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const gemini = expectedPointers.find((item) => item.harness === "gemini");
      if (gemini === undefined) throw new Error("gemini pointer missing");

      const geminiPath = join(home, ".gemini", "GEMINI.md");
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(
        geminiPath,
        `${expectedPointerText(gemini)}\nUser notes referencing ~/code/dotfiles/notes.md\n@~/code/dotfiles/imported.md\n`,
      );
      const claudePath = join(home, ".claude", "CLAUDE.md");
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(claudePath, "Read ~/code/dotfiles/old-claude.md\n");

      const outsideBlock = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(pointerFor(outsideBlock, "gemini")).toEqual({
        harness: "gemini",
        destination: "~/.gemini/GEMINI.md",
        source: "pointer/gemini/GEMINI.md",
        status: "in-place",
      });
      expect(pointerFor(outsideBlock, "claude")).toMatchObject({
        harness: "claude",
        status: "different",
        dotfilesTargets: ["~/code/dotfiles/old-claude.md"],
      });

      writeFileSync(
        geminiPath,
        `${blockStart}\nRead ~/code/dotfiles/notes.md\n${blockEnd}\nUser text.\n`,
      );
      const insideBlock = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(pointerFor(insideBlock, "gemini")).toMatchObject({
        harness: "gemini",
        status: "different",
        dotfilesTargets: ["~/code/dotfiles/notes.md"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
