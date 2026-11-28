const terminalControls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
export function escapeTerminalControls(text: string): string {
  return text.replace(terminalControls, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}
