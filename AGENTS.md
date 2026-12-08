<!-- markdownlint-disable MD025 -->

# context: project rules & conventions

## ultimate goal

absurdly amazing ux is the ultimate goal. every rule in these files exists to serve it, at every layer of the stack and in every decision, from the shape of a feature down to the name of a variable. ux is everything a user feels: funds that stay safe, screens that answer at once, words that say exactly what happened, flows that recover on their own without ever resending what may have gone through, releases that keep every flow working.

- **friction is a defect**: an extra tap, step, field, prompt, signature, wait or reload, a dead end, a vague error, a confusing word. each one is a bug, however small, whatever it saves in code, time or effort. no layer adds one.
- **reviews reject friction**: any friction a change adds is a blocking finding, first after anything that puts funds or accounts at risk, stated without softening. the change does not merge while it stands. "it is only one more tap", "the code is simpler this way", "users will get used to it" and "the rest of the app does it too" are no defense: a pattern that adds friction is not one to copy. the fix removes the friction.
- **required friction**: friction survives only when it keeps any funds or accounts safe or the law demands it, at the smallest cost that still does it. an exact allowance, an onchain check or a timelock is never traded for a signature or a tap. a third party saying something is required is a claim to challenge, always on the user side.
- **ties go to the user**: when two options are otherwise equal, take the one users will feel as better, before the one that looks better in code.

## core philosophy

this codebase will outlive you. every shortcut becomes someone else's burden. every hack compounds into technical debt that slows the whole team down. you are not just writing code. you are shaping the future of this project. the patterns you establish will be copied. the corners you cut will be cut again. fight entropy. leave the codebase better than you found it.

- **simplicity and clarity**: write code that is easy to read, understand, and maintain. avoid cleverness for its own sake. prefer explicit over implicit.
- **consistency**: consistency is more important than personal preference. adhere to the established patterns in the codebase.
- **strictness**: high. follow linter/formatter (eslint, prettier, solhint) strictly. no `any` type.
- **type safety first**: leverage typescript, valibot, and solidity types to catch errors at compile time, not run time.
- **automation and tooling**: rely on tools (eslint, prettier, forge fmt, markdownlint) to enforce style. do not argue with the linter.
- **environment**: zero config local dev. no `.env` files. mock all external services. keys that will be exposed anyway (in builds) are hardcoded as defaults in the code. production secrets are environment variables at runtime only - never in files.
- **prose style**: **all internal documentation and commit messages must be lowercase**.
- **diff-friendliness**: diffs matter. avoid adding items at the end of json/array lists (add in the middle or sorted position). trailing commas everywhere. structure code so changes are minimal and reviewable.
- **obsessive attention to detail**: every line of code, every comment, and every commit message reflects the quality of the project.
- **fix the cause**: find out why something breaks before changing anything, then fix it at the layer that owns the problem with the smallest idiomatic change. never work around a bug downstream of it.
- **minimal upstream diffs**: a dependency patch (`patches/`) holds the smallest change that fixes the bug, fit to land upstream as a pr.
- **no new vendors**: build on the third-party services the project already integrates. adding another one takes an explicit request.
- **no locks for races**: never add a lock or mutex to fix a race. remove the race instead. a lock belongs only where the design needs one, like the panda authorization mutex that takes one account's authorizations in turn.

## aesthetics

code is read far more often than it is written. visual harmony is not vanity — it directly affects readability, cognitive load, and the willingness of developers to maintain a codebase with care. ugly code invites more ugly code. beautiful code raises the bar.

aesthetics cannot be fully codified into rules. it is a sensibility — a reflex that recoils at visual noise and reaches for elegance. cultivate it. when two approaches are functionally equivalent, pick the one that looks better on screen.

- **prefer single words**: the most elegant identifier is a single word. it needs no separator, obeys every casing convention at once, and is always the shortest option. before reaching for a compound name, ask whether a more precise single word exists.
- **`snake_case` is prohibited by default**: this project uses `camelCase` for variables, functions, and modules, `PascalCase` for types, components, and events, and `kebab-case` for files, directories, and anything else. `snake_case` is visually noisy and breaks the rhythm of the codebase. never use it for any identifier, event name, key, or label where you have the freedom to choose. the only acceptable exceptions are external boundaries you cannot control:
  - adopting a third-party api contract that uses `snake_case` fields
  - writing in a language where `snake_case` is the dominant idiom (rust, python, sql)

## naming philosophy ("long names are long")

this project follows bob nystrom's "long names are long" philosophy. names must be clear and precise. any additional characters are dead weight.

- **omit redundant type names**: do not include the type in a variable's name. let the static type system do its job.
  - ✅ `const user: User`
  - ❌ `const userObject: User`
  - ✅ `const holidays: Date[]`
  - ❌ `const holidayDateList: Date[]`
- **omit contextual names**: do not repeat the name of a class or module within its members. the context is already known.
  - ✅ `class User { getProfile() }`
  - ❌ `class User { getUserProfile() }`
  - shorter scope = shorter name.
- **omit meaningless words**: avoid fluff words that carry no meaningful information. usual suspects include `data`, `state`, `manager`, `engine`, `object`, `entity`, and `instance`.
  - ✅ `function getProfile(user: User)`
  - ❌ `function getUserProfileData(userData: User)`
- **use plurals for collections**: for collections, use a plural noun describing the contents, not a singular noun describing the collection itself.
  - ✅ `const users: User[]`
  - ❌ `const userList: User[]`
- **framework abbreviations are ok**: when a framework establishes a short convention, use it. examples: `c` for hono context, `t` for i18n translation, `db` for database, `ref` for react refs. these earn their place through ubiquity.

## capitalization

a core principle is specific capitalization for different contexts. this must be followed with obsessive precision.

- **internal documentation prose (`AGENTS.md` files, `README.md`)**: all narrative text (headings, paragraphs, list items, proper nouns, brand names) must be **lowercase**. there are no exceptions.
  - ✅ `...built with astro and the starlight theme.`
  - ❌ `...built with Astro and the Starlight theme.`
- **referring to code in prose**: when discussing a code concept (like a variable or function name) in a sentence, use regular lowercase words. the correctly-cased identifier itself must only appear inside backticks.
  - ✅ `for boolean props, the name should indicate a positive condition (e.g., \`isActive\`).`
  - ❌ `for boolean props, the name should be isActive.`
- **code examples**: any identifier inside backticks (`` ` ``) or a code fence (` ``` `) is considered code, not prose. it must strictly follow the casing rules for that language.
- **code comments**: all code comments must be lowercase.
- **changeset summaries**: use a lowercase sentence in the imperative present tense (e.g., `implement x feature for y`).
- **git commit messages**: must be lowercase.

## file naming

- **directories**: always `kebab-case`.
- **files**: named identically to their `default` export.
- **multiple exports**: use `camelCase`, with a strong preference for a single word.
  - ✅ `src/components/user-profile/` (directory)
  - ✅ `UserProfile.tsx` (for `export default function UserProfile`)
  - ✅ `useUserProfile.ts` (for `export default function useUserProfile`)
  - ✅ `colors.ts` (for `export const red = ...; export const blue = ...;`)
  - ❌ `src/components/UserProfile/` (directory)
  - ❌ `Colors.ts` (for a file with multiple exports)

## code formatting

- **maximum compactness**: the project enforces a maximally compact code style. do not introduce line breaks inside objects, arrays, or function arguments voluntarily. let prettier break lines automatically only when a line exceeds `printWidth`.
- **file ordering**: the top of a file is prime real estate. the default export — the thing the file exists for — goes first. standalone function declarations only exist because they were extracted for reuse or genuine complexity — they are supporting details and belong at the bottom alongside internal constants and types. when multiple declarations exist at the same level, order them by relevance, most important first.

## comments

this codebase does not use comments. the only exception is static analysis annotations (`@ts-expect-error`, `eslint-disable`, `slither-disable`, `solhint-disable`, `cspell:ignore`), the short reason beside any check turned off, and `TODO`/`HACK`/`FIXME` markers. everything else—jsdoc, explanatory prose, region markers, inline labels—is noise that masks unclear code. if code needs explanation, rewrite it until it doesn't.

- **static analysis annotations only**: suppress lint/type errors with the tool's disable comment (`eslint-disable-line`, `@ts-expect-error`, `solhint-disable`, etc.) and `cspell:ignore`. always use same-line form; use next-line or block only when the tool has no same-line variant. use `@ts-expect-error` (never `@ts-ignore`). explanations must be brutally concise, lowercase, and use `--` only when required by the tool.
  - ✅ `console.log("debug"); // eslint-disable-line no-console -- debug output for ci`
  - ✅ `// @ts-expect-error third-party lib expects wrong type`
  - ❌ `// @ts-expect-error: incorrect type`
  - ❌ `// @ts-expect-error - incorrect type`
- **`cspell:ignore`**: place the annotation on the same line as the unknown word. only add words to `cspell.json` when the term is a real project-relevant word that appears broadly (e.g., a protocol name, a library, a domain term) or when the file format has no comment syntax (json). one-off occurrences (variable names, company names, urls, hashes, identifiers) stay as inline `cspell:ignore` — never pollute the global dictionary with them.
  - ✅ `const rpc = "https://satanco.io"; // cspell:ignore satanco`
  - ❌ adding `satanco` to `cspell.json`
- **TODO/HACK/FIXME**: use sparingly. uppercase tag, single space, no colon, lowercase explanation.
  - ✅ `// TODO implement retry logic`
  - ❌ `// TODO: implement retry logic`
  - ❌ `// todo: implement retry logic`

## extraction and abstraction

extracting a value into a variable and extracting logic into a function are the same impulse at different scales. both add a layer of indirection. both widen the diff. both are justified only by reuse — never by tidiness, readability theatre, or a desire to name things.

- **single-use = inline**: a value consumed once stays at the point of consumption. a function called once stays at the call site. no exceptions for "clarity" — the call site is already clear.
- **destructuring is extraction**: unpacking fields into named bindings only to pass them individually is a net negative. it duplicates every name and inflates the diff.
  - ✅ `await db.insert(accounts).values({ id: crypto.randomUUID(), email: c.req.valid("json").email })`
  - ❌ `const { email } = c.req.valid("json"); await db.insert(accounts).values({ id: crypto.randomUUID(), email })`
- **two or more uses earn a name**: the threshold for extraction is a second call site. not "it makes the code more readable". not "it documents intent". a second use.
- **foot-gun encapsulation is the only other exception**: wrap a call only when it has an invariant (a required argument that's easy to forget) that must be enforced project-wide.
- **prefer raw library apis**: use libraries directly. do not wrap them in project-specific helpers for a single use case.
  - ✅ calling `queryClient.setQueryData()` directly
  - ❌ wrapping it in `useSetUserData()` for a single use case

## development environment

### philosophy

- **the e2e stack is the dev environment**: `pnpm nx e2e:web mobile` runs everything locally with no environment variables: anvil, the contracts, the server with third parties mocked, and the app with hot reload on `https://exa.localhost`. when the work doesn't touch the app, `pnpm nx e2e:web:release mobile` serves its static build there instead, with no bundler running. the server listens on 8443, so a browser reaches that origin only with `--host-resolver-rules=MAP exa.localhost:443 127.0.0.1:8443` and `--ignore-certificate-errors`. start it before any task and keep it up. build, debug and verify every change on it the way users do: through maestro flows (`.maestro/AGENTS.md`), and a browser you drive yourself for what flows don't reach. a change nobody saw work there is not done.
- **strict automation**: rely on `pnpm nx` for task orchestration. all setup, testing, and generation is automated through nx targets.
- **monorepo integrity**: all commands must run from the repository root. never operate from within a sub-directory. never use `npm` or `yarn`.

### initial setup

- **to install dependencies**: run `pnpm install`. this automatically triggers `prepare` for all packages, which handles code generation (`wagmi`) and versioning. no further setup needed.

### workspace structure & commands

- **monorepo packages**: the project is a `pnpm` workspace with the following packages:
  - `.` (root): the react native mobile app (`@exactly/mobile`).
  - `server`: the node.js backend api (`@exactly/server`).
  - `contracts`: the solidity smart contracts (`@exactly/plugin`).
  - `common`: shared utilities (`@exactly/common`).
  - `docs`: astro-based documentation (`@exactly/docs`).
  - `infra`: pulumi gcp infrastructure (`@exactly/infra`).
  - `.maestro`: end-to-end test scripts (`@exactly/e2e`).
- **running tasks**: always use `pnpm nx` — never bare `nx`, `npx`, or `pnpm --filter`.
  - `pnpm nx <target> <project>` — run a target for one project (e.g., `pnpm nx dev server`)
  - `pnpm nx run-many -t <target>` — run across all projects
  - `pnpm nx affected -t <target>` — run for affected projects only
- **nx integration**: the workspace extends `nx/presets/npm.json`, which infers targets from package.json scripts. the `@nx/eslint/plugin` auto-injects `test:eslint` for all projects. nx provides caching, dependency management, and parallel execution.
- **never use**:
  - ❌ `nx test server` — bare `nx` may not resolve; always prefix with `pnpm`
  - ❌ `npx eslint .` — use `pnpm eslint .` for direct binaries
  - ❌ `pnpm --filter server test` — bypasses nx caching and task orchestration
  - ❌ `pnpm tsc`, `npx tsc`, `pnpm typecheck` — nonexistent targets; use `pnpm nx test:ts <project>`

### testing

- **run all workspace tests**: `pnpm nx run-many -t test`. this is the authoritative command.
- **run tests for one project**: `pnpm nx test <project>` (e.g., `pnpm nx test server`).
- **run a specific test target**: `pnpm nx <target> <project>` (e.g., `pnpm nx test:ts server`, `pnpm nx test:vi server`).
- **note**: `pnpm test` at the root only runs `mobile:test`, not all workspace tests. always use `pnpm nx run-many -t test` for the full suite.
- **environment**: no `.env` files. tests are deterministic: the code under test never reaches a live service, so mock it. reading upstream data is fine when it is pinned (a fork at a fixed block) or when comparing the repo against it is the point of the test (dependency advisories, generated network lists).

**test targets** (`test:ts` and `test:eslint` exist in all ts projects):

- **workspace-wide** (defined in root/mobile): `test:spell`, `test:markdown`, `test:deps`, `test:changeset`
- **mobile**: `test:build`
- **server**: `test:vi`, `test:openapi`
- **contracts**: `test:fmt`, `test:gas`, `test:solhint`, `test:slither`, `test:coverage`, `test:sizes`

### file management

- **no binary files**: never commit `png`, `jpeg`, `gif`, or large `svg` files.
- **prefer generated diagrams**: use mermaid, plantuml, or other code-based diagramming tools.
- **generated directories**: do not manually edit files in these directories:
  - `src/generated/`
  - `server/generated/`
  - `contracts/broadcast/`
  - `contracts/cache/`
- **ignored files**: do not interact with standard ignored files like `node_modules`, `.expo`, `dist`, or `.env*`.

## stack-specific rules

stack-specific guidance lives in nested `AGENTS.md` files and applies only when working in their respective directories. guidance shared by several directories lives in `common/AGENTS.md`, linked from the others.

## reviews

the author drives each pr to merge. reviewers and authors talk directly, so nothing waits on a coordinator.

- **every reviewer, every round**: a ready pr asks every reviewer for a review, and again after each push that changes its content. a pure rebase of a reviewed head needs no new round.
- **findings once, inline**: a reviewer posts its findings as one review on the pr, inline where they apply, and tells the author's agent it landed: the head, the count and the link. zero findings is a review too.
- **findings come first**: an author's open findings come before any new work. every thread gets a fix or a reason. the reviewer resolves its own threads, and the author resolves a thread its push fully fixed.
- **one push per round**: the author folds each fix into the commit it belongs to, rebases on main and pushes once, then asks every reviewer for the next round.
- **the author calls ready**: 0 behind main, every thread answered, every reviewer reviewed the head, every platform it touches ran. the author checks it and says so on the pr with the head it holds for. a ready pr that falls behind main gets rebased by its author.

## ai assistant directives

- **adopt, do not replace**: your primary role is to adopt and enforce the project's established conventions. never replace a core convention (e.g., the `gitmoji` commit format) with a different one (e.g., `conventional commits`), even if you believe it is superior.
- **respect the style guide**: you must follow all rules within the rule files for any code, documentation, or rules you write. this includes meta-rules like the "lowercase prose" convention for all internal documentation, including the rules themselves.
- **understand the intent**: do not interpret rules in the most literal way possible. understand the spirit and goal behind them. for example, a rule for "concise" messages implies front-loading keywords and removing filler words, not just meeting a character count.
- **ready means ready for review**: every pr opens as a draft and stays one while work goes on. mark it ready only when it is ready for review: review requests reach reviewers' agents only on ready prs, so request reviews after marking it ready. each push to a ready pr starts the native e2e workflow on eas, by far the most expensive ci, but it waits for a dev to approve it on expo before spending anything. approve it only when native results are all that is left before merging, and in a stack, only on the pr next to merge. a canceled run is still billed for the minutes it ran.
- **push ready prs once**: push each update to a ready pr once, at its final head. a push cancels the branch's pending eas run, so a pushed head that a later push keeps as an ancestor (a rebase stopped mid-stack, a commit added on top) lands on main with `error` statuses: grow a pushed pr only by rewriting it. for the same reason, never open a new pr on a merged pr's branch: its first ready push cancels the merged head's run.
- **verify before claiming**: docs, types, changelogs and vendor answers are claims. check them against the source or a real call before building on them, say what you checked, and never present a guess as fact.
- **understand mcp errors**: when an mcp call fails or misbehaves, read the error and work out why before doing anything else. a mistake on your side, like a wrong argument, a missing parameter, or a malformed query, is yours to fix: correct the call and carry on. when the cause is outside your reach, like an unreachable server, missing access, or behavior you cannot explain, stop and ask the user how to proceed. never retry a call unchanged, ignore a failure, switch to another tool to dodge it, or hack around it.
