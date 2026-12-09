export default /** @type {const} @satisfies {Record<string, import("eslint").Rule.RuleModule>} */ ({
  "no-queue-mock": {
    meta: {
      type: "problem",
      docs: { description: "tests share every queue with the code they run" },
      messages: {
        drain: "Never drain or obliterate a shared queue. Scope assertions to the test's own jobs.",
        mock: "Never mock a queue. Reach the outcome through the real queue.",
      },
      schema: [],
    },
    /** @param {import("eslint").Rule.RuleContext} context */
    create(context) {
      const parser = services(context);
      if (!parser) return {};
      const checker = parser.program.getTypeChecker();
      return {
        /** @param {Member} node */
        "CallExpression > MemberExpression.callee[property.name=/^(?:drain|obliterate)$/]"(node) {
          if (!declared(parser.getSymbolAtLocation(node.property), bullmq)) return;
          context.report({ node: node.parent, messageId: "drain" });
        },
        /** @param {Member} node */
        "CallExpression > MemberExpression.callee[property.name=/^mock/]"(node) {
          if (node.property.type !== "Identifier" || !stub.test(node.property.name)) return;
          const target = spy(context, node, node.object);
          if (!target) return;
          const type = parser.getTypeAtLocation(target.receiver);
          const property = type.getProperty(target.method);
          if (!property) return;
          const wrapper =
            !declared(property, bullmq) &&
            checker
              .getTypeOfSymbol(property)
              .getCallSignatures()
              .some((signature) => typed(signature.getReturnType(), bullmq));
          if (!wrapper && !queue(checker, type)) return;
          context.report({ node: node.parent, messageId: "mock" });
        },
      };
    },
  },
  "real-chain-state": {
    meta: {
      type: "problem",
      docs: { description: "build chain state instead of faking a read" },
      messages: {
        fake: "Build the state onchain instead of faking a chain read. Stub a read only to inject a failure on the test's own account, and say so in a disable comment.",
      },
      schema: [],
    },
    /** @param {import("eslint").Rule.RuleContext} context */
    create(context) {
      const parser = services(context);
      if (!parser) return {};
      return {
        /** @param {Member} node */
        "CallExpression > MemberExpression.callee[property.name=/^mock/]"(node) {
          if (node.property.type !== "Identifier" || !fake.test(node.property.name)) return;
          const call = node.parent;
          if (call.type !== "CallExpression") return;
          if (node.property.name.startsWith("mockImplementation") && fails(call.arguments[0])) return;
          const target = spy(context, node, node.object);
          if (!target) return;
          const type = parser.getTypeAtLocation(target.receiver);
          if (!declared(type.getProperty("transport"), viem) || !declared(type.getProperty("request"), viem)) return;
          context.report({ node: call, messageId: "fake" });
        },
      };
    },
  },
});

const bullmq = /[/\\]node_modules[/\\]bullmq[/\\]/;
const viem = /[/\\]node_modules[/\\]viem[/\\]/;
const fake = /^mock(?:Implementation|ResolvedValue|ReturnValue)(?:Once)?$/;
const stub = /^mock(?:Implementation|RejectedValue|ResolvedValue|ReturnValue)(?:Once)?$|^mockReturnThis$/;

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {Member} at
 * @param {Node} node
 * @param {Set<Node>} seen
 * @returns {Target | undefined} the spied receiver and method
 */
function spy(context, at, node, seen = new Set()) {
  if (seen.has(node)) return;
  seen.add(node);
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
    const { object, property } = node.callee;
    if (property.type !== "Identifier") return;
    const [receiver, method] = node.arguments;
    if (property.name === "spyOn") {
      if (!receiver || receiver.type === "SpreadElement") return;
      if (method?.type !== "Literal" || typeof method.value !== "string") return;
      return { receiver, method: method.value };
    }
    if (property.name === "mocked") {
      if (receiver?.type !== "MemberExpression" || receiver.property.type !== "Identifier") return;
      return { receiver: receiver.object, method: receiver.property.name };
    }
    if (property.name.startsWith("mock")) return spy(context, at, object, seen);
    return;
  }
  if (node.type !== "Identifier") return;
  /** @type {import("eslint").Scope.Scope | null} */
  let scope = context.sourceCode.getScope(at);
  for (; scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (!variable) continue;
    for (const { writeExpr } of variable.references) {
      const found = writeExpr && spy(context, at, writeExpr, seen);
      if (found) return found;
    }
    return;
  }
}

/** @param {Call["arguments"][number] | undefined} node */
function fails(node) {
  if (node?.type !== "ArrowFunctionExpression" && node?.type !== "FunctionExpression") return false;
  const { body } = node;
  if (body.type === "BlockStatement") return body.body.length === 1 && body.body[0]?.type === "ThrowStatement";
  return (
    body.type === "CallExpression" &&
    body.callee.type === "MemberExpression" &&
    body.callee.object.type === "Identifier" &&
    body.callee.object.name === "Promise" &&
    body.callee.property.type === "Identifier" &&
    body.callee.property.name === "reject"
  );
}

/**
 * @param {import("typescript").TypeChecker} checker
 * @param {import("typescript").Type} type
 * @returns {boolean} whether the type is a bullmq queue or extends one
 */
function queue(checker, type) {
  const symbol = type.getSymbol();
  if (symbol?.name === "Queue" && declared(symbol, bullmq)) return true;
  return type.isClassOrInterface() && checker.getBaseTypes(type).some((base) => queue(checker, base));
}

/**
 * @param {import("typescript").Type} type
 * @param {RegExp} origin
 * @param {number} depth
 * @returns {boolean} whether the type or one of its type arguments is declared in the origin
 */
function typed(type, origin, depth = 0) {
  if (depth > 3) return false;
  if (declared(type.getSymbol(), origin) || declared(type.aliasSymbol, origin)) return true;
  if (type.isUnion()) return type.types.some((member) => typed(member, origin, depth + 1));
  const { typeArguments } = /** @type {import("typescript").TypeReference} */ (type);
  return (typeArguments ?? []).some((argument) => typed(argument, origin, depth + 1));
}

/**
 * @param {import("typescript").Symbol | undefined} symbol
 * @param {RegExp} origin
 */
function declared(symbol, origin) {
  return symbol?.declarations?.some((declaration) => origin.test(declaration.getSourceFile().fileName)) ?? false;
}

/** @param {import("eslint").Rule.RuleContext} context */
function services(context) {
  const parser = /** @type {Partial<Services>} */ (context.sourceCode.parserServices); // eslint-disable-line @typescript-eslint/no-unsafe-assignment -- typed as any
  return parser.program ? /** @type {Services} */ (parser) : undefined;
}

/** @typedef {Parameters<NonNullable<import("eslint").Rule.RuleListener["CallExpression"]>>[0]} Call */
/** @typedef {Parameters<NonNullable<import("eslint").Rule.RuleListener["MemberExpression"]>>[0]} Member */
/** @typedef {Call["callee"] | NonNullable<import("eslint").Scope.Reference["writeExpr"]>} Node */
/** @typedef {{ getSymbolAtLocation: (node: unknown) => import("typescript").Symbol | undefined; getTypeAtLocation: (node: unknown) => import("typescript").Type; program: import("typescript").Program }} Services */
/** @typedef {{ method: string; receiver: Call["callee"] }} Target */
