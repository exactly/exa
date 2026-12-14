type Point = readonly [number, number];
type Segment = readonly [Point, Point, Point, Point];

export type Vertex = { in?: Point; out?: Point; x: number; y: number };
export type Contour = { closed: boolean; vertices: Vertex[] };

export default function contours(markup: string) {
  return [...markup.matchAll(/<([A-Z]+)(\s[^>]*)?>/gi)].flatMap(([, tag, attributes]) => {
    const value = (name: string) =>
      Number(new RegExp(String.raw`\b${name}="([^"]*)"`).exec(attributes ?? "")?.[1] ?? 0);
    const text = (name: string) => new RegExp(String.raw`\b${name}="([^"]*)"`).exec(attributes ?? "")?.[1] ?? "";
    switch (tag?.toLowerCase()) {
      case "path":
        return [path(text("d"))];
      case "circle":
        return [ellipse(value("cx"), value("cy"), value("r"), value("r"))];
      case "ellipse":
        return [ellipse(value("cx"), value("cy"), value("rx"), value("ry"))];
      case "line":
        return [path(`M${value("x1")} ${value("y1")}L${value("x2")} ${value("y2")}`)];
      case "polyline":
        return [path(`M${text("points")}`)];
      case "polygon":
        return [path(`M${text("points")}Z`)];
      case "rect": {
        const x = value("x");
        const y = value("y");
        const w = value("width");
        const h = value("height");
        const rx = Math.min(value("rx") || value("ry"), w / 2);
        const ry = Math.min(value("ry") || rx, h / 2);
        return [
          path(
            rx > 0
              ? `M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`
              : `M${x} ${y}H${x + w}V${y + h}H${x}Z`,
          ),
        ];
      }
      default:
        return [];
    }
  });
}

function ellipse(cx: number, cy: number, rx: number, ry: number) {
  return path(`M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`);
}

function path(d: string): Contour[] {
  const tokens = d.match(/[a-z]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/gi) ?? [];
  const result: Contour[] = [];
  let segments: Segment[] = [];
  let start: Point = [0, 0];
  let current: Point = [0, 0];
  let control: Point | undefined;
  let command = "";
  let index = 0;
  const flush = (closed: boolean) => {
    if (segments.length > 0) result.push(contour(segments, closed));
    segments = [];
  };
  const read = () => Number(tokens[index++]);
  const line = (to: Point) => {
    segments.push([current, current, to, to]);
    current = to;
  };
  while (index < tokens.length) {
    if (/[a-z]/i.test(tokens[index] ?? "")) command = tokens[index++] ?? "";
    const relative = command === command.toLowerCase();
    const offset = (x: number, y: number): Point => (relative ? [current[0] + x, current[1] + y] : [x, y]);
    const previous = control;
    control = undefined;
    switch (command.toUpperCase()) {
      case "M":
        flush(false);
        current = offset(read(), read());
        start = current;
        command = relative ? "l" : "L";
        break;
      case "L":
        line(offset(read(), read()));
        break;
      case "H":
        line([relative ? current[0] + read() : read(), current[1]]);
        break;
      case "V":
        line([current[0], relative ? current[1] + read() : read()]);
        break;
      case "C": {
        const c1 = offset(read(), read());
        const c2 = offset(read(), read());
        const to = offset(read(), read());
        segments.push([current, c1, c2, to]);
        control = c2;
        current = to;
        break;
      }
      case "S": {
        const c1: Point = previous ? [2 * current[0] - previous[0], 2 * current[1] - previous[1]] : current;
        const c2 = offset(read(), read());
        const to = offset(read(), read());
        segments.push([current, c1, c2, to]);
        control = c2;
        current = to;
        break;
      }
      case "Q":
      case "T": {
        const q: Point =
          command.toUpperCase() === "Q"
            ? offset(read(), read())
            : previous
              ? [2 * current[0] - previous[0], 2 * current[1] - previous[1]]
              : current;
        const to = offset(read(), read());
        segments.push([
          current,
          [current[0] + (2 / 3) * (q[0] - current[0]), current[1] + (2 / 3) * (q[1] - current[1])],
          [to[0] + (2 / 3) * (q[0] - to[0]), to[1] + (2 / 3) * (q[1] - to[1])],
          to,
        ]);
        control = q;
        current = to;
        break;
      }
      case "A": {
        const rx = read();
        const ry = read();
        const rotation = read();
        const large = read();
        const sweep = read();
        const to = offset(read(), read());
        segments.push(...arc(current, to, rx, ry, rotation, large === 1, sweep === 1));
        current = to;
        break;
      }
      case "Z":
        if (Math.hypot(current[0] - start[0], current[1] - start[1]) > 1e-6) line(start);
        current = start;
        flush(true);
        break;
      default:
        index++;
    }
  }
  flush(false);
  return result;
}

function contour(segments: Segment[], closed: boolean): Contour {
  const vertices: Vertex[] = [{ x: segments[0]![0][0], y: segments[0]![0][1] }];
  for (const [, c1, c2, to] of segments) {
    vertices.at(-1)!.out = c1;
    vertices.push({ x: to[0], y: to[1], in: c2 });
  }
  if (closed) {
    const last = vertices.pop()!;
    vertices[0]!.in = last.in;
  }
  return { closed, vertices };
}

function arc(from: Point, to: Point, rx: number, ry: number, degrees: number, large: boolean, sweep: boolean) {
  if (rx === 0 || ry === 0) return [[from, from, to, to] as const];
  const phi = (degrees * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (from[0] - to[0]) / 2;
  const dy = (from[1] - to[1]) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  const fix = lambda > 1 ? Math.sqrt(lambda) : 1;
  const a = Math.abs(rx) * fix;
  const b = Math.abs(ry) * fix;
  const numerator = a * a * b * b - a * a * y1 * y1 - b * b * x1 * x1;
  const factor = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, numerator / (a * a * y1 * y1 + b * b * x1 * x1)));
  const cx1 = (factor * a * y1) / b;
  const cy1 = (-factor * b * x1) / a;
  const cx = cos * cx1 - sin * cy1 + (from[0] + to[0]) / 2;
  const cy = sin * cx1 + cos * cy1 + (from[1] + to[1]) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const theta = angle(1, 0, (x1 - cx1) / a, (y1 - cy1) / b);
  let delta = angle((x1 - cx1) / a, (y1 - cy1) / b, (-x1 - cx1) / a, (-y1 - cy1) / b);
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  if (sweep && delta < 0) delta += 2 * Math.PI;
  const count = Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9);
  const step = delta / count;
  const k = (4 / 3) * Math.tan(step / 4);
  const point = (t: number): Point => [
    cx + a * Math.cos(t) * cos - b * Math.sin(t) * sin,
    cy + a * Math.cos(t) * sin + b * Math.sin(t) * cos,
  ];
  const tangent = (t: number): Point => [
    -a * Math.sin(t) * cos - b * Math.cos(t) * sin,
    -a * Math.sin(t) * sin + b * Math.cos(t) * cos,
  ];
  return Array.from({ length: count }, (_, index): Segment => {
    const t1 = theta + index * step;
    const t2 = t1 + step;
    const p1 = index === 0 ? from : point(t1);
    const p2 = index === count - 1 ? to : point(t2);
    const d1 = tangent(t1);
    const d2 = tangent(t2);
    return [p1, [p1[0] + k * d1[0], p1[1] + k * d1[1]], [p2[0] - k * d2[0], p2[1] - k * d2[1]], p2];
  });
}
