export function storedObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

export function storedJsonObject(json: string) {
  const value: unknown = JSON.parse(json);
  return storedObject(value);
}

export function storedStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

// Older accounting applied JavaScript addition to the saved operands.
export function addStoredNumber(
  left: unknown,
  right: unknown,
): number | string {
  const primitive = (value: unknown) =>
    value !== null && typeof value === "object" ? String(value) : value;
  const a = primitive(left);
  const b = primitive(right);
  return typeof a === "string" || typeof b === "string"
    ? String(a) + String(b)
    : Number(a) + Number(b);
}
