/** How many model names a secret self-test report or record keeps. */
export const MAX_RECORDED_MODELS = 8;

/** A model name from a CLI transcript. This also drops the CLI's
 * `<synthetic>` placeholder. */
export const isModelName = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._:@[\]-]{0,99}$/.test(value);
