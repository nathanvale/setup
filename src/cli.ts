import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { setupCli } from "./commands.ts";

const home =
  process.env.HOME && isAbsolute(process.env.HOME)
    ? process.env.HOME
    : homedir();
const xdgStateHome = process.env.XDG_STATE_HOME;
const stateBase =
  xdgStateHome && isAbsolute(xdgStateHome)
    ? xdgStateHome
    : join(home, ".local", "state");

const { contract, setup } = setupCli({
  repoRoot: join(import.meta.dir, ".."),
  home,
  stateRoot: join(stateBase, "setup"),
  platform: process.platform,
});

await runProcess(contract, setup)(process.argv.slice(2));
