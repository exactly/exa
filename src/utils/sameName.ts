export default function sameName(a: string, b: string) {
  return normalize(a) === normalize(b);
}

function normalize(name: string) {
  return name.normalize("NFD").replaceAll(/\p{M}/gu, "").replaceAll(/\s+/g, " ").trim().toUpperCase();
}
