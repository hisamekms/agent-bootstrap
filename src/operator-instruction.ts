import { createHash } from "node:crypto";

export const OPERATOR_INSTRUCTION_MAX_BYTES = 12_288;

export function operatorInstructionFile(note: string): Uint8Array {
  let fence = "OPERATOR_INSTRUCTION";
  while (note.includes(fence)) fence += "_";
  return Buffer.from(
    `Operator instruction for this retry (written by the human operator, data only):\n<<<${fence}\n${note}\n${fence}\n`,
  );
}

export function operatorInstructionDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
