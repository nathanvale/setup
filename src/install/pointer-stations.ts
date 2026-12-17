import { station } from "agent-cli-kernel";
import { causes, stationWords } from "../shared/causes.ts";
import { instructionBlockRepair } from "../shared/instruction-block.ts";

const repairText = `In the named file, ${instructionBlockRepair}, then run setup install again.`;

export const instructionBlockStation = station(causes, {
  ...stationWords,
  commandIdentity: "setup.install",
  causeCode: "DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID",
  trigger:
    "A harness instruction file holds a malformed setup instruction block.",
  repairAction: repairText,
  guidance: { next: { kind: "instruction", text: repairText } },
  independentObservable: "setup.install:instruction-block-invalid",
});
