import { vValidator, type FailedResponse, type Hook } from "@hono/valibot-validator";
import { resolver, uniqueSymbol } from "hono-openapi";

import type { Env, ValidationTargets } from "hono";
import type { GenericSchema, GenericSchemaAsync } from "valibot";

export default function validator<
  T extends GenericSchema | GenericSchemaAsync,
  Target extends keyof ValidationTargets,
  E extends Env,
  P extends string,
  R extends ReturnType<Hook<T, E, P, Target>> = FailedResponse<T>,
>(target: Target, schema: T, hook?: Hook<T, E, P, Target, R>, documented: GenericSchema | GenericSchemaAsync = schema) {
  return Object.assign(vValidator(target, schema, hook), {
    [uniqueSymbol]: { target, ...resolver(documented, { options: { typeMode: "ignore" } }) },
  });
}
