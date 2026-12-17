import { renderToBuffer } from "@react-pdf/renderer";
import { isValidElement, type ReactNode } from "react";

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { MATURITY_INTERVAL } from "@exactly/lib";

import Statement, { format } from "../../utils/Statement";

const directory = path.join("node_modules/@exactly/.runtime");

describe("statement rendering", () => {
  beforeAll(async () => {
    await mkdir(directory, { recursive: true });
  });
  it("renders with purchases", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "grocery store",
              installments: [{ amount: 50.25, current: 1, total: 3 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
            {
              id: "purchase-2",
              description: "gas station",
              installments: [{ amount: 30.5, current: 2, total: 2 }],
              timestamp: "2025-12-19T11:22:49.412Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-purchases-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact

    const text = collectText(Statement(statement));
    expect(text).toContain("Statement");
    expect(text).toContain("Account 0x92bD...e82BA8");
    expect(text).toContain("Card **** 1234");
    expect(text).toContain(format(1_768_435_200 * 1000));
    expect(text).toContain("Jan 15, 2026, 12:00 AM UTC");
    expect(text).toContain(format((1_768_435_200 - MATURITY_INTERVAL) * 1000));
    expect(text).toContain("grocery store");
    expect(text).toContain("$50.25");
    expect(text).toContain("gas station");
    expect(text).toContain("$30.50");
    expect(text).toContain("Summary");
    expect(text).toContain("Due balance");
  });

  it("renders with payments", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "coffee shop",
              installments: [{ amount: 100, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [{ id: "repay-1", amount: 100, positionAmount: 100, timestamp: "2025-12-19T11:35:11.030Z" }],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-payments-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).toContain("Statement");
    expect(text).toContain("Account 0x92bD...e82BA8");
    expect(text).toContain("Card **** 1234");
    expect(text).toContain(format(1_768_435_200 * 1000));
    expect(text).toContain(format((1_768_435_200 - MATURITY_INTERVAL) * 1000));
    expect(text).toContain("Payments");
    expect(text).toContain("$100.00");
  });

  it("renders purchase and payment dates in the given time zone", () => {
    const text = collectText(
      Statement({
        account: "0x92bD...e82BA8",
        cards: [
          {
            id: "card-1",
            lastFour: "1234",
            purchases: [
              {
                id: "purchase-1",
                description: "late dinner",
                installments: [{ amount: 100, current: 1, total: 1 }],
                timestamp: "2025-12-20T01:00:00.000Z",
              },
            ],
          },
        ],
        maturity: 1_768_435_200,
        payments: [{ id: "repay-1", amount: 100, positionAmount: 100, timestamp: "2025-12-21T02:00:00.000Z" }],
        pays: [],
        timeZone: "America/Argentina/Buenos_Aires",
      }),
    );
    expect(text).toContain("Dec 19, 2025");
    expect(text).toContain("Dec 20, 2025");
    expect(text).not.toContain("Dec 21, 2025");
    expect(text).toContain(format((1_768_435_200 - MATURITY_INTERVAL) * 1000, "America/Argentina/Buenos_Aires"));
    expect(text).toContain(format(1_768_435_200 * 1000, "America/Argentina/Buenos_Aires"));
    expect(text).toContain("Jan 14, 2026, 9:00 PM GMT-3");
    expect(text).not.toContain("Jan 15, 2026");
  });

  it("renders account purchases in installments", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "grocery store",
              installments: [{ amount: 50, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [],
      pays: [
        {
          id: "pay-1",
          description: "Ricardo Fort",
          installments: [{ amount: 40.5, current: 2, total: 3 }],
          timestamp: "2025-12-20T10:00:00.000Z",
        },
      ],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-pays-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).toContain("Card **** 1234 purchases");
    expect(text).toContain("Account purchases");
    expect(text).toContain("Ricardo Fort");
    expect(text).toContain("2 of 3");
    expect(text).toContain("$40.50");
    expect(text).toContain("Total spent on account purchases");
    expect(text).toContain("$90.50");
  });

  it("renders with empty data", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [],
      maturity: 1_768_435_200,
      payments: [],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-empty-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).toContain("Statement");
    expect(text).toContain("Account 0x92bD...e82BA8");
    expect(text).toContain(format(1_768_435_200 * 1000));
    expect(text).toContain(format((1_768_435_200 - MATURITY_INTERVAL) * 1000));
    expect(text).toContain("Summary");
    expect(text).toContain("Due balance");
  });

  it("renders with multiple cards", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "grocery store",
              installments: [{ amount: 50, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
          ],
        },
        {
          id: "card-2",
          lastFour: "5678",
          purchases: [
            {
              id: "purchase-2",
              description: "online purchase",
              installments: [{ amount: 75, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:22:49.412Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [{ id: "repay-1", amount: 25, positionAmount: 25, timestamp: "2025-12-20T10:00:00.000Z" }],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-multiple-cards-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).toContain("Statement");
    expect(text).toContain("Account 0x92bD...e82BA8");
    expect(text).toContain("Card **** 1234");
    expect(text).toContain("Card **** 5678");
    expect(text).toContain(format(1_768_435_200 * 1000));
    expect(text).toContain(format((1_768_435_200 - MATURITY_INTERVAL) * 1000));
    expect(text).toContain("grocery store");
    expect(text).toContain("$50.00");
    expect(text).toContain("online purchase");
    expect(text).toContain("$75.00");
    expect(text).toContain("Summary");
    expect(text).toContain("Due balance");
    expect(text).toContain("Payments");
    expect(text).toContain("$25.00");
  });

  it("renders discount chip for early payment", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "coffee shop",
              installments: [{ amount: 105.82, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [{ id: "repay-1", amount: 100, positionAmount: 105.82, timestamp: "2025-12-19T11:35:11.030Z" }],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-discount-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).toContain("5.50% discount");
    expect(text).not.toContain("penalty");
    expect(text).toContain("$0.00");
  });

  it("renders penalty chip for late payment", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "coffee shop",
              installments: [{ amount: 100, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [{ id: "repay-1", amount: 102.31, positionAmount: 100, timestamp: "2025-12-19T11:35:11.030Z" }],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    expect(pdf.byteLength).toBeGreaterThan(0);
    await writeFile(path.join(directory, `statement-penalty-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).toContain("2.31% penalty");
    expect(text).not.toContain("discount");
    expect(text).toContain("$0.00");
  });

  it("renders no chip when amount equals positionAmount", async () => {
    const statement = {
      account: "0x92bD...e82BA8",
      cards: [
        {
          id: "card-1",
          lastFour: "1234",
          purchases: [
            {
              id: "purchase-1",
              description: "coffee shop",
              installments: [{ amount: 100, current: 1, total: 1 }],
              timestamp: "2025-12-19T11:35:11.030Z",
            },
          ],
        },
      ],
      maturity: 1_768_435_200,
      payments: [{ id: "repay-1", amount: 100, positionAmount: 100, timestamp: "2025-12-19T11:35:11.030Z" }],
      pays: [],
    };
    const pdf = await renderToBuffer(Statement(statement));
    await writeFile(path.join(directory, `statement-no-chip-${Date.now()}.pdf`), new Uint8Array(pdf)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact
    const text = collectText(Statement(statement));
    expect(text).not.toContain("discount");
    expect(text).not.toContain("penalty");
  });
});

function collectText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((element) => collectText(element as ReactNode)).join("");
  if (isValidElement<{ children: ReactNode }>(node)) return collectText(node.props.children);
  return "";
}
