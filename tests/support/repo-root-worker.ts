import { join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { setupCli } from "../../src/commands.ts";

export const repoRootWorkerPath = join(import.meta.dir, "repo-root-worker.ts");

if (import.meta.main) {
  const [repoRoot = "", ...argv] = process.argv.slice(2);
  const home = process.env.HOME ?? "";
  const stateHome = process.env.XDG_STATE_HOME ?? join(home, ".local", "state");
  const { contract, setup } = setupCli({
    repoRoot,
    home,
    stateRoot: join(stateHome, "setup"),
    platform: process.platform,
  });
  await runProcess(contract, setup)(argv);
}
