import { describe, expect, it } from "vitest";

import exceptionType from "../../utils/exceptionType";

describe("exception type", () => {
  it("renames the reported exception, not its causes", () => {
    const event = {
      exception: {
        values: [
          { type: "Error", value: "cause" },
          { type: "Error", value: "reported" },
        ],
      },
    };

    exceptionType("missing pax")(event, {});

    expect(event.exception.values.map(({ type }) => type)).toStrictEqual(["Error", "missing pax"]);
  });

  it("keeps events without exceptions", () => {
    const event = { message: "hello" };

    expect(exceptionType("missing pax")(event, {})).toStrictEqual({ message: "hello" });
  });
});
