import { captureException, setContext } from "@sentry/node";
import { getDotPath } from "valibot";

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
  status = 400 as Status,
}: {
  code?: Code;
  debug?: ReturnType<typeof createDebug>;
  filter?: (result: TOutput) => boolean | undefined;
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
      const validation = { issues: outline(result.issues) };
      captureException(new Error(code), { fingerprint: ["{{ default }}", code], contexts: { validation } });
      setContext("validation", validation);
      return c.json(
        {
          code,
          legacy: code,
          message: result.issues.length > 0 ? buildIssueMessages(result.issues) : undefined,
        },
        status,
      );
    }
  };
}

function outline(issues: readonly BaseIssue<unknown>[]): Outline[] {
  return issues.map((issue) => ({
    type: issue.type,
    expected: issue.expected,
    path: getDotPath(issue),
    ...(issue.issues && { issues: outline(issue.issues) }),
  }));
}

type Outline = { expected: null | string; issues?: Outline[]; path: null | string; type: string };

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
