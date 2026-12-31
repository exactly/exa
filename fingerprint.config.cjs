const { env } = require("node:process");

/** @type {import('@expo/fingerprint').Config} */
module.exports = {
  sourceSkips: ["ExpoConfigVersions", "GitIgnore", "PackageJsonScriptsAll"],
  ignorePaths: ["package.json", "patches/*", "patches/expo-router/**", "src/generated/versionCode.js"],
  extraSources: [
    { type: "dir", filePath: "app-intents", reasons: ["expoAppIntents"] },
    { type: "dir", filePath: "app-lock", reasons: ["expoInlineModules"] },
    { type: "dir", filePath: "targets", reasons: ["appleTargets"] },
    { type: "dir", filePath: "wallet", reasons: ["expoInlineModules"] },
    { type: "contents", id: "APP_DOMAIN", contents: env.APP_DOMAIN ?? "" },
    { type: "contents", id: "EXPO_PUBLIC_ENV", contents: env.EXPO_PUBLIC_ENV ?? "" },
    { type: "contents", id: "NODE_ENV", contents: env.NODE_ENV ?? "" }, // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- can be undefined
  ],
};
