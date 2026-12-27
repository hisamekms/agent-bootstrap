import { terminalTaskStage } from "../generated/domain/Workflow.ts";
import { stages } from "./conductor.ts";

export const terminalStages = stages.filter(terminalTaskStage);
export const terminalStageList = terminalStages
  .map((stage) => `'${stage}'`)
  .join(", ");
