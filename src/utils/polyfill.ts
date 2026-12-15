import "fast-text-encoding";

import type * as crypto from "@peculiar/webcrypto";
import type * as buffer from "buffer"; // eslint-disable-line unicorn/prefer-node-protocol -- polyfill module

/* eslint-disable @typescript-eslint/no-unnecessary-condition */

global.Buffer ??= (require("buffer") as typeof buffer).Buffer; // eslint-disable-line unicorn/prefer-module, unicorn/prefer-node-protocol, unicorn/no-global-object-property-assignment
if (process.env.EXPO_OS !== "web") global.crypto ??= new (require("@peculiar/webcrypto") as typeof crypto).Crypto(); // eslint-disable-line unicorn/prefer-module, unicorn/no-global-object-property-assignment

if (global.window) {
  // @ts-expect-error -- enough for mipd
  global.CustomEvent ??= class {}; // eslint-disable-line @typescript-eslint/no-extraneous-class, unicorn/no-global-object-property-assignment
  if (typeof global.window.addEventListener !== "function") global.window.addEventListener = () => undefined;
  if (typeof global.window.removeEventListener !== "function") global.window.removeEventListener = () => undefined;
  if (typeof global.window.dispatchEvent !== "function") global.window.dispatchEvent = () => false;
}

/* eslint-enable @typescript-eslint/no-unnecessary-condition */
