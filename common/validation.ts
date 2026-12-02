import {
  brand,
  check,
  custom,
  object,
  optional,
  pipe,
  regex,
  string,
  title,
  transform,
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
    signer: optional(
      pipe(
        object({ x: pipe(Hash, title("Signer x coordinate")), y: pipe(Hash, title("Signer y coordinate")) }),
        title("Public key of the passkey that signs, when it is another owner of the account"),
      ),
    ),
  }),
  title("WebAuthn passkey metadata"),
);

export type Address = InferOutput<typeof Address>;
export type Base64URL = InferOutput<typeof Base64URL>;
export type Hash = InferOutput<typeof Hash>;
export type Hex = InferOutput<typeof Hex>;
export type Credential = InferOutput<typeof Credential>;
