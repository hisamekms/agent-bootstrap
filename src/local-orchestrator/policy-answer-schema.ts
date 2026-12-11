type AnswerSchema =
  | { readonly type: "null" }
  | {
      readonly type: "string";
      readonly minLength: number;
      readonly maxLength: number;
      readonly pattern: string;
      readonly description?: string;
    }
  | { readonly enum: readonly string[] }
  | {
      readonly type: "integer";
      readonly minimum: number;
      readonly maximum: number;
    }
  | {
      readonly type: "array";
      readonly items: AnswerSchema;
      readonly minItems: number;
      readonly maxItems: number;
    }
  | {
      readonly type: "object";
      readonly properties: Readonly<Record<string, AnswerSchema>>;
      readonly required: readonly string[];
      readonly optional?: readonly string[];
      readonly additionalProperties: false;
      readonly maxJsonBytes?: number;
    }
  | { readonly anyOf: readonly AnswerSchema[] };

type AnswerValue<S> = S extends { type: "null" }
  ? null
  : S extends { enum: readonly (infer V)[] }
    ? V
    : S extends { type: "string" }
      ? string
      : S extends { type: "integer" }
        ? number
        : S extends { type: "array"; items: infer I }
          ? readonly AnswerValue<I>[]
          : S extends { type: "object"; properties: infer P }
            ? S extends { optional: readonly (infer O)[] }
              ? { readonly [K in Exclude<keyof P, O>]: AnswerValue<P[K]> } & {
                  readonly [K in Extract<keyof P, O>]?: AnswerValue<P[K]>;
                }
              : { readonly [K in keyof P]: AnswerValue<P[K]> }
            : S extends { anyOf: readonly (infer V)[] }
              ? AnswerValue<V>
              : never;

export function stringField(maxLength: number, pattern = "\\S") {
  return { type: "string", minLength: 1, maxLength, pattern } as const;
}

export function enumField<const T extends readonly string[]>(...values: T) {
  return { enum: values };
}

export function arrayField<const T extends AnswerSchema>(
  items: T,
  maxItems: number,
  minItems = 0,
) {
  return { type: "array", items, minItems, maxItems } as const;
}

export function objectField<
  const T extends Readonly<Record<string, AnswerSchema>>,
  const O extends readonly (keyof T & string)[],
>(properties: T, ...optional: O) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
    optional,
    additionalProperties: false,
  } as const;
}

type ObjectAnswerSchema = Extract<AnswerSchema, { type: "object" }>;

export interface TransportObjectSchema {
  readonly type: "object";
  readonly description?: string;
  readonly properties: Readonly<Record<string, TransportSchema>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export type TransportSchema =
  | TransportObjectSchema
  | { readonly anyOf: readonly TransportSchema[] }
  | { readonly type: "integer" | "null" }
  | {
      readonly type: "string";
      readonly enum?: readonly string[];
      readonly description?: string;
    }
  | {
      readonly type: "array";
      readonly description: string;
      readonly items: TransportSchema;
      readonly maxItems: number;
    };

type FieldVariant = Exclude<AnswerSchema, { anyOf: readonly AnswerSchema[] }>;

function fieldVariants(schema: AnswerSchema): readonly FieldVariant[] {
  return "anyOf" in schema ? schema.anyOf.flatMap(fieldVariants) : [schema];
}

function isNullVariant(schema: FieldVariant): boolean {
  return "type" in schema && schema.type === "null";
}

/**
 * `omit` expresses a nullable field by leaving it out of `required` (Claude
 * CLI). `null` keeps every field required and allows an explicit null, as
 * strict output schemas such as Codex `--output-schema` require.
 */
type NullableForm = "omit" | "null";

function transportObject(
  schema: ObjectAnswerSchema,
  nullable: NullableForm,
): TransportObjectSchema {
  const required: string[] = [];
  const properties = Object.fromEntries(
    Object.entries(schema.properties).map(([name, field]) => {
      const alternatives = fieldVariants(field);
      if (
        nullable === "null" ||
        (schema.required.includes(name) && !alternatives.some(isNullVariant))
      )
        required.push(name);
      const value = transportField(alternatives, nullable);
      return [
        name,
        nullable === "null" &&
        alternatives.some(isNullVariant) &&
        !alternatives.every(isNullVariant)
          ? { anyOf: [value, { type: "null" } as const] }
          : value,
      ];
    }),
  );
  return { type: "object", properties, required, additionalProperties: false };
}

function transportField(
  alternatives: readonly FieldVariant[],
  nullable: NullableForm,
): TransportSchema {
  const variants = alternatives.filter((schema) => !isNullVariant(schema));
  if (variants.length === 0) return { type: "null" };
  if (variants.every((schema) => "enum" in schema)) {
    return {
      type: "string",
      enum: [...new Set(variants.flatMap((schema) => schema.enum))],
    };
  }
  if (
    variants.every((schema) => "type" in schema && schema.type === "object")
  ) {
    const objects = variants.map((schema) => transportObject(schema, nullable));
    return objects.length === 1 ? objects[0]! : { anyOf: objects };
  }
  if (variants.every((schema) => "type" in schema && schema.type === "array")) {
    const minItems = Math.min(...variants.map((schema) => schema.minItems));
    const maxItems = Math.max(...variants.map((schema) => schema.maxItems));
    return {
      type: "array",
      items: transportField(
        variants.flatMap((schema) => fieldVariants(schema.items)),
        nullable,
      ),
      maxItems,
      description:
        (minItems > 0
          ? `At least ${minItems} ${minItems === 1 ? "item" : "items"}. `
          : "") + `Maximum: ${maxItems} ${maxItems === 1 ? "item" : "items"}.`,
    };
  }
  if (
    variants.every((schema) => "type" in schema && schema.type === "string")
  ) {
    const minLength = Math.min(...variants.map((schema) => schema.minLength));
    const maxLength = Math.max(...variants.map((schema) => schema.maxLength));
    const notBlank = variants.every((schema) => schema.pattern === "\\S");
    return {
      type: "string",
      description:
        (variants.length === 1 ? variants[0]?.description : undefined) ??
        `${minLength}-${maxLength} characters${notBlank ? ", not blank" : ""}.`,
    };
  }
  if (variants.every((schema) => "type" in schema && schema.type === "integer"))
    return { type: "integer" };
  throw new TypeError("Incompatible answer schema variants for transport");
}

/** Derive a CLI object schema using the supported transport keywords. */
export function toTransportSchema(
  schema: ObjectAnswerSchema,
  nullable: NullableForm = "omit",
): TransportObjectSchema {
  return transportObject(schema, nullable);
}

type Mismatch = { path: string; rule: string };

function ownField(object: unknown, key: string) {
  if (object === null || typeof object !== "object") return undefined;
  const field = Object.getOwnPropertyDescriptor(object, key);
  return field?.enumerable && "value" in field ? field : undefined;
}

export function explainMismatch(
  schema: AnswerSchema,
  value: unknown,
): Mismatch | undefined {
  return mismatch(schema, value, "");
}

function mismatch(
  schema: AnswerSchema,
  value: unknown,
  path: string,
): Mismatch | undefined {
  const fail = (rule: string): Mismatch => ({ path, rule });
  const property = (key: string) => (path ? `${path}.${key}` : key);
  if ("anyOf" in schema) {
    const variants = schema.anyOf;
    if (value !== null) {
      const nonNull = variants.filter(
        (variant) => !("type" in variant && variant.type === "null"),
      );
      if (nonNull.length === 1 && nonNull.length < variants.length)
        return mismatch(nonNull[0]!, value, path);
    }
    if (
      variants.length &&
      variants.every(
        (
          variant,
        ): variant is ObjectAnswerSchema & {
          properties: {
            kind: Extract<AnswerSchema, { enum: readonly string[] }>;
          };
        } =>
          "type" in variant &&
          variant.type === "object" &&
          Boolean(variant.properties.kind && "enum" in variant.properties.kind),
      )
    ) {
      const kind = ownField(value, "kind");
      if (!kind) return fail("no-matching-variant");
      const selected = variants.filter((variant) =>
        variant.properties.kind.enum.includes(kind.value),
      );
      if (selected.length === 1) return mismatch(selected[0]!, value, path);
      if (!selected.length)
        return { path: property("kind"), rule: "not-allowed-value" };
    }
    if (variants.some((variant) => !mismatch(variant, value, path))) return;
    return fail("no-matching-variant");
  }
  if ("enum" in schema)
    return schema.enum.some((item) => item === value)
      ? undefined
      : fail("not-allowed-value");

  switch (schema.type) {
    case "null":
      return value === null ? undefined : fail("not-allowed-value");
    case "string":
      if (typeof value !== "string") return fail("not-string");
      if (
        value.length > schema.maxLength * 2 ||
        Array.from(value).length > schema.maxLength
      )
        return fail("too-long");
      if (!new RegExp(schema.pattern).test(value)) return fail("blank");
      return;
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value))
        return fail("not-integer");
      if (value < schema.minimum || value > schema.maximum)
        return fail("out-of-range");
      return;
    case "array":
      if (!Array.isArray(value)) return fail("not-array");
      if (value.length < schema.minItems) return fail("too-few-items");
      if (value.length > schema.maxItems) return fail("too-many-items");
      for (let i = 0; i < value.length; i++) {
        const itemPath = `${path}[${i}]`;
        const item = ownField(value, String(i));
        if (!item) return { path: itemPath, rule: "missing-field" };
        const error = mismatch(schema.items, item.value, itemPath);
        if (error) return error;
      }
      if (Reflect.ownKeys(value).length !== value.length + 1)
        return fail("unexpected-field");
      return;
    case "object":
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return fail("not-object");
      if (
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
      )
        return fail("not-object");
      for (const [key, schemaField] of Object.entries(schema.properties)) {
        const fieldPath = property(key);
        const field = ownField(value, key);
        if (
          !field &&
          schema.optional?.includes(key) &&
          !Object.hasOwn(value, key)
        )
          continue;
        if (!field) return { path: fieldPath, rule: "missing-field" };
        const error = mismatch(schemaField, field.value, fieldPath);
        if (error) return error;
      }
      if (
        Reflect.ownKeys(value).some(
          (key) => !Object.hasOwn(schema.properties, key),
        )
      )
        return fail("unexpected-field");
      if (
        schema.maxJsonBytes !== undefined &&
        new TextEncoder().encode(JSON.stringify(value)).byteLength >
          schema.maxJsonBytes
      )
        return fail("too-large");
      return;
  }
}

export function matchesAnswer<const S extends AnswerSchema>(
  schema: S,
  value: unknown,
): value is AnswerValue<S> {
  return !explainMismatch(schema, value);
}

/** Screen decoded data and its keys without invoking getters. */
export function containsCredential(
  value: unknown,
  scan: (text: string) => boolean,
): boolean {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string" && scan(item)) return true;
    if (item === null || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    for (const key of Object.getOwnPropertyNames(item)) {
      if (Array.isArray(item) && key === "length") continue;
      if (scan(key)) return true;
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (field && "value" in field) pending.push(field.value);
    }
  }
  return false;
}

export type { AnswerValue };
