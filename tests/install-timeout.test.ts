import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ProgramRequest,
  ProgramsCapability,
  RecordedEffect,
  RunAddon,
} from "agent-cli-kernel";
import { runInProcess } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { setupCli } from "../src/commands.ts";
import {
  buildIsolatedCliEnv,
  makeInstallStubBin,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function withProcessEnv<T>(
  overrides: Readonly<Record<string, string>>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const repoRoot = join(import.meta.dir, "..");
const twoHoursMilliseconds = 7_200_000;
const defaultTimeoutMilliseconds = 300_000;

type RecordedProgramCall = {
  readonly kind: "inspect" | "domain";
  readonly request: ProgramRequest;
};

function recordingProgramsAddon(
  calls: RecordedProgramCall[],
): RunAddon<ProgramsCapability> {
  const base = programsAddon();
  return {
    attach(run) {
      const attached = base.attach(run);
      const capability: ProgramsCapability = {
        inspect(request) {
          calls.push({ kind: "inspect", request });
          return attached.capability.inspect(request);
        },
        supplied(request) {
          return attached.capability.supplied(request);
        },
        domain<Effect extends string>(effect: RecordedEffect<Effect>) {
          const domain = attached.capability.domain(effect);
          return {
            effect: domain.effect,
            start(request) {
              calls.push({ kind: "domain", request });
              return domain.start(request);
            },
          };
        },
      };
      return {
        capability,
        settle: (limit) => attached.settle(limit),
        killNow: () => attached.killNow(),
      };
    },
  };
}

function writeSleepingBrewStub(binDir: string): void {
  writeFileSync(join(binDir, "brew"), "#!/bin/sh\nsleep 2\nexit 0\n");
  chmodSync(join(binDir, "brew"), 0o755);
}

describe("setup install program timeout limits", () => {
  test("install gives brew bundle and mise install a two-hour limit while check keeps the default limit", async () => {
    const root = testFolder("install-timeout-limits-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const env = buildIsolatedCliEnv({
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      });

      await withProcessEnv(env, async () => {
        const calls: RecordedProgramCall[] = [];
        const { contract, setup } = setupCli({
          repoRoot,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });
        const run = runInProcess(contract, {
          ...setup,
          addons: { programs: recordingProgramsAddon(calls) },
        });

        const installed = await run([
          "install",
          "--profile",
          "desktop",
          "--json",
        ]);
        expect(installed).toMatchObject({ kind: "envelope", exitCode: 0 });

        const checked = await run(["check", "--profile", "desktop", "--json"]);
        expect(checked).toMatchObject({ kind: "envelope", exitCode: 0 });

        const brewInstall = calls.find(
          (call) =>
            call.kind === "domain" &&
            call.request.args.includes("bundle") &&
            !call.request.args.includes("check"),
        );
        const miseInstall = calls.find(
          (call) =>
            call.kind === "domain" && call.request.args.includes("install"),
        );
        const brewCheck = calls.find(
          (call) =>
            call.kind === "inspect" &&
            call.request.args.includes("bundle") &&
            call.request.args.includes("check"),
        );
        const miseCheck = calls.find(
          (call) => call.kind === "inspect" && call.request.args.includes("ls"),
        );

        expect(brewInstall?.request.timeoutMilliseconds).toBe(
          twoHoursMilliseconds,
        );
        expect(miseInstall?.request.timeoutMilliseconds).toBe(
          twoHoursMilliseconds,
        );
        expect(brewCheck?.request.timeoutMilliseconds).toBe(
          defaultTimeoutMilliseconds,
        );
        expect(miseCheck?.request.timeoutMilliseconds).toBe(
          defaultTimeoutMilliseconds,
        );
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fake brew sleeping past a small injected limit is reported as timed out naming brew bundle", async () => {
    const root = testFolder("install-brew-timeout-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      writeSleepingBrewStub(binDir);
      const env = buildIsolatedCliEnv({
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      });

      await withProcessEnv(env, async () => {
        const cliOptions = {
          repoRoot,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
          installToolsTimeoutMilliseconds: 150,
        };
        const { contract, setup } = setupCli(cliOptions);
        const timedOut = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);

        expect(timedOut).toMatchObject({
          kind: "envelope",
          exitCode: 3,
          envelope: {
            result: {
              commandIdentity: "setup.install",
              outcome: "failed",
              causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
              transactionState: "unknown",
            },
          },
        });
        if (timedOut.kind !== "envelope") {
          throw new Error("Expected envelope result.");
        }
        expect(timedOut.envelope.message).toContain("timed out");
        expect(timedOut.envelope.message).toContain("brew bundle");
        expect(timedOut.envelope.message).not.toContain("was not confirmed");
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
