import { textElement } from "./dom.ts";
import { scopeGrowthLabels } from "./protocol.ts";

export function scopeGrantChips(
  categories: readonly (keyof typeof scopeGrowthLabels)[],
) {
  return [
    textElement("span", "範囲付与", "chip"),
    ...categories.map((category) =>
      textElement(
        "span",
        `グレー・${scopeGrowthLabels[category]}`,
        "chip caution",
      ),
    ),
  ];
}
