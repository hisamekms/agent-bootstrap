/** A fresh global pattern per call, so callers never share `lastIndex`. */
export function terminalControlPattern(): RegExp {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
}
export function bidiControlPattern(): RegExp {
  return /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
}
export function escapeTerminalControls(text: string): string {
  return text.replace(terminalControlPattern(), (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

export function gitDiffCommand(
  base: string,
  head: string,
  paths: readonly string[],
) {
  const quote = (arg: string) =>
    /^[a-zA-Z0-9_./-]+$/.test(arg)
      ? arg
      : "'" + arg.replaceAll("'", "'\\''") + "'";
  const displayable = paths.every(
    (path) => !terminalControlPattern().test(path),
  );
  const pathspecs = displayable
    ? paths.map((path) =>
        /^:|[*?[\\]/.test(path) ? `:(literal)${path}` : path,
      )
    : [];
  return [
    "git diff",
    quote(base),
    quote(head),
    "--",
    ...pathspecs.map(quote),
  ].join(" ");
}
