import { captureException, setContext } from "@sentry/node";
import { flatten } from "valibot";

import type createDebug from "debug";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { BaseIssue, BaseSchema, SafeParseResult } from "valibot";

export default function validatorHook<
  TInput = unknown,
  TOutput = unknown,
  TIssue extends BaseIssue<unknown> = BaseIssue<unknown>,
  const Code extends string = "bad request",
  const Status extends ContentfulStatusCode = 400,
>({
  code = "bad request" as Code,
  debug,
  filter,
  legacy = true,
  status = 400 as Status,
}: {
  code?: Code;
  debug?: ReturnType<typeof createDebug>;
  filter?: (result: TOutput) => boolean | undefined;
  legacy?: boolean;
  status?: Status;
} = {}) {
  return (result: SafeParseResult<BaseSchema<TInput, TOutput, TIssue>>, c: Context) => {
    if (debug?.enabled && (!result.success || !filter || filter(result.output))) {
      c.req
        .text()
        .then(debug)
        .catch((error: unknown) => captureException(error));
    }
    if (!result.success) {
      captureException(new Error(code), {
        fingerprint: ["{{ default }}", code],
        contexts: { validation: { ...result, flatten: flatten(result.issues) } },
      });
      setContext("validation", result);
      return c.json(
        {
          code,
          ...(legacy && { legacy: code }),
          message: result.issues.length > 0 ? buildIssueMessages(result.issues) : undefined,
        },
        status,
      );
    }
  };
}

/** recursively builds human-readable error messages from valibot validation issues */
function buildIssueMessages(issues: BaseIssue<unknown>[], depth = 0, maxDepth = 5): string[] {
  const messages: string[] = [];
  for (const issue of issues) {
    const pathString = issue.path?.map((pathItem) => pathItem.key).join("/") ?? "";
    const message = pathString ? `${pathString} ${issue.message}` : issue.message;
    messages.push(message);
    if (issue.issues && Array.isArray(issue.issues) && depth < maxDepth) {
      messages.push(...buildIssueMessages(issue.issues, depth + 1, maxDepth));
    }
  }
  return messages;
}
