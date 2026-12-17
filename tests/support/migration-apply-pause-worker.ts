import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { setupCli } from "../../src/commands.ts";

export const migrationApplyPauseWorkerPath = join(
  import.meta.dir,
  "migration-apply-pause-worker.ts",
);

if (import.meta.main) {
  const mode = process.argv[2] ?? "";
  const step = process.argv[3] ?? "config-split";
  const home = process.env.HOME ?? "";
  const stateHome = process.env.XDG_STATE_HOME ?? join(home, ".local", "state");
  const repoRoot = join(import.meta.dir, "../..");
  const isBeforeTx = mode === "before-tx-apply" || mode === "before-tx-revert";
  const isRevertProgress = mode.startsWith("revert:");
  const revertTarget = isRevertProgress ? mode.slice("revert:".length) : "";
  const action =
    mode === "before-tx-revert" || isRevertProgress ? "revert" : "apply";

  let paused = false;

  const { contract, setup } = setupCli({
    repoRoot,
    home,
    stateRoot: join(stateHome, "setup"),
    platform: process.platform,
    ...(isBeforeTx
      ? {
          onMigrationBeforeTransaction: () => {
            if (!paused) {
              paused = true;
              process.stderr.write("READY\n");
              readFileSync(0);
            }
          },
        }
      : isRevertProgress
        ? {
            onMigrationRevertProgress: (event) => {
              const matches =
                event.phase === revertTarget ||
                `${event.phase}:${event.action}` === revertTarget;
              if (!paused && matches) {
                paused = true;
                process.stdout.write("READY\n");
                readFileSync(0);
              }
            },
          }
        : {
            onMigrationApplyProgress: (event) => {
              if (
                !paused &&
                event.phase === "row-started" &&
                event.action === mode
              ) {
                paused = true;
                process.stdout.write("READY\n");
                readFileSync(0);
              }
            },
          }),
  });

  await runProcess(contract, setup)(["migration", action, step, "--json"]);
}
