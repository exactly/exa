import type { EventProcessor } from "@sentry/core";

export default function exceptionType(type: string): EventProcessor {
  return (event) => {
    const exception = event.exception?.values?.at(-1);
    if (exception) exception.type = type;
    return event;
  };
}
