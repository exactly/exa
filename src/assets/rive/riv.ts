type Field = "bool" | "bytes" | "color" | "double" | "string" | "uint";
type Value = boolean | number | number[] | string;

const types = {
  Backboard: 23,
  Artboard: 1,
  Node: 2,
  Shape: 3,
  Ellipse: 4,
  Rectangle: 7,
  PointsPath: 16,
  StraightVertex: 5,
  CubicDetachedVertex: 6,
  Fill: 20,
  Stroke: 24,
  SolidColor: 18,
  LinearGradient: 22,
  RadialGradient: 17,
  GradientStop: 19,
  TrimPath: 47,
  CubicEaseInterpolator: 28,
  LinearAnimation: 31,
  KeyedObject: 25,
  KeyedProperty: 26,
  KeyFrameDouble: 30,
  KeyFrameColor: 37,
  StateMachine: 53,
  StateMachineLayer: 57,
  EntryState: 63,
  AnyState: 62,
  ExitState: 64,
  AnimationState: 61,
  StateTransition: 65,
  ViewModel: 435,
  ViewModelPropertyColor: 440,
  ViewModelPropertyNumber: 431,
  ViewModelInstance: 437,
  ViewModelInstanceColor: 426,
  ViewModelInstanceNumber: 442,
  ViewModelPropertyTrigger: 502,
  ViewModelInstanceTrigger: 501,
  DataBindContext: 447,
  TransitionViewModelCondition: 482,
  BindablePropertyTrigger: 503,
  TransitionPropertyViewModelComparator: 479,
  TransitionValueTriggerComparator: 505,
} as const;

const properties = {
  name: [4, "string"],
  parentId: [5, "uint"],
  width: [7, "double"],
  height: [8, "double"],
  artboardOriginX: [11, "double"],
  artboardOriginY: [12, "double"],
  x: [13, "double"],
  y: [14, "double"],
  rotation: [15, "double"],
  scaleX: [16, "double"],
  scaleY: [17, "double"],
  opacity: [18, "double"],
  pathWidth: [20, "double"],
  pathHeight: [21, "double"],
  vertexX: [24, "double"],
  vertexY: [25, "double"],
  radius: [26, "double"],
  cornerRadius: [31, "double"],
  isClosed: [32, "bool"],
  colorValue: [37, "color"],
  stopColor: [38, "color"],
  stopPosition: [39, "double"],
  gradientStartX: [42, "double"],
  gradientStartY: [33, "double"],
  gradientEndX: [34, "double"],
  gradientEndY: [35, "double"],
  gradientOpacity: [46, "double"],
  isVisible: [41, "bool"],
  thickness: [47, "double"],
  cap: [48, "uint"],
  join: [49, "uint"],
  transformAffectsStroke: [50, "bool"],
  objectId: [51, "uint"],
  propertyKey: [53, "uint"],
  animationName: [55, "string"],
  fps: [56, "uint"],
  duration: [57, "uint"],
  speed: [58, "double"],
  loopValue: [59, "uint"],
  x1: [63, "double"],
  y1: [64, "double"],
  x2: [65, "double"],
  y2: [66, "double"],
  frame: [67, "uint"],
  interpolationType: [68, "uint"],
  interpolatorId: [69, "uint"],
  value: [70, "double"],
  inRotation: [84, "double"],
  inDistance: [85, "double"],
  outRotation: [86, "double"],
  outDistance: [87, "double"],
  colorKeyValue: [88, "color"],
  trimStart: [114, "double"],
  trimEnd: [115, "double"],
  trimOffset: [116, "double"],
  trimMode: [117, "uint"],
  pathOriginX: [123, "double"],
  pathOriginY: [124, "double"],
  layerName: [138, "string"],
  animationId: [149, "uint"],
  stateToId: [151, "uint"],
  transitionFlags: [152, "uint"],
  transitionDuration: [158, "uint"],
  exitTime: [160, "uint"],
  clip: [196, "bool"],
  defaultStateMachineId: [236, "uint"],
  viewModelPropertyId: [554, "uint"],
  colorPropertyValue: [555, "color"],
  vmName: [557, "string"],
  viewModelInstanceViewModelId: [566, "uint"],
  numberPropertyValue: [575, "double"],
  artboardViewModelId: [583, "uint"],
  bindPropertyKey: [586, "uint"],
  bindFlags: [587, "uint"],
  sourcePathIds: [588, "bytes"],
} as const satisfies Record<string, readonly [number, Field]>;

type Property = keyof typeof properties;
type Properties = Partial<Record<Property, Value>>;

class RivObject {
  readonly type: keyof typeof types;
  readonly props: Properties;
  readonly parent?: RivObject;
  constructor(type: keyof typeof types, properties_: Properties, parent?: RivObject) {
    this.type = type;
    this.props = properties_;
    this.parent = parent;
  }
  slot = -1;
  binds: { key: number; path: number[] }[] = [];
}

const animatable = {
  x: 13,
  y: 14,
  rotation: 15,
  scaleX: 16,
  scaleY: 17,
  opacity: 18,
  cornerRadius: 31,
  width: 20,
  height: 21,
  thickness: 47,
  trimStart: 114,
  trimEnd: 115,
  trimOffset: 116,
  vertexX: 24,
  vertexY: 25,
} as const;

export type Ease = "hold" | "linear" | readonly [number, number, number, number];
export const ease = {
  out: [0.16, 1, 0.3, 1],
  inOut: [0.65, 0, 0.35, 1],
  back: [0.34, 1.56, 0.64, 1],
  in: [0.5, 0, 0.75, 0],
  soft: [0.25, 0.1, 0.25, 1],
} as const satisfies Record<string, Ease>;

type Key = readonly [frame: number, value: number, ease?: Ease];
type Track = { keys: readonly Key[]; object: RivObject; property: keyof typeof animatable };
type Animation = { duration: number; loop: "loop" | "oneShot" | "pingPong"; name: string; tracks: Track[] };

export class Artboard {
  readonly objects: RivObject[] = [];
  readonly animations: Animation[] = [];
  readonly states: { animation: string; next?: string }[] = [];
  readonly triggers: { from?: string; to: string; trigger: Trigger }[] = [];
  readonly root: RivObject;
  constructor(name: string, width: number, height: number) {
    this.root = new RivObject("Artboard", { name, width, height, clip: true, artboardOriginX: 0, artboardOriginY: 0 });
  }

  private add(type: keyof typeof types, properties_: Properties, parent: RivObject) {
    const object = new RivObject(type, properties_, parent);
    this.objects.push(object);
    return object;
  }

  node(
    properties_: { opacity?: number; rotation?: number; scale?: number; x?: number; y?: number },
    parent = this.root,
  ) {
    return this.add("Node", transform(properties_), parent);
  }

  shape(
    properties_: { opacity?: number; rotation?: number; scale?: number; x?: number; y?: number },
    parent = this.root,
  ) {
    return this.add("Shape", transform(properties_), parent);
  }

  ellipse(shape: RivObject, width: number, height = width) {
    return this.add("Ellipse", { pathWidth: width, pathHeight: height, pathOriginX: 0.5, pathOriginY: 0.5 }, shape);
  }

  rectangle(shape: RivObject, width: number, height: number, radius = 0) {
    return this.add(
      "Rectangle",
      { pathWidth: width, pathHeight: height, pathOriginX: 0.5, pathOriginY: 0.5, cornerRadius: radius },
      shape,
    );
  }

  path(shape: RivObject, points: readonly (readonly [number, number, number?])[], closed = false) {
    const path = this.add("PointsPath", { isClosed: closed }, shape);
    for (const [x, y, radius = 0] of points) this.add("StraightVertex", { vertexX: x, vertexY: y, radius }, path);
    return path;
  }

  curve(
    shape: RivObject,
    points: readonly { in?: readonly [number, number]; out?: readonly [number, number]; x: number; y: number }[],
    closed = false,
  ) {
    const path = this.add("PointsPath", { isClosed: closed }, shape);
    for (const point of points) {
      const inX = (point.in?.[0] ?? point.x) - point.x;
      const inY = (point.in?.[1] ?? point.y) - point.y;
      const outX = (point.out?.[0] ?? point.x) - point.x;
      const outY = (point.out?.[1] ?? point.y) - point.y;
      this.add(
        "CubicDetachedVertex",
        {
          vertexX: point.x,
          vertexY: point.y,
          inRotation: Math.atan2(inY, inX),
          inDistance: Math.hypot(inX, inY),
          outRotation: Math.atan2(outY, outX),
          outDistance: Math.hypot(outX, outY),
        },
        path,
      );
    }
    return path;
  }

  fill(shape: RivObject, color: Paint) {
    const fill = this.add("Fill", { isVisible: true }, shape);
    this.paint(fill, color);
    return fill;
  }

  stroke(shape: RivObject, color: Paint, thickness: number, trim?: { end?: number; offset?: number; start?: number }) {
    const stroke = this.add(
      "Stroke",
      { isVisible: true, thickness, cap: 1, join: 1, transformAffectsStroke: true },
      shape,
    );
    this.paint(stroke, color);
    const trimPath = trim
      ? this.add(
          "TrimPath",
          { trimStart: trim.start ?? 0, trimEnd: trim.end ?? 1, trimOffset: trim.offset ?? 0, trimMode: 1 },
          stroke,
        )
      : undefined;
    return { stroke, trim: trimPath };
  }

  gradient(
    shape: RivObject,
    from: readonly [number, number],
    to: readonly [number, number],
    stops: readonly (readonly [position: number, color: number])[],
  ) {
    const fill = this.add("Fill", { isVisible: true }, shape);
    const gradient = this.add(
      "LinearGradient",
      {
        gradientStartX: from[0],
        gradientStartY: from[1],
        gradientEndX: to[0],
        gradientEndY: to[1],
        gradientOpacity: 1,
      },
      fill,
    );
    for (const [position, color] of stops)
      this.add("GradientStop", { stopPosition: position, stopColor: color }, gradient);
    return fill;
  }

  private paint(owner: RivObject, color: Paint) {
    const solid = this.add("SolidColor", { colorValue: typeof color === "number" ? color : color.value }, owner);
    if (typeof color !== "number") solid.binds.push({ key: properties.colorValue[0], path: [0, color.index] });
  }

  animate(name: string, duration: number, loop: Animation["loop"], tracks: Track[]) {
    this.animations.push({ name, duration, loop, tracks });
    return name;
  }

  play(animation: string, next?: string) {
    this.states.push({ animation, next });
  }

  on(trigger: Trigger, to: string, from?: string) {
    this.triggers.push({ trigger, to, from });
  }
}

export type Trigger = { name: string };
export type Paint = number | { index: number; value: number };

function transform({
  x = 0,
  y = 0,
  rotation = 0,
  scale = 1,
  opacity = 1,
}: {
  opacity?: number;
  rotation?: number;
  scale?: number;
  x?: number;
  y?: number;
}): Properties {
  return { x, y, rotation, scaleX: scale, scaleY: scale, opacity };
}

export class RivFile {
  readonly artboards: Artboard[] = [];
  readonly colors: { name: string; value: number }[] = [];
  readonly triggers: Trigger[] = [];

  trigger(name: string): Trigger {
    const trigger = { name };
    this.triggers.push(trigger);
    return trigger;
  }

  color(name: string, value: number): Paint {
    this.colors.push({ name, value });
    return { index: this.colors.length - 1, value };
  }

  artboard(name: string, width: number, height: number) {
    const artboard = new Artboard(name, width, height);
    this.artboards.push(artboard);
    return artboard;
  }

  export() {
    const out = new Writer();
    out.bytes([0x52, 0x49, 0x56, 0x45]);
    out.varuint(7);
    out.varuint(0);
    out.varuint(0);
    const used = Object.values(properties);
    for (const [key] of used) out.varuint(key);
    out.varuint(0);
    for (let index = 0; index < used.length; index += 4) {
      let packed = 0;
      for (const [offset, [, field]] of used.slice(index, index + 4).entries()) {
        const id = field === "string" || field === "bytes" ? 1 : field === "double" ? 2 : field === "color" ? 3 : 0;
        packed |= id << (offset * 2);
      }
      out.uint32(packed >>> 0);
    }
    write(out, "Backboard", {});
    const bound = this.colors.length + this.triggers.length > 0;
    if (bound) {
      write(out, "ViewModel", { vmName: "Theme" });
      for (const { name } of this.colors) write(out, "ViewModelPropertyColor", { vmName: name });
      for (const { name } of this.triggers) write(out, "ViewModelPropertyTrigger", { vmName: name });
      write(out, "ViewModelInstance", { name: "Default", viewModelInstanceViewModelId: 0 });
      for (const [index, { value }] of this.colors.entries())
        write(out, "ViewModelInstanceColor", { viewModelPropertyId: index, colorPropertyValue: value });
      for (const index of this.triggers.keys())
        write(out, "ViewModelInstanceTrigger", { viewModelPropertyId: this.colors.length + index });
    }
    const property = (trigger: Trigger) => this.colors.length + this.triggers.indexOf(trigger);
    for (const artboard of this.artboards) serialize(out, artboard, bound, property);
    return out.finish();
  }
}

function serialize(out: Writer, artboard: Artboard, bound: boolean, property: (trigger: Trigger) => number) {
  const interpolators = new Map<string, RivObject>();
  for (const { tracks } of artboard.animations) {
    for (const { keys } of tracks) {
      for (const key of keys) {
        const curve = key[2];
        if (!curve || typeof curve === "string") continue;
        const id = curve.join(",");
        if (!interpolators.has(id))
          interpolators.set(
            id,
            new RivObject("CubicEaseInterpolator", { x1: curve[0], y1: curve[1], x2: curve[2], y2: curve[3] }),
          );
      }
    }
  }
  artboard.root.slot = 0;
  const children = Map.groupBy(artboard.objects, ({ parent }) => parent);
  const ordered: RivObject[] = [];
  const visit = (parent: RivObject) => {
    const list = children.get(parent) ?? [];
    const drawables = list.filter(({ type }) => type === "Node" || type === "Shape").toReversed();
    for (const child of [...list.filter((object) => !drawables.includes(object)), ...drawables]) {
      ordered.push(child);
      visit(child);
    }
  };
  visit(artboard.root);
  const slotted = [...ordered, ...interpolators.values()];
  for (const [index, object] of slotted.entries()) object.slot = index + 1;
  write(out, "Artboard", {
    ...artboard.root.props,
    ...(artboard.states.length > 0 ? { defaultStateMachineId: 0 } : {}),
    ...(bound ? { artboardViewModelId: 0 } : {}),
  });
  for (const object of slotted) {
    write(out, object.type, { ...object.props, ...(object.parent ? { parentId: object.parent.slot } : {}) });
    for (const bind of object.binds)
      write(out, "DataBindContext", { bindPropertyKey: bind.key, bindFlags: 0, sourcePathIds: bind.path });
  }
  for (const animation of artboard.animations) {
    write(out, "LinearAnimation", {
      animationName: animation.name,
      fps: 60,
      duration: animation.duration,
      speed: 1,
      loopValue: { oneShot: 0, loop: 1, pingPong: 2 }[animation.loop],
    });
    const byObject = Map.groupBy(animation.tracks, ({ object }) => object);
    for (const [object, tracks] of byObject) {
      write(out, "KeyedObject", { objectId: object.slot });
      for (const track of tracks) {
        write(out, "KeyedProperty", { propertyKey: animatable[track.property] });
        for (const [frame, value, curve = "linear"] of track.keys) {
          const cubic = typeof curve !== "string";
          write(out, "KeyFrameDouble", {
            frame,
            value,
            interpolationType: curve === "hold" ? 0 : cubic ? 2 : 1,
            ...(cubic ? { interpolatorId: interpolators.get(curve.join(","))?.slot ?? 0 } : {}),
          });
        }
      }
    }
  }
  if (artboard.states.length === 0) return;
  write(out, "StateMachine", { animationName: "State Machine 1" });
  write(out, "StateMachineLayer", { layerName: "Layer 1" });
  const names = artboard.animations.map(({ name }) => name);
  const target = (animation: string) => artboard.states.findIndex((state) => state.animation === animation) + 3;
  const transitions = (from?: string) => {
    for (const { trigger, to } of artboard.triggers.filter((transition) => transition.from === from)) {
      write(out, "StateTransition", { stateToId: target(to) });
      write(out, "TransitionViewModelCondition", {});
      write(out, "BindablePropertyTrigger", {});
      write(out, "DataBindContext", { bindPropertyKey: 686, bindFlags: 0, sourcePathIds: [0, property(trigger)] });
      write(out, "TransitionPropertyViewModelComparator", {});
      write(out, "TransitionValueTriggerComparator", {});
    }
  };
  write(out, "EntryState", {});
  write(out, "StateTransition", { stateToId: 3 });
  write(out, "AnyState", {});
  transitions();
  write(out, "ExitState", {});
  for (const state of artboard.states) {
    write(out, "AnimationState", { animationId: names.indexOf(state.animation) });
    if (state.next)
      write(out, "StateTransition", { stateToId: target(state.next), transitionFlags: 12, exitTime: 100 });
    transitions(state.animation);
  }
}

function write(out: Writer, type: keyof typeof types, properties_: Properties) {
  out.varuint(types[type]);
  for (const [name, value] of Object.entries(properties_) as [Property, Value][]) {
    const [key, field] = properties[name];
    out.varuint(key);
    switch (field) {
      case "double":
        out.float32(value as number);
        break;
      case "color":
        out.uint32((value as number) >>> 0);
        break;
      case "bool":
        out.bytes([value ? 1 : 0]);
        break;
      case "string": {
        const bytes = new TextEncoder().encode(value as string);
        out.varuint(bytes.length);
        out.bytes(bytes);
        break;
      }
      case "bytes": {
        const inner = new Writer();
        for (const id of value as number[]) inner.varuint(id);
        const bytes = inner.finish();
        out.varuint(bytes.length);
        out.bytes(bytes);
        break;
      }
      default:
        out.varuint(value as number);
    }
  }
  out.varuint(0);
}

class Writer {
  private chunks: number[] = [];
  bytes(values: Iterable<number>) {
    for (const value of values) this.chunks.push(value);
  }
  varuint(value: number) {
    let rest = value;
    do {
      let byte = rest & 0x7f;
      rest = Math.floor(rest / 128);
      if (rest > 0) byte |= 0x80;
      this.chunks.push(byte);
    } while (rest > 0);
  }
  uint32(value: number) {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, value, true);
    this.bytes(new Uint8Array(view.buffer));
  }
  float32(value: number) {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    this.bytes(new Uint8Array(view.buffer));
  }
  finish() {
    return Uint8Array.from(this.chunks);
  }
}

export function argb(hex: string, alpha = 1) {
  return ((Math.round(alpha * 255) << 24) | Number.parseInt(hex.replace("#", ""), 16)) >>> 0;
}
