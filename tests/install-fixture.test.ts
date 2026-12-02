import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeSystemCommandBin } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const hostOnlyCommands = ["gh", "bun"] as const;
const requestableCommands = [
  "env",
  "mkdir",
  "dirname",
  "cat",
  "sh",
  "uname",
] as const;

function nextSeed(seed: number): number {
  return (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
}

function writeHostCommand(folder: string, name: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), "#!/bin/sh\n");
  chmodSync(join(folder, name), 0o755);
}

type HostLayout = {
  readonly hostPath: string;
  readonly requested: readonly string[];
  readonly expectedTargets: Readonly<Record<string, string>>;
};

function seedHostFolders(root: string, seed: number): HostLayout {
  const firstHost = join(root, "host-first");
  const secondHost = join(root, "host-second");
  for (const name of hostOnlyCommands) {
    writeHostCommand(firstHost, name);
    writeHostCommand(secondHost, name);
  }
  const requested: string[] = [];
  const expectedTargets: Record<string, string> = {};
  let next = seed;
  for (const name of requestableCommands) {
    next = nextSeed(next);
    const placement = Math.floor(next / 65_536) % 4;
    if (placement === 0) continue;
    const holder = placement === 2 ? secondHost : firstHost;
    writeHostCommand(holder, name);
    if (placement === 3) writeHostCommand(secondHost, name);
    requested.push(name);
    expectedTargets[name] = join(holder, name);
  }
  return { hostPath: `${firstHost}:${secondHost}`, requested, expectedTargets };
}

test("the system command folder holds exactly the requested commands, never gh or bun from a host folder that has them", () => {
  let requestedTotal = 0;
  for (let round = 0; round < 40; round += 1) {
    const root = testFolder("install-fixture-system-commands-");
    try {
      const host = seedHostFolders(root, round * 7 + 1);
      requestedTotal += host.requested.length;

      const { binDir } = makeSystemCommandBin(
        join(root, "child"),
        host.requested,
        host.hostPath,
      );

      const linked = readdirSync(binDir).toSorted();
      expect(linked).toEqual(host.requested.toSorted());
      expect(linked.filter((name) => name === "gh" || name === "bun")).toEqual(
        [],
      );
      for (const name of linked) {
        expect(realpathSync(join(binDir, name))).toBe(
          realpathSync(host.expectedTargets[name] ?? ""),
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  expect(requestedTotal).toBeGreaterThan(100);
});

test("a requested system command missing from every host folder stops the fixture by name", () => {
  const root = testFolder("install-fixture-system-commands-missing-");
  try {
    const host = join(root, "host");
    writeHostCommand(host, "gh");
    expect(() =>
      makeSystemCommandBin(join(root, "child"), ["mkdir"], host),
    ).toThrow(`system command mkdir is not on PATH ${host}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
