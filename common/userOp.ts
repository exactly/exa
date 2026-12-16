import { encodePacked, maxUint256, size, stringToHex } from "viem";

import type { Hex } from "viem";

export const P256_N =
  0xff_ff_ff_ff_00_00_00_00_ff_ff_ff_ff_ff_ff_ff_ff_bc_e6_fa_ad_a7_17_9e_84_f3_b9_ca_c2_fc_63_25_51n;

export function webauthnSignature({
  authenticatorData,
  clientDataJSON,
  challengeIndex,
  typeIndex,
  r,
  s,
}: {
  authenticatorData: Hex;
  challengeIndex: bigint;
  clientDataJSON: string;
  r: bigint;
  s: bigint;
  typeIndex: bigint;
}) {
  const json = stringToHex(clientDataJSON);
  return wrapSignature(
    0,
    encodePacked(
      [
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "bytes",
        "uint256",
        "bytes",
      ],
      [
        32n,
        192n,
        BigInt(224 + size(authenticatorData)),
        challengeIndex,
        typeIndex,
        r,
        s,
        BigInt(size(authenticatorData)),
        authenticatorData,
        BigInt(size(json)),
        json,
      ],
    ),
  );
}

export function wrapSignature(ownerIndex: number, signature: Hex) {
  return encodePacked(["uint8", "bytes"], [ownerIndex, signature]);
}

export function placeholderSignature(origin: string, members = "") {
  return webauthnSignature({
    authenticatorData: "0x49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97630500000000",
    clientDataJSON: `{"type":"webauthn.get","challenge":"${CHALLENGE}","origin":"${origin}"${members}}`,
    typeIndex: 1n,
    challengeIndex: 23n,
    r: maxUint256,
    s: P256_N / 2n,
  });
}

const CHALLENGE = "A".repeat(43);
const EXTRA_KEY =
  ',"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"';

export const LONGEST_ORIGIN = `android:apk-key-hash:${"A".repeat(43)}`;
export const SPONSOR_SIGNATURE = placeholderSignature("https://exactly.app");
export const LONGEST_SIGNATURE = placeholderSignature(LONGEST_ORIGIN, `,"crossOrigin":false${EXTRA_KEY}`);
