import {
  INSTRUCTION_LAYERS_FILE,
  INSTRUCTION_LAYERS_MAX_BYTES,
} from "./instruction-layers.ts";

/** Prepend the host's optional read-only input to an initialized shell prompt. */
export const prependInstructionLayers = `instruction_layers=/review/${INSTRUCTION_LAYERS_FILE}
    test ! -L "$instruction_layers"
    if test -e "$instruction_layers"; then
      test -f "$instruction_layers"
      test -r "$instruction_layers"
      instruction_layers_bytes=$(wc -c < "$instruction_layers")
      test "$instruction_layers_bytes" -le ${INSTRUCTION_LAYERS_MAX_BYTES}
      instruction_layers_text=$(cat "$instruction_layers")
      prompt="$instruction_layers_text

$prompt"
    fi`;
