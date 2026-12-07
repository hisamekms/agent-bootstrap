type AnswerSchema =
  | { readonly type: "null" }
  | {
      readonly type: "string";
      readonly minLength: number;
      readonly maxLength: number;
      readonly pattern: string;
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
            ? { readonly [K in keyof P]: AnswerValue<P[K]> }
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
>(properties: T) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  } as const;
}

type ObjectAnswerSchema = Extract<AnswerSchema, { type: "object" }>;

export interface TransportObjectSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, TransportSchema>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export type TransportSchema =
  | TransportObjectSchema
  | { readonly type: "string" | "integer" | "null" }
  | { readonly type: "string"; readonly enum: readonly string[] }
  | {
      readonly type: "array";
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

function transportObject(
  variants: readonly ObjectAnswerSchema[],
): TransportObjectSchema {
  const fields = new Map<string, FieldVariant[]>();
  for (const variant of variants) {
    for (const [name, schema] of Object.entries(variant.properties)) {
      const alternatives = fields.get(name) ?? [];
      alternatives.push(...fieldVariants(schema));
      fields.set(name, alternatives);
    }
  }
  const required: string[] = [];
  const properties = Object.fromEntries(
    Array.from(fields, ([name, alternatives]) => {
      if (
        variants.every((variant) => variant.required.includes(name)) &&
        !alternatives.some(isNullVariant)
      ) {
        required.push(name);
      }
      return [name, transportField(alternatives)];
    }),
  );
  return { type: "object", properties, required, additionalProperties: false };
}

function transportField(
  alternatives: readonly FieldVariant[],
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
    return transportObject(variants);
  }
  if (variants.every((schema) => "type" in schema && schema.type === "array")) {
    return {
      type: "array",
      items: transportField(
        variants.flatMap((schema) => fieldVariants(schema.items)),
      ),
      maxItems: Math.max(...variants.map((schema) => schema.maxItems)),
    };
  }
  const first = variants[0];
  if (
    first &&
    "type" in first &&
    (first.type === "string" || first.type === "integer") &&
    variants.every((schema) => "type" in schema && schema.type === first.type)
  ) {
    return { type: first.type };
  }
  throw new TypeError("Incompatible answer schema variants for transport");
}

/** Derive a CLI object schema using the supported transport keywords. */
export function toTransportSchema(
  schema: ObjectAnswerSchema,
): TransportObjectSchema {
  return transportObject([schema]);
}

function matches(schema: AnswerSchema, value: unknown): boolean {
  if ("anyOf" in schema)
    return schema.anyOf.some((variant) => matches(variant, value));
  if ("enum" in schema) return schema.enum.some((item) => item === value);

  switch (schema.type) {
    case "null":
      return value === null;
    case "string":
      return (
        typeof value === "string" &&
        value.length <= schema.maxLength * 2 &&
        Array.from(value).length <= schema.maxLength &&
        new RegExp(schema.pattern).test(value)
      );
    case "integer":
      return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= schema.minimum &&
        value <= schema.maximum
      );
    case "array":
      if (
        !Array.isArray(value) ||
        value.length < schema.minItems ||
        value.length > schema.maxItems
      )
        return false;
      if (Reflect.ownKeys(value).length !== value.length + 1) return false;
      for (let i = 0; i < value.length; i++) {
        if (!matchesField(schema.items, value, String(i))) return false;
      }
      return true;
    case "object":
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
      if (
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
      )
        return false;
      return (
        Reflect.ownKeys(value).length === schema.required.length &&
        Object.entries(schema.properties).every(([key, field]) =>
          matchesField(field, value, key),
        ) &&
        (schema.maxJsonBytes === undefined ||
          Buffer.byteLength(JSON.stringify(value)) <= schema.maxJsonBytes)
      );
  }
}

function matchesField(
  schema: AnswerSchema,
  object: object,
  key: string,
): boolean {
  const field = Object.getOwnPropertyDescriptor(object, key);
  return (
    field?.enumerable === true &&
    "value" in field &&
    matches(schema, field.value)
  );
}

export function matchesAnswer<const S extends AnswerSchema>(
  schema: S,
  value: unknown,
): value is AnswerValue<S> {
  return matches(schema, value);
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
