import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const scriptFolder = join(repoRoot, "apps", "raycast-script-commands");
const readmePath = join(scriptFolder, "README.md");
const ownerExecuteBit = 0o100;
const slotScriptName = /^hyperflow-([0-9a-z]+)\.sh$/;

const expectedSlots = [
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "F",
  "H3",
  "H4",
  "H5",
  "S",
];

const otherScripts = [
  "clean-paste.sh",
  "mail-to-obsidian.sh",
  "monitor-input-mac-mini.sh",
  "monitor-input-macbook.sh",
];

function slotOfScript(name: string): string | undefined {
  return slotScriptName.exec(name)?.[1]?.toUpperCase();
}

function expectedSlotScript(slot: string): string {
  return [
    "#!/bin/bash",
    "",
    "# @raycast.schemaVersion 1",
    `# @raycast.title HyperFlow Slot ${slot}`,
    "# @raycast.mode silent",
    "# @raycast.packageName HyperFlow",
    "",
    `exec "$HOME/code/hyperflow/bin/hyperflow" slot focus ${slot}`,
    "",
  ].join("\n");
}

function scriptsInFolder(): string[] {
  return readdirSync(scriptFolder)
    .filter((name) => name.endsWith(".sh"))
    .toSorted();
}

function slotScriptsInFolder(): string[] {
  return scriptsInFolder().filter((name) => slotScriptName.test(name));
}

function readmeShortcutRowScripts(readme: string): string[] {
  return readme.split("\n").flatMap((line) => {
    const name = /^\| [^|]+ \| `([^`]+\.sh)` \|/.exec(line)?.[1];
    return name === undefined ? [] : [name];
  });
}

describe("Raycast script commands", () => {
  test("every hyperflow-<slot>.sh in the folder is executable and is the slot script generated from its name", () => {
    const names = slotScriptsInFolder();
    expect(names.map(slotOfScript).toSorted()).toEqual(
      expectedSlots.toSorted(),
    );
    for (const name of names) {
      const path = join(scriptFolder, name);
      const slot = slotOfScript(name) ?? "";
      expect({
        name,
        executable: (statSync(path).mode & ownerExecuteBit) !== 0,
        text: readFileSync(path, "utf8"),
      }).toEqual({
        name,
        executable: true,
        text: expectedSlotScript(slot),
      });
    }
  });

  test("the folder holds the 12 HyperFlow slot scripts and the 4 other scripts, all executable", () => {
    const scripts = scriptsInFolder();
    expect(scripts).toEqual(
      [
        ...expectedSlots.map((slot) => `hyperflow-${slot.toLowerCase()}.sh`),
        ...otherScripts,
      ].toSorted(),
    );
    const notExecutable = scripts.filter(
      (name) =>
        (statSync(join(scriptFolder, name)).mode & ownerExecuteBit) === 0,
    );
    expect(notExecutable).toEqual([]);
  });

  test("no file in the folder names the old dotfiles checkout", () => {
    const naming = readdirSync(scriptFolder).filter((name) =>
      readFileSync(join(scriptFolder, name), "utf8").includes("code/dotfiles"),
    );
    expect(naming).toEqual([]);
  });

  test("the README names setup's script folder as Raycast's script directory", () => {
    expect(readFileSync(readmePath, "utf8")).toContain(
      "`~/code/setup/apps/raycast-script-commands`",
    );
  });

  test("the README shortcut table has one row per script, 16 in all", () => {
    const rows = readmeShortcutRowScripts(readFileSync(readmePath, "utf8"));
    expect(rows.toSorted()).toEqual(scriptsInFolder());
    expect(rows).toHaveLength(16);
  });
});
