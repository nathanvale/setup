import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { setupCli } from "../../src/commands.ts";

export const seedPublishPauseWorkerPath = join(
  import.meta.dir,
  "seed-publish-pause-worker.ts",
);

if (import.meta.main) {
  const home = process.env.HOME ?? "";
  const stateHome = process.env.XDG_STATE_HOME ?? join(home, ".local", "state");
  const xdgDataHome = process.env.XDG_DATA_HOME;
  const repoRoot = join(import.meta.dir, "../..");

  let paused = false;

  const { contract, setup } = setupCli({
    repoRoot,
    home,
    stateRoot: join(stateHome, "setup"),
    ...(xdgDataHome === undefined ? {} : { xdgDataHome }),
    platform: process.platform,
    onBeforeSeedPublish: (event) => {
      if (!paused) {
        paused = true;
        process.stderr.write(`READY ${event.stagingPath}\n`);
        readFileSync(0);
      }
    },
  });

  await runProcess(
    contract,
    setup,
  )(["install", "--profile", "desktop", "--json"]);
}
