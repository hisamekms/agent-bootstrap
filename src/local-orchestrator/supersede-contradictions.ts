export type SupersedeContradiction = {
  field: "description" | "acceptance";
  index?: number;
  line: string;
  path: string;
};

const prohibit =
  /変えずに|変えない|変えません|触らない|範囲外|\b(?:do not change|don['’]t change|must not modify|out of scope)\b/;
// 「X 以外は変えない」 allows X, so it counts as an only-in phrase.
const otherwise = /以外(?:は|を)(?:変え|触ら)(?:ない|ません)/g;
const onlyIn =
  /の中だけ|だけにある|以外(?:は|を)(?:変え|触ら)(?:ない|ません)|\bonly (?:in|under)\b/;

function pathMention(path: string) {
  const parts = path.split("/");
  const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A one-segment directory such as `test` must be written as `test/`, so an
  // ordinary word does not count as a mention.
  const scopes = parts
    .slice(0, -1)
    .map((_, i) => parts.slice(0, i + 1).join("/"))
    .map((scope) => escape(scope) + (scope.includes("/") ? "" : "/"));
  const names = [...[path, parts.at(-1)!].map(escape), ...scopes];
  // A mention starts outside a path token. A trailing slash is allowed for a
  // directory name, but a slash continuing into another path segment, or an
  // extension such as `.bak`, is not.
  return new RegExp(
    `(?<![a-z0-9_./-])(?:${names.join("|")})(?![a-z0-9_-]|[./][a-z0-9_])`,
  );
}

function listedPaths(line: string) {
  return (line.match(/[a-z0-9_./-]+/g) ?? [])
    .map((token) => token.replace(/\.+$/, "").replace(/^\.\//, ""))
    .filter(
      (token) =>
        /\.[a-z0-9_-]+$/.test(token) ||
        (token.includes("/") && /[a-z0-9_]/.test(token)),
    );
}

// This is advisory text matching, so false positives are expected.
export function findSupersedeContradictions(
  content: { description: string; acceptance: readonly string[] },
  addedPaths: readonly string[],
): SupersedeContradiction[] {
  const paths = [...new Set(addedPaths)].map((path) => {
    const lower = path.toLowerCase();
    return { path, lower, mention: pathMention(lower) };
  });
  const contradictions: SupersedeContradiction[] = [];
  for (const [i, text] of [
    content.description,
    ...content.acceptance,
  ].entries()) {
    const lines = new Set(text.split(/\r?\n/).map((line) => line.trim()));
    for (const line of lines) {
      if (!line) continue;
      const normalized = line.normalize("NFKC").toLowerCase();
      const forbids = prohibit.test(normalized.replaceAll(otherwise, " "));
      const allowed = onlyIn.test(normalized) ? listedPaths(normalized) : [];
      for (const { path, lower, mention } of paths) {
        const inside = allowed.some((token) =>
          token.endsWith("/")
            ? lower.startsWith(token)
            : lower === token ||
              (token.includes("/") && lower.startsWith(token + "/")),
        );
        // A path the line allows is not flagged by the same line's prohibition.
        const flagged = allowed.length
          ? !inside
          : forbids && mention.test(normalized);
        if (!flagged) continue;
        contradictions.push(
          i === 0
            ? { field: "description", line, path }
            : { field: "acceptance", index: i - 1, line, path },
        );
        if (contradictions.length === 32) return contradictions;
      }
    }
  }
  return contradictions;
}
