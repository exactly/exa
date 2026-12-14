import vitest from "@vitest/eslint-plugin";
import { defineConfig, globalIgnores } from "eslint/config";
// @ts-expect-error missing types
import universe from "eslint-config-universe/flat/native.js";

import baseConfig from "@exactly/common/eslint/base.mjs";
import reactConfig from "@exactly/common/eslint/react.mjs";

export default defineConfig([
  globalIgnores(["*/", "!src/", "!test/", "expo-env.d.ts"]),
  universe,
  baseConfig,
  reactConfig,
  {
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      "@nx/enforce-module-boundaries": ["error", { allow: ["@exactly/server/api/*"] }],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react-native-safe-area-context",
              importNames: ["useSafeAreaInsets"],
              message: "Use `useInsets` from utils.",
            },
            {
              name: "viem",
              importNames: ["parseEther", "parseGwei", "parseUnits"],
              message: "Use `parseAmount` from utils.",
            },
            {
              name: "viem/utils",
              importNames: ["parseEther", "parseGwei", "parseUnits"],
              message: "Use `parseAmount` from utils.",
            },
            { name: "wagmi", importNames: ["useAccount"], message: "Use `useAccount` from utils." },
            { name: "expo-router/ui", message: "Use `expo-router/build/ui`, tree shaking empties this barrel." },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            ':matches(ExpressionStatement, VariableDeclarator) > CallExpression[callee.property.name="catch"] > ArrowFunctionExpression:matches([body.type="Identifier"][body.name="undefined"], [body.type="Literal"], [body.type="ObjectExpression"][body.properties.length=0])',
          message: "Await work started early where its result is read, or report its errors, instead of silencing it.",
        },
        {
          selector:
            'Property[key.name="gcTime"]:not([value.type="ConditionalExpression"]):not([value.name="Infinity"]):not([value.value=0])',
          message: "`gcTime` must be `Infinity` or `isServer ? Infinity : <ms>`.",
        },
      ],
      "unicorn/no-array-sort": "off", // unsupported in react-native
      "unicorn/prefer-global-this": "off", // unsupported in react-native
      "unicorn/prefer-top-level-await": "off", // unsupported in react-native
    },
  },
  {
    files: ["test/**"],
    plugins: { vitest },
    settings: { vitest: { typecheck: true } },
    languageOptions: { globals: vitest.environments.env.globals },
    rules: { ...vitest.configs.recommended.rules },
  },
]);
