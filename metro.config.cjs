const { getExpoTransformer, getReactNativeTransformer } = require("react-native-svg-transformer");
const reactNativeSvgTransformer = require("react-native-svg-transformer/expo");

const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");

const fork = path.join(__dirname, "patches/expo-router/");
const router = path.join(path.dirname(require.resolve("expo-router/package.json")), "build/");
const { version: routerVersion } = require("expo-router/package.json");
if (routerVersion !== "59.0.5")
  throw new Error(`patches/expo-router is a copy of expo-router 59.0.5, not ${routerVersion}`);
const rawTransformer = getExpoTransformer() ?? getReactNativeTransformer();
const themeable = /\b(fill|stroke)="#([0-9a-f]{6})"/g;
const scrollView = "react-native/Libraries/Components/ScrollView/ScrollView.js";
/** @type {[string, string, number][]} */
const scrollViewTimes = [
  [
    "_lastMomentumScrollBeginTime = global.performance.now();",
    "_lastMomentumScrollBeginTime = e.nativeEvent.timestamp;",
    1,
  ],
  [
    "_lastMomentumScrollEndTime = global.performance.now();",
    "_lastMomentumScrollEndTime = e.nativeEvent.timestamp;",
    1,
  ],
  [
    "_isAnimating: () => boolean = () => {\n    const now = global.performance.now();",
    "_isAnimating: (now: number) => boolean = (now: number) => {",
    1,
  ],
  ["this._isAnimating()", "this._isAnimating(e.nativeEvent.timestamp)", 3],
];

module.exports = function config() {
  const { getSentryExpoConfig } = require("@sentry/react-native/metro");
  const base = getSentryExpoConfig(__dirname, { annotateReactComponents: true });
  /** @type {import('metro-config').InputConfigT} */
  const merged = {
    ...base,
    cacheVersion: JSON.stringify({
      babel: readFileSync(path.join(__dirname, "babel.config.cjs"), "utf8"),
      env: Object.entries(process.env)
        .filter(([key]) => key.startsWith("EXPO_PUBLIC_"))
        .toSorted(),
    }),
    resolver: {
      ...base.resolver,
      extraNodeModules: { crypto: require.resolve("react-native-quick-crypto") },
      assetExts: [...(base.resolver?.assetExts?.filter((extension) => extension !== "svg") ?? []), "riv", "wasm"],
      sourceExts: [...(base.resolver?.sourceExts ?? []), "svg"],
      blockList: [
        ...((base.resolver?.blockList &&
          (Array.isArray(base.resolver.blockList) ? base.resolver.blockList : [base.resolver.blockList])) ??
          []),
        new RegExp(path.join(__dirname, String.raw`\.\w+/`)),
        new RegExp(path.join(__dirname, "android/")),
        new RegExp(path.join(__dirname, "contracts/")),
        new RegExp(path.join(__dirname, "build/")),
        new RegExp(path.join(__dirname, "dist/")),
        new RegExp(path.join(__dirname, "ios/")),
        new RegExp(path.join(__dirname, "public/")),
        new RegExp(path.join(__dirname, "server/")),
        /flag-icons\/flags\/(?!1x1(?:\/(?:ar|bo|br|cl|co|gt|mx|pa|pe|py|ve)\.svg)?$).*/,
      ],
      resolveRequest: (context, moduleName, platform) => {
        if (moduleName === "tslib") return context.resolveRequest(context, "tslib/tslib.es6.js", platform);
        if (
          /date-fns\/locale\.(?:js|cjs|mjs)$/.test(context.originModulePath) &&
          moduleName.startsWith("./locale/") &&
          !/^(?:en|es|pt)(?:-|$)/.test(moduleName.slice("./locale/".length).replace(/\.js$/, ""))
        ) {
          return { type: "empty" };
        }
        if (platform === "web" && [fork, router].some((root) => context.originModulePath.startsWith(root))) {
          const resolution = context.resolveRequest(
            { ...context, originModulePath: context.originModulePath.replace(fork, router) },
            moduleName,
            platform,
          );
          if (resolution.type !== "sourceFile" || !resolution.filePath.startsWith(router)) return resolution;
          const filePath = resolution.filePath.replace(router, fork);
          return existsSync(filePath) ? { type: "sourceFile", filePath } : resolution;
        }
        if (platform !== "web" && moduleName === "node:worker_threads") return { type: "empty" };
        if (moduleName === "@reown/appkit/core") return { type: "empty" }; // cspell:ignore reown appkit
        if (moduleName === "@walletconnect/environment") {
          return context.resolveRequest(context, "@walletconnect/environment/dist/esm/index.js", platform);
        }
        if (moduleName === "nitro-core") {
          return context.resolveRequest(
            { ...context, isESMImport: false, unstable_conditionNames: [], unstable_conditionsByPlatform: {} },
            moduleName,
            platform,
          );
        }
        if (platform !== "web" && /^(?:viem|ox)\//.test(moduleName)) {
          return context.resolveRequest(
            { ...context, mainFields: ["react-native", "browser", "module", "main"] },
            moduleName,
            platform,
          );
        }
        try {
          return context.resolveRequest(context, moduleName, platform);
        } catch (error) {
          if (moduleName.endsWith(".js")) return context.resolveRequest(context, moduleName.slice(0, -3), platform);
          throw error;
        }
      },
    },
    transformer: { ...base.transformer, babelTransformerPath: require.resolve("./metro.config.cjs") },
  };
  return merged;
};

/** @param {import("@sentry/react-native/dist/js/tools/vendor/metro/metroBabelTransformer").BabelTransformerArgs} args */
module.exports.transform = function transform(args) {
  if (args.filename.endsWith(".svg")) {
    if (args.src.includes(' data-themed=""')) {
      const themed = args.src.replaceAll(' data-themed=""', "").replaceAll(themeable, '$1="var(--s$2,#$2)"');
      return rawTransformer.transform({ ...args, src: `module.exports = ${JSON.stringify(themed)};` });
    }
    return reactNativeSvgTransformer.transform(args);
  }
  if (args.filename.replaceAll("\\", "/").endsWith(scrollView)) {
    let source = args.src;
    for (const [from, to, count] of scrollViewTimes) {
      if (source.split(from).length - 1 !== count)
        throw new Error(`${scrollView} changed, review its native time patch`);
      source = source.replaceAll(from, to);
    }
    return require("@sentry/react-native/dist/js/tools/sentryBabelTransformer").transform({ ...args, src: source });
  }
  return require("@sentry/react-native/dist/js/tools/sentryBabelTransformer").transform(args);
};
