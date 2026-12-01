import type { TFunction } from "i18next";

export default function networkNames(t: TFunction, names: readonly string[]) {
  return names
    .map((name, index) =>
      index === 0 ? name : `${t("or", { context: /^h?o/i.test(name) ? "o" : undefined })} ${name}`,
    )
    .join(" ");
}
