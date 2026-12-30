// cspell:locale en,es
import { Document, Page, StyleSheet, Text, View } from "@react-pdf/renderer";

import anyAscii from "any-ascii";

const Declaration = ({
  document,
  name,
  reason,
  signedAt,
  since,
  subject,
}: {
  document: string;
  name: string;
  reason?: null | string;
  signedAt: Date;
  since?: null | string;
  subject: boolean;
}) => (
  <Document language="es" title="Declaración jurada sobre la condición de Sujeto Obligado">
    <Page size="A4" style={styles.page}>
      <Text style={styles.title}>Declaración jurada sobre la condición de Sujeto Obligado</Text>
      <Text style={styles.subtitle}>Unidad de Información Financiera (UIF), Ley 25.246, artículo 20</Text>
      {[
        { label: "Nombre y apellido", value: printable(name) },
        { label: "DNI", value: document },
        { label: "¿Es Sujeto Obligado ante la UIF?", value: subject ? "Sí" : "No" },
        ...(subject
          ? [
              { label: "Actividad o motivo", value: reason && printable(reason) },
              { label: "Desde", value: since },
            ]
          : []),
      ].map(({ label, value }) => (
        <View key={label} style={styles.row}>
          <Text style={styles.label}>{label}</Text>
          <Text style={styles.value}>{value}</Text>
        </View>
      ))}
      <Text style={styles.oath}>
        Declaro bajo juramento que la información contenida en esta declaración es correcta, completa y veraz, y que mi
        respuesta indica si estoy incluido en la lista de sujetos obligados del artículo 20 de la Ley 25.246, la cual he
        leído y comprendido. Informaré cualquier cambio dentro de los 30 días siguientes mediante una nueva declaración
        jurada.
      </Text>
      <View style={styles.signature}>
        <Text style={styles.value}>Firmado electrónicamente por {printable(name)}</Text>
        <Text style={styles.label}>
          {new Intl.DateTimeFormat("es-AR", {
            dateStyle: "long",
            timeStyle: "medium",
            hourCycle: "h23",
            timeZone: "America/Argentina/Buenos_Aires",
          }).format(signedAt)}{" "}
          (hora de Argentina)
        </Text>
      </View>
    </Page>
  </Document>
);

export default Declaration;

function printable(text: string) {
  return text.normalize("NFC").replaceAll(/[^\u0020-\u00FF]/gu, (character) => anyAscii(character));
}

const styles = StyleSheet.create({
  page: { padding: 48, fontFamily: "Helvetica", color: "#1A211E" },
  title: { fontSize: 18, fontWeight: "bold", marginBottom: 4 },
  subtitle: { fontSize: 11, color: "#5F6563", marginBottom: 24 },
  row: { flexDirection: "row", paddingVertical: 8, borderBottom: "1px solid #E6E9E8" },
  label: { width: 220, fontSize: 11, color: "#5F6563" },
  value: { flex: 1, fontSize: 11 },
  oath: { fontSize: 11, lineHeight: 1.5, marginTop: 24 },
  signature: { marginTop: 40, paddingTop: 12, borderTop: "1px solid #1A211E", gap: 4 },
});
