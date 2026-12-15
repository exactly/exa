import js from "@eslint/js";
import comments from "@eslint-community/eslint-plugin-eslint-comments/configs";
import nx from "@nx/eslint-plugin";
import { defineConfig, globalIgnores } from "eslint/config";
import { flatConfigs as importPlugin } from "eslint-plugin-import";
import { configs as jsdoc } from "eslint-plugin-jsdoc";
import perfectionist from "eslint-plugin-perfectionist";
import { Alphabet } from "eslint-plugin-perfectionist/alphabet";
import prettier from "eslint-plugin-prettier/recommended";
import { configs as regexp } from "eslint-plugin-regexp";
import tsdoc from "eslint-plugin-tsdoc";
import unicorn from "eslint-plugin-unicorn";
import globals from "globals";
import { configs as ts } from "typescript-eslint";

export default defineConfig([
  globalIgnores(["**/build/", "**/cache/", "**/coverage/", "**/dist/", "**/generated/", "**/out/"]),
  js.configs.recommended,
  ts.strictTypeChecked,
  ts.stylisticTypeChecked,
  importPlugin.recommended,
  importPlugin.typescript,
  unicorn.configs.recommended,
  nx.configs["flat/base"],
  nx.configs["flat/javascript"],
  nx.configs["flat/typescript"],
  regexp["flat/recommended"],
  comments.recommended,
  { ...prettier, plugins: {} }, // prettier should be included by universe
  {
    languageOptions: { globals: globals.builtin },
    settings: { "import/resolver": { typescript: true } },
    linterOptions: { reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" },
    rules: {
      "@eslint-community/eslint-comments/no-unused-disable": "error",
      "@nx/dependency-checks": "error",
      "@nx/enforce-module-boundaries": "error",
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/no-redeclare": "off", // checked by typescript
      "@typescript-eslint/no-shadow": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "exa/prefer-string": "error",
      "import/default": "off", // checked by typescript
      "import/namespace": "off", // checked by typescript
      "import/no-named-as-default-member": "off", // checked by typescript
      "import/order": "off", // handled by perfectionist
      "import/prefer-default-export": "error",
      "no-console": "warn",
      "no-restricted-syntax": [
        "error",
        {
          selector:
            ':matches(ExpressionStatement, VariableDeclarator) > CallExpression[callee.property.name="catch"] > ArrowFunctionExpression:matches([body.type="Identifier"][body.name="undefined"], [body.type="Literal"], [body.type="ObjectExpression"][body.properties.length=0])',
          message: "Await work started early where its result is read, or report its errors, instead of silencing it.",
        },
      ],
      "perfectionist/sort-imports": [
        "error",
        {
          type: "custom",
          alphabet: Alphabet.generateRecommendedAlphabet()
            .sortByNaturalSort()
            .placeCharacterBefore({ characterBefore: "/", characterAfter: "-" })
            .getCharacters(),
          newlinesBetween: 1,
          groups: [
            "side-effect",
            "mocks",
            "react",
            "expo",
            "tamagui",
            ["builtin", "external"],
            "internal",
            ["parent", "sibling", "index"],
            "type",
          ],
          customGroups: [
            { groupName: "mocks", elementNamePattern: String.raw`.*(/mocks/|\bmock\b).*` },
            { groupName: "react", elementNamePattern: "^react(-.*)?$|^@react(-.*)?/.*" },
            { groupName: "expo", elementNamePattern: "^expo(-.*)?$|^@expo/.*" },
            { groupName: "tamagui", elementNamePattern: "^tamagui$|^@tamagui/.*" },
          ],
          internalPattern: ["^@exactly/.*"],
        },
      ],
      "perfectionist/sort-named-imports": ["error", { type: "natural", groups: ["import", "type-import"] }],
      "perfectionist/sort-named-exports": ["error", { type: "natural", groups: ["export", "type-export"] }],
      "perfectionist/sort-interfaces": ["error", { type: "natural", partitionByNewLine: true }],
      "perfectionist/sort-object-types": ["error", { type: "natural", partitionByNewLine: true }],
      "perfectionist/sort-union-types": ["error", { type: "natural" }],
      "perfectionist/sort-intersection-types": ["error", { type: "natural" }],
      "perfectionist/sort-enums": ["error", { type: "natural", partitionByNewLine: true }],
      "no-shadow": "off", // @typescript-eslint/no-shadow
      "unicorn/filename-case": "off", // use default export name
      "unicorn/no-array-reduce": "off",
      "unicorn/no-nested-ternary": "off", // no expression alternatives
      "unicorn/no-null": "off", // part of multiple apis
      "unicorn/no-useless-undefined": ["error", { checkArrowFunctionBody: false }], // @typescript-eslint/no-empty-function
      "unicorn/number-literal-case": "off", // incompatible with prettier
      "unicorn/name-replacements": [
        "error",
        {
          allowList: { args: true, db: true, e2e: true, env: true, params: true, Ref: true, ref: true, utils: true },
          replacements: { application: false },
        },
      ],
      "unicorn/switch-case-braces": ["error", "avoid"], // consistently avoid braces
      "unicorn/consistent-boolean-name": "off",
      "unicorn/max-nested-calls": "off",
      "unicorn/no-asterisk-prefix-in-documentation-comments": "off", // jsdoc
      "unicorn/no-computed-property-existence-check": "off",
      "unicorn/no-declarations-before-early-exit": "off", // hooks run before early returns
      "unicorn/no-magic-escape-sequences": "off",
      "unicorn/no-non-function-verb-prefix": "off",
      "unicorn/no-return-array-push": "off",
      "unicorn/no-top-level-assignment-in-function": "off",
      "unicorn/no-unnecessary-array-flat-map": "off",
      "unicorn/no-unreadable-for-of-expression": "off",
      "unicorn/no-unsafe-property-key": "off", // numeric record keys
      "unicorn/prefer-await": "off",
      "unicorn/prefer-iterator-helpers": "off", // unsupported in react-native
      "unicorn/prefer-includes-over-repeated-comparisons": "off", // no type narrowing
      "unicorn/prefer-iterator-to-array": "off", // unsupported in react-native
      "unicorn/prefer-options-parameter": "off",
      "unicorn/prefer-simple-condition-first": "off",
      "unicorn/prefer-promise-with-resolvers": "off", // @typescript-eslint/no-invalid-void-type
      "unicorn/prefer-then-catch": "off",
      "unicorn/prefer-unicode-code-point-escapes": "off", // security/detect-unsafe-regex
      "unicorn/require-array-sort-compare": "off",
      "unicorn/single-line-block-comment-style": "off", // jsdoc
    },
    plugins: {
      perfectionist,
      exa: {
        rules: {
          "prefer-string": {
            meta: { type: "suggestion", docs: { description: "`String(x)` over `x.toString()`" }, fixable: "code" },
            create: (context) => ({
              CallExpression(node) {
                if (node.callee.type !== "MemberExpression" || node.callee.property.name !== "toString") return; // eslint-disable-line @typescript-eslint/no-unsafe-member-access
                if (node.callee.optional || node.callee.computed || node.arguments.length > 0) return; // eslint-disable-line @typescript-eslint/no-unsafe-member-access, unicorn/prefer-combined-guards
                context.report({
                  node,
                  message: "Use `String(value)` instead of `value.toString()`.",
                  fix: (fixer) =>
                    // @ts-expect-error -- bad types
                    fixer.replaceText(node, `String(${context.sourceCode.getText(node.callee.object)})`), // eslint-disable-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
                });
              },
            }),
          },
        },
      },
    },
  },
  { files: ["**/test/**"], rules: { "no-restricted-syntax": "off" } }, // tests attach handlers early to assert rejections later
  {
    files: ["**/*.js", "**/*.cjs"],
    languageOptions: { globals: { ...globals.commonjs, process: globals.node.process } },
    rules: { "@typescript-eslint/no-require-imports": "off", "unicorn/prefer-module": "off" },
  },
  {
    files: ["**/*.js", "**/*.cjs", "**/*.mjs", "**/*.jsx"],
    ...jsdoc["flat/recommended"],
    rules: {
      ...jsdoc["flat/recommended"].rules,
      "jsdoc/require-param-description": "off",
      "jsdoc/require-returns": "off",
    },
  },
  { files: ["**/*.ts", "**/*.cts", "**/*.mts", "**/*.tsx"], plugins: { tsdoc }, rules: { "tsdoc/syntax": "error" } },
]);
