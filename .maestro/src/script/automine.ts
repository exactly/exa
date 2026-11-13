import anvil from "../anvil";

declare const enabled: string | undefined;
declare const network: string | undefined;

anvil("evm_setAutomine", [enabled === "true"], network); // cspell:ignore automine
if (enabled === "true") anvil("anvil_mine", [1, undefined], network);
