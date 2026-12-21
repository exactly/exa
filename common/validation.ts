import {
  brand,
  check,
  custom,
  maxLength,
  object,
  optional,
  pipe,
  regex,
  string,
  title,
  transform,
  trim,
  type InferOutput,
} from "valibot";
import {
  checksumAddress,
  isAddress,
  isHash,
  isHex,
  type Address as ViemAddress,
  type Hash as ViemHash,
  type Hex as ViemHex,
} from "viem";

export const Address = pipe(
  string("bad address"),
  check((input) => isAddress(input, { strict: false }), "bad address"),
  transform((input) => checksumAddress(input as ViemAddress)),
  brand("Address"),
);

export const Base64URL = pipe(string("bad base64url"), regex(/^[\w-]+$/, "bad base64url"));

export const Hash = custom<ViemHash>(isHash as (hash: unknown) => hash is ViemHash, "bad hash");

export const Hex = custom<ViemHex>(isHex, "bad hex");

export const Credential = pipe(
  object({
    credentialId: pipe(Base64URL, title("Base64URL encoded credential identifier")),
    factory: pipe(Address, title("Account factory address")),
    x: pipe(Hash, title("Credential public key x coordinate")),
    y: pipe(Hash, title("Credential public key y coordinate")),
    rpId: optional(pipe(string(), title("Relying party identifier the passkey is bound to"))),
    salt: optional(pipe(Address, title("Credential salt"))),
  }),
  title("WebAuthn passkey metadata"),
);

export const CBUKey = pipe(string(), trim(), regex(/^(?:(?!000)\d{22}|000\d{19}|[\d.a-z-]{6,20})$/i));

export const PixKey = pipe(
  string(),
  trim(),
  maxLength(77),
  transform(stripSeparators),
  regex(/^(?:\d{11}|\+55\d{10,11}|[\w.+-]+@[\w-]+\.[\w.-]+|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i),
);

export const BreBKey = pipe(
  string(),
  trim(),
  maxLength(92),
  transform(stripSeparators),
  regex(/^(?:@[\da-z]{3,30}|\+57\d{10}|\d{5,18}|[\w.+-]+@[\w-]+\.[\w.-]+)$/i),
);

export type Address = InferOutput<typeof Address>;
export type Base64URL = InferOutput<typeof Base64URL>;
export type Hash = InferOutput<typeof Hash>;
export type Hex = InferOutput<typeof Hex>;
export type Credential = InferOutput<typeof Credential>;

export function stripSeparators(key: string) {
  return /^[\d\s()./+-]+$/.test(key) && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(key)
    ? key.replaceAll(/[\s()./-]/g, "")
    : key;
}
