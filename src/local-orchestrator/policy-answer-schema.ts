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

export function stringField(maxLength: number) {
  return { type: "string", minLength: 1, maxLength, pattern: "\\S" } as const;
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
        /\S/.test(value)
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
        )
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

export type { AnswerValue };
