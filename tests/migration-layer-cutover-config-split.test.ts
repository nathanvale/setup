import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import {
  changing,
  command,
  contractFor,
  runInProcess,
  station,
} from "agent-cli-kernel";
import { stateAddon } from "agent-cli-kernel/addons/state";
import {
  migrationHandoffGuidance,
  migrationNothingChanged,
  migrationStationWords,
} from "../src/migration/split/command-shared.ts";
import { causes } from "../src/shared/causes.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  createLayerCutoverFixture,
  runLayerCutoverCli,
} from "./support/layer-cutover-fixture.ts";

const emptyInput = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;

type HeldResourceLock = {
  readonly release: () => Promise<void>;
};

async function holdMigrationResource(
  stateRoot: string,
  resourceKey: string,
): Promise<HeldResourceLock> {
  const state = stateAddon({
    root: join(stateRoot, "kernel"),
    report: "setup.status",
  });

  let signalHeld: () => void = () => undefined;
  const lockHeld = new Promise<void>((resolve) => {
    signalHeld = resolve;
  });

  let signalRelease: () => void = () => undefined;
  const releaseGate = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });

  const statusCommand = command({
    identity: "setup.status",
    route: ["status"],
    summary: "Report unfinished held-lock test operations.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.status",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        trigger: "Status reported.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect any unfinished operations before continuing.",
          },
        },
        independentObservable: "setup.status:ready",
      }),
    ],
    run: (_input, context) =>
      context.result(
        {
          commandIdentity: "setup.status",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message: "Ready.",
          data: { ready: true },
          effects: migrationNothingChanged,
        },
      ),
  });

  const holdCommand = changing({
    identity: "hold.lock",
    route: ["hold"],
    summary: "Hold a migration resource lock open until released.",
    input: emptyInput,
    capabilities: {},
    effectClass: "external",
    effects: ["migration.step"],
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_MIGRATION_HELD",
    unresolvedCaseCause: "DOMAIN_MIGRATION_UNRESOLVED",
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "hold.lock",
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger: "Lock released cleanly.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "hold.lock:completed",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "hold.lock",
        causeCode: "DOMAIN_MIGRATION_HELD",
        trigger: "Another migration action is running.",
        repairAction: "Wait for that run to finish.",
        guidance: migrationHandoffGuidance(
          "Another migration action is running.",
        ),
        independentObservable: "hold.lock:held",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "hold.lock",
        causeCode: "DOMAIN_MIGRATION_UNRESOLVED",
        trigger: "An earlier migration run never finished.",
        repairAction: "Inspect status before continuing.",
        guidance: migrationHandoffGuidance(
          "An earlier migration run never finished.",
        ),
        independentObservable: "hold.lock:unresolved",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "hold.lock",
        causeCode: "DOMAIN_MIGRATION_UNAVAILABLE",
        trigger: "State folder unavailable.",
        repairAction: "Inspect state folder permissions.",
        guidance: migrationHandoffGuidance("State folder unavailable."),
        independentObservable: "hold.lock:unavailable",
      }),
    ],
    run: async (_input, context) => {
      const outcome = await state.transaction(
        context.state,
        {
          command: "setup.migration",
          scope: {
            resources: [{ resource: "migration", key: resourceKey }],
          },
          facts: { action: "hold", step: resourceKey },
        },
        async (transaction) => {
          await transaction.record(
            "migration.step",
            async () => {
              signalHeld();
              await releaseGate;
            },
            () => Promise.resolve(true),
          );
        },
      );

      if (outcome.kind !== "ran") {
        signalHeld();
        return context.result(
          {
            commandIdentity: "hold.lock",
            causeCode:
              outcome.kind === "held-lock"
                ? "DOMAIN_MIGRATION_HELD"
                : outcome.kind === "unresolved-case"
                  ? "DOMAIN_MIGRATION_UNRESOLVED"
                  : "DOMAIN_MIGRATION_UNAVAILABLE",
          },
          {
            message: `Could not hold ${resourceKey}: ${outcome.kind}.`,
            data: null,
            effects: migrationNothingChanged,
          },
        );
      }

      return context.result(
        {
          commandIdentity: "hold.lock",
          causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Released ${resourceKey}.`,
          data: { resourceKey },
          transaction: outcome.proof,
        },
      );
    },
  });

  const contract = contractFor({
    cli: "hold",
    commands: [statusCommand, holdCommand],
    causes,
    state: state.descriptor,
    installedAddons: ["state"],
  });

  const runPromise = runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  })(["hold", "--json"]);

  await lockHeld;

  return {
    release: async () => {
      signalRelease();
      await runPromise;
    },
  };
}

describe("layer-cutover locks config-split while running", () => {
  test("layer-cutover apply --group shell refuses as held while config-split resource is open, with HOME Fingerprint unchanged, and succeeds after release", async () => {
    const fixture = createLayerCutoverFixture("setup-81-fix2-apply-");
    try {
      const held = await holdMigrationResource(
        fixture.stateRoot,
        "config-split",
      );
      try {
        const beforeHome = captureFingerprint(fixture.home);
        const appliedWhileHeld = runLayerCutoverCli(fixture, [
          "migration",
          "apply",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]);
        const afterHome = captureFingerprint(fixture.home);

        expect(appliedWhileHeld.exitCode).toBe(3);
        expect(appliedWhileHeld.parsed).toMatchObject({
          result: {
            outcome: "refused",
            causeCode: "DOMAIN_MIGRATION_HELD",
          },
        });
        expect(compareFingerprints(beforeHome, afterHome)).toEqual({
          equal: true,
          differences: [],
        });
      } finally {
        await held.release();
      }

      const appliedAfterRelease = runLayerCutoverCli(fixture, [
        "migration",
        "apply",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(appliedAfterRelease.exitCode).toBe(0);
      expect(appliedAfterRelease.parsed).toMatchObject({
        result: {
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
        },
      });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("layer-cutover revert --group shell refuses as held while config-split resource is open, with HOME Fingerprint unchanged, and succeeds after release", async () => {
    const fixture = createLayerCutoverFixture("setup-81-fix2-revert-");
    try {
      const initialApply = runLayerCutoverCli(fixture, [
        "migration",
        "apply",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(initialApply.exitCode).toBe(0);

      const held = await holdMigrationResource(
        fixture.stateRoot,
        "config-split",
      );
      try {
        const beforeHome = captureFingerprint(fixture.home);
        const revertedWhileHeld = runLayerCutoverCli(fixture, [
          "migration",
          "revert",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]);
        const afterHome = captureFingerprint(fixture.home);

        expect(revertedWhileHeld.exitCode).toBe(3);
        expect(revertedWhileHeld.parsed).toMatchObject({
          result: {
            outcome: "refused",
            causeCode: "DOMAIN_MIGRATION_HELD",
          },
        });
        expect(compareFingerprints(beforeHome, afterHome)).toEqual({
          equal: true,
          differences: [],
        });
      } finally {
        await held.release();
      }

      const revertedAfterRelease = runLayerCutoverCli(fixture, [
        "migration",
        "revert",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(revertedAfterRelease.exitCode).toBe(0);
      expect(revertedAfterRelease.parsed).toMatchObject({
        result: {
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
        },
      });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
