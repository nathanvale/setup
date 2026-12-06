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
const xdgDataHome = process.env.XDG_DATA_HOME;
const codexHome = process.env.CODEX_HOME;

const { contract, setup } = setupCli({
  repoRoot: join(import.meta.dir, ".."),
  home,
  stateRoot: join(stateBase, "setup"),
  ...(xdgDataHome === undefined ? {} : { xdgDataHome }),
  ...(codexHome === undefined ? {} : { codexHome }),
  platform: process.platform,
});

await runProcess(contract, setup)(process.argv.slice(2));
