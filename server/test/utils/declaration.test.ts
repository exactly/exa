// cspell:locale en,es
import { renderToBuffer } from "@react-pdf/renderer";
import { isValidElement, type ReactNode } from "react";

import { describe, expect, it } from "vitest";

import Declaration from "../../utils/Declaration";

describe("declaration rendering", () => {
  const declaration = {
    document: "12345678",
    name: "Ana Prueba",
    signedAt: new Date("2026-12-30T21:00:00.000Z"),
  };

  it("renders the answers of an obligated subject", async () => {
    const element = Declaration({ ...declaration, reason: "contadora", since: "03/2015", subject: true });

    const content = text(element);
    expect(content).toContain("Ana Prueba");
    expect(content).toContain("12345678");
    expect(content).toContain("¿Es Sujeto Obligado ante la UIF? Sí");
    expect(content).toContain("contadora");
    expect(content).toContain("03/2015");
    expect(content).toContain("30 de diciembre de 2026");
    expect(content).toContain("18:00:00");
    const file = await renderToBuffer(element);
    expect(file.toString("latin1", 0, 5)).toBe("%PDF-");
  });

  it("prints letters outside latin 1 with their closest ones", () => {
    const content = text(
      Declaration({ ...declaration, name: "Łukasz Nowakowić Muñoz", reason: "“notaría”", subject: true }), // cspell:ignore Łukasz Nowakowić
    );

    expect(content).toContain("Nombre y apellido Lukasz Nowakowic Muñoz"); // cspell:ignore Lukasz Nowakowic
    expect(content).toContain('Actividad o motivo "notaría"');
  });

  it("leaves out the reason and the date of a no", () => {
    const content = text(Declaration({ ...declaration, reason: null, since: undefined, subject: false }));

    expect(content).toContain("¿Es Sujeto Obligado ante la UIF? No");
    expect(content).not.toContain("Actividad o motivo");
    expect(content).not.toContain("Desde");
  });
});

function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return (node as ReactNode[]).map((child) => text(child)).join(" ");
  return isValidElement<{ children?: ReactNode }>(node) ? text(node.props.children) : "";
}
