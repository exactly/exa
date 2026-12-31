import { maxLength, pipe, string, transform } from "valibot";

export default pipe(
  string(),
  maxLength(36),
  transform((value) => (/^(?:\d+|ref:[\w-]+)$/.test(value) ? value : undefined)),
);
