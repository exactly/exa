const { getExpoTransformer, getReactNativeTransformer } = require("react-native-svg-transformer");
const reactNativeSvgTransformer = require("react-native-svg-transformer/expo");

const { readFileSync } = require("node:fs");
const path = require("node:path");

const rawTransformer = getExpoTransformer() ?? getReactNativeTransformer();
const themeable = /\b(fill|stroke)="#([0-9a-f]{6})"/g;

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
      assetExts: [...(base.resolver?.assetExts?.filter((extension) => extension !== "svg") ?? []), "wasm"],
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
        if (platform !== "web" && moduleName === "node:worker_threads") return { type: "empty" };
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
  return require("@sentry/react-native/dist/js/tools/sentryBabelTransformer").transform(args);
};
