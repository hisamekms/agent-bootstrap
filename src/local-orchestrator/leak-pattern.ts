export function hasNonBackreferenceDecimalEscape(
  source: string,
  groupCount: number,
): boolean {
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      const escaped = source[++i];
      if (!inClass && escaped && escaped >= "1" && escaped <= "9") {
        const start = i;
        while (i + 1 < source.length) {
          const next = source[i + 1]!;
          if (next < "0" || next > "9") break;
          i++;
        }
        if (Number(source.slice(start, i + 1)) > groupCount) return true;
      }
    } else if (inClass) {
      if (char === "]") inClass = false;
    } else if (char === "[") {
      inClass = true;
    }
  }
  return false;
}

export function wrapLeakPattern(source: string): string | undefined {
  try {
    new RegExp(source);
    const groupCount = new RegExp(source + "|").exec("")!.length - 1;
    // An extra capture could turn a legacy decimal escape into a backreference.
    if (hasNonBackreferenceDecimalEscape(source, groupCount)) return;
    const wrapped = "(?:" + source + ")|()(?![\\s\\S])";
    if (new RegExp(wrapped).exec("")?.length === groupCount + 2) return wrapped;
  } catch {
    return undefined;
  }
}
