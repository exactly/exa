import { check, maxLength, pipe, regex, string, trim } from "valibot";

export const CbuKey = pipe(string(), trim(), regex(/^(?:(?!000)\d{22}|000\d{19}|[\d.a-z-]{6,20})$/i));

export const PixKey = pipe(
  string(),
  trim(),
  maxLength(77),
  check((key) =>
    /^(?:\d{11}|\+55\d{10,11}|[\w.+-]+@[\w-]+\.[\w.-]+|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i.test(
      compact(key),
    ),
  ),
);

export const BrebKey = pipe(
  string(),
  trim(),
  maxLength(92),
  check((key) => /^(?:@[\da-z]{3,30}|\+57\d{10}|\d{5,18}|[\w.+-]+@[\w-]+\.[\w.-]+)$/i.test(compact(key))),
);

export function compact(key: string) {
  return /^[\d\s()./+-]+$/.test(key) && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(key)
    ? key.replaceAll(/[\s()./-]/g, "")
    : key;
}

export function offrampReach(delay: number) {
  return (delay + 10 + 30 + 180) * 1000;
}
