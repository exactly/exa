import { routePath } from "hono/route";
import { afterEach, vi } from "vitest";

import type { Context, MiddlewareHandler } from "hono";
import type * as openapi from "hono-openapi";

const gaps: string[] = [];
const requests = new WeakMap<
  Context,
  { depth: number; responses: NonNullable<openapi.DescribeRouteOptions["responses"]> }
>();

vi.mock("hono-openapi", async (importOriginal) => {
  const original = await importOriginal<typeof openapi>();
  return {
    ...original,
    describeRoute: (spec: openapi.DescribeRouteOptions) => {
      const middleware = original.describeRoute(spec);
      return Object.assign(
        (async (c, next) => {
          const request = requests.get(c) ?? { depth: 0, responses: {} };
          requests.set(c, request);
          Object.assign(request.responses, spec.responses);
          request.depth += 1;
          await middleware(c, next);
          request.depth -= 1;
          if (request.depth > 0 || c.error || spec.hide) return;
          const route = `${c.req.method} ${routePath(c)} ${c.res.status}`;
          const response = request.responses[c.res.status];
          if (!response) {
            gaps.push(`${route} undocumented`);
            return;
          }
          if (!c.res.headers.get("content-type")?.startsWith("application/json")) return;
          const schema = "content" in response ? response.content?.["application/json"]?.schema : undefined;
          if (!schema || !("validate" in schema)) {
            gaps.push(`${route} without json schema`);
            return;
          }
          const body: unknown = await c.res.clone().json();
          const result = await schema.validate(body);
          if (result.issues) {
            gaps.push(`${route} ${JSON.stringify(body)}`);
            return;
          }
          const fields = undocumented((await schema.toJSONSchema({ errorMode: "ignore" })) as JSONSchema, body);
          if (fields.length > 0) gaps.push(`${route} undocumented ${fields.join(", ")}`);
        }) satisfies MiddlewareHandler,
        middleware,
      );
    },
  };
});

afterEach(() => {
  const found = gaps.splice(0);
  if (found.length > 0) throw new Error(`undocumented responses:\n${found.join("\n")}`);
});

function undocumented(schema: JSONSchema, value: unknown, path = ""): string[] {
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches) {
    const results = branches.filter((branch) => fits(branch, value)).map((branch) => undocumented(branch, value, path));
    return results.toSorted((a, b) => a.length - b.length)[0] ?? [];
  }
  const { items } = schema;
  if (Array.isArray(value))
    return items ? value.flatMap((item, index) => undocumented(items, item, `${path}${index}.`)) : [];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, field]) => {
    const property = schema.properties?.[key];
    if (property) return undocumented(property, field, `${path}${key}.`);
    if (typeof schema.additionalProperties === "object") {
      return undocumented(schema.additionalProperties, field, `${path}${key}.`);
    }
    return schema.additionalProperties ? [] : [`${path}${key}`];
  });
}

function fits(schema: JSONSchema, value: unknown): boolean {
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches) return branches.some((branch) => fits(branch, value));
  if ("const" in schema && schema.const !== value) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (
    schema.type &&
    [schema.type].flat().every((name) => !(name === type || (name === "integer" && type === "number")))
  ) {
    return false;
  }
  const { items } = schema;
  if (Array.isArray(value)) return !items || value.every((item) => fits(items, item));
  if (typeof value !== "object" || value === null) return true;
  return (
    (schema.required ?? []).every((key) => key in value) &&
    Object.entries(value).every(([key, field]) => {
      const property = schema.properties?.[key] ?? schema.additionalProperties;
      return typeof property !== "object" || fits(property, field);
    })
  );
}

type JSONSchema = {
  additionalProperties?: boolean | JSONSchema;
  anyOf?: JSONSchema[];
  const?: unknown;
  enum?: unknown[];
  items?: JSONSchema;
  oneOf?: JSONSchema[];
  properties?: Record<string, JSONSchema>;
  required?: string[];
  type?: string | string[];
};

export default gaps;
