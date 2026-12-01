export const INSTRUCTION_LAYER_MAX_BYTES = 32 * 1024;
/**
 * Claude Code's MCP tool-output limit for the Concierge. A token is at least
 * one byte, so a result of at most this many UTF-8 bytes is never truncated.
 */
export const CONCIERGE_MCP_OUTPUT_TOKENS = 100_000;
