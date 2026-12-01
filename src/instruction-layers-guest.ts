import {
  CODEX_INSTRUCTION_LAYERS_FILE,
  CODEX_INSTRUCTION_LITERAL_MAX_BYTES,
  CODEX_INSTRUCTION_PREFIX,
  INSTRUCTION_LAYERS_FILE,
  INSTRUCTION_LAYERS_MAX_BYTES,
} from "./instruction-layers.ts";

/** Keep the complete file text, including any trailing newlines. */
function readLayers(file: string, maxBytes: number) {
  return `instruction_layers=/review/${file}
    test ! -L "$instruction_layers"
    if test -e "$instruction_layers"; then
      test -f "$instruction_layers"
      test -r "$instruction_layers"
      instruction_layers_bytes=$(wc -c < "$instruction_layers")
      test "$instruction_layers_bytes" -le ${maxBytes}
      instruction_layers_text=$(cat "$instruction_layers" && printf .)
      instruction_layers_text=\${instruction_layers_text%.}
    fi`;
}

export const readClaudeInstructionLayers = readLayers(
  INSTRUCTION_LAYERS_FILE,
  INSTRUCTION_LAYERS_MAX_BYTES,
);

export const codexInstructionFlags = `set --
    ${readLayers(CODEX_INSTRUCTION_LAYERS_FILE, CODEX_INSTRUCTION_LITERAL_MAX_BYTES)}
    if test -e "$instruction_layers"; then
      case "$instruction_layers_text" in
        \\"*\\") ;;
        *) exit 1 ;;
      esac
      set -- -c "${CODEX_INSTRUCTION_PREFIX}$instruction_layers_text"
    else
      test ! -L /review/${INSTRUCTION_LAYERS_FILE}
      test ! -e /review/${INSTRUCTION_LAYERS_FILE}
    fi`;
