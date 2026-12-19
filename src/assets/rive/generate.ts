import { readFileSync, writeFileSync } from "node:fs";

import { argb, ease, RivFile } from "./riv.ts";
import contours from "./svg.ts";

import type { Artboard, Ease, Paint } from "./riv.ts";

const TAU = Math.PI * 2;
const C = 60;

type Shape = ReturnType<Artboard["shape"]>;

function scale(object: Shape, keys: readonly (readonly [number, number, Ease?])[]) {
  return [
    { object, property: "scaleX" as const, keys },
    { object, property: "scaleY" as const, keys },
  ];
}

function pop(object: Shape, start: number, end: number, curve: Ease = ease.back) {
  return scale(object, [
    [start, 0, curve],
    [end, 1],
  ]);
}

function badge(ab: Artboard, soft: Paint, parent?: Shape) {
  const shape = ab.shape({ x: C, y: C, scale: 0 }, parent);
  ab.rectangle(shape, 100, 100, 15);
  ab.fill(shape, soft);
  return shape;
}

function line(
  ab: Artboard,
  parent: Shape | undefined,
  points: readonly (readonly [number, number, number?])[],
  color: Paint,
  thickness: number,
  at: { rotation?: number; x?: number; y?: number } = {},
  closed = false,
) {
  const shape = ab.shape({ x: at.x ?? C, y: at.y ?? C, rotation: at.rotation }, parent);
  ab.path(shape, points, closed);
  const { trim } = ab.stroke(shape, color, thickness, { end: 0 });
  return { shape, trim: trim! };
}

function success() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#12A594"));
  const soft = file.color("soft", argb("#12A594", 0.14));
  const ab = file.artboard("Success", 120, 120);
  const ripple = ab.shape({ x: C, y: C, opacity: 0 });
  ab.rectangle(ripple, 100, 100, 15);
  ab.stroke(ripple, accent, 2.5);
  const background = badge(ab, soft);
  const check = line(
    ab,
    undefined,
    [
      [-17, 1],
      [-5, 13],
      [18, -11],
    ],
    accent,
    7,
  );
  const sparkles = Array.from({ length: 8 }, (_, index) => {
    const angle = (index / 8) * TAU - TAU / 4;
    const dot = ab.shape({ x: C + Math.cos(angle) * 40, y: C + Math.sin(angle) * 40, scale: 0 });
    ab.ellipse(dot, index % 2 ? 4 : 6);
    ab.fill(dot, accent);
    return { dot, angle, delay: (index % 2) * 4 };
  });
  ab.play(
    ab.animate("intro", 72, "oneShot", [
      ...pop(background, 0, 24),
      {
        object: check.trim,
        property: "trimEnd",
        keys: [
          [0, 0],
          [12, 0, ease.out],
          [34, 1],
        ],
      },
      ...scale(ripple, [
        [18, 1, ease.out],
        [56, 1.14],
      ]),
      {
        object: ripple,
        property: "opacity",
        keys: [
          [0, 0, "hold"],
          [18, 0.7, ease.out],
          [56, 0],
        ],
      },
      ...sparkles.flatMap(({ dot, angle, delay }) => [
        {
          object: dot,
          property: "x" as const,
          keys: [
            [22 + delay, C + Math.cos(angle) * 40, ease.out],
            [56 + delay, C + Math.cos(angle) * 56],
          ] as const,
        },
        {
          object: dot,
          property: "y" as const,
          keys: [
            [22 + delay, C + Math.sin(angle) * 40, ease.out],
            [56 + delay, C + Math.sin(angle) * 56],
          ] as const,
        },
        ...scale(dot, [
          [22 + delay, 0, ease.out],
          [34 + delay, 1, ease.in],
          [60 + delay, 0],
        ] as const),
      ]),
    ]),
  );
  return file;
}

function failure() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#E5484D"));
  const soft = file.color("soft", argb("#E5484D", 0.14));
  const ab = file.artboard("Failure", 120, 120);
  const background = badge(ab, soft);
  const group = ab.node({ x: C, y: C });
  const first = line(
    ab,
    group,
    [
      [-13, -13],
      [13, 13],
    ],
    accent,
    7,
    { x: 0, y: 0 },
  );
  const second = line(
    ab,
    group,
    [
      [13, -13],
      [-13, 13],
    ],
    accent,
    7,
    { x: 0, y: 0 },
  );
  ab.play(
    ab.animate("intro", 66, "oneShot", [
      ...pop(background, 0, 24),
      {
        object: first.trim,
        property: "trimEnd",
        keys: [
          [0, 0],
          [12, 0, ease.out],
          [26, 1],
        ],
      },
      {
        object: second.trim,
        property: "trimEnd",
        keys: [
          [0, 0],
          [20, 0, ease.out],
          [34, 1],
        ],
      },
      {
        object: group,
        property: "x",
        keys: [
          [36, C, ease.inOut],
          [42, C - 6, ease.inOut],
          [48, C + 5, ease.inOut],
          [54, C - 3, ease.inOut],
          [60, C + 1, ease.inOut],
          [66, C],
        ],
      },
    ]),
  );
  return file;
}

function spinner() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#2E6BF2"));
  const soft = file.color("soft", argb("#2E6BF2", 0.14));
  const ab = file.artboard("Spinner", 120, 120);
  const track = ab.shape({ x: C, y: C });
  ab.ellipse(track, 76);
  ab.stroke(track, soft, 9);
  const arc = ab.shape({ x: C, y: C });
  ab.ellipse(arc, 76);
  const { trim } = ab.stroke(arc, accent, 9, { start: 0, end: 0.02 });
  ab.play(
    ab.animate("loop", 96, "loop", [
      {
        object: arc,
        property: "rotation",
        keys: [
          [0, 0],
          [96, TAU * 1.25],
        ],
      },
      {
        object: trim!,
        property: "trimEnd",
        keys: [
          [0, 0.02, ease.inOut],
          [48, 0.72],
          [96, 0.77],
        ],
      },
      {
        object: trim!,
        property: "trimStart",
        keys: [
          [0, 0],
          [48, 0, ease.inOut],
          [96, 0.75],
        ],
      },
    ]),
  );
  return file;
}

function pending() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#2E6BF2"));
  const soft = file.color("soft", argb("#2E6BF2", 0.14));
  const ab = file.artboard("Pending", 120, 120);
  const background = badge(ab, soft);
  const face = ab.shape({ x: C, y: C, scale: 0 });
  ab.ellipse(face, 50);
  ab.stroke(face, accent, 6);
  const minute = line(
    ab,
    undefined,
    [
      [0, 0],
      [0, -15],
    ],
    accent,
    6,
  );
  const hour = line(
    ab,
    undefined,
    [
      [0, 0],
      [10, 0],
    ],
    accent,
    6,
  );
  const intro = ab.animate("intro", 36, "oneShot", [
    ...pop(background, 0, 24),
    ...pop(face, 6, 28),
    {
      object: minute.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [18, 0, ease.out],
        [32, 1],
      ],
    },
    {
      object: hour.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [22, 0, ease.out],
        [36, 1],
      ],
    },
  ]);
  const loop = ab.animate("loop", 180, "loop", [
    ...pop(background, 0, 0),
    ...pop(face, 0, 0),
    { object: minute.trim, property: "trimEnd", keys: [[0, 1]] },
    { object: hour.trim, property: "trimEnd", keys: [[0, 1]] },
    {
      object: minute.shape,
      property: "rotation",
      keys: [
        [0, 0],
        [180, TAU],
      ],
    },
    {
      object: hour.shape,
      property: "rotation",
      keys: [
        [0, 0],
        [180, TAU / 12],
      ],
    },
  ]);
  ab.play(intro, loop);
  ab.play(loop);
  return file;
}

function arrow(ab: Artboard, parent: Shape, color: Paint, up: boolean) {
  const sign = up ? -1 : 1;
  const shaft = line(
    ab,
    parent,
    [
      [0, -12 * sign],
      [0, 12 * sign],
    ],
    color,
    6,
    { x: 0, y: 0 },
  );
  const head = line(
    ab,
    parent,
    [
      [-10, 2 * sign],
      [0, 12 * sign],
      [10, 2 * sign],
    ],
    color,
    6,
    { x: 0, y: 0 },
  );
  return [shaft.trim, head.trim];
}

function transfer(up: boolean) {
  const file = new RivFile();
  const accent = file.color("accent", argb(up ? "#E5484D" : "#12A594"));
  const soft = file.color("soft", argb(up ? "#E5484D" : "#12A594", 0.14));
  const ab = file.artboard(up ? "Sent" : "Received", 120, 120);
  const background = badge(ab, soft);
  const tray = line(
    ab,
    undefined,
    [
      [-20, 8],
      [-20, 20],
      [20, 20],
      [20, 8],
    ],
    accent,
    6,
    { y: C + 2 },
  );
  const mover = ab.node({ x: C, y: C - 8 });
  const trims = arrow(ab, mover, accent, up);
  const intro = ab.animate("intro", 34, "oneShot", [
    ...pop(background, 0, 24),
    {
      object: tray.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [10, 0, ease.out],
        [30, 1],
      ],
    },
    ...trims.map((object, index) => ({
      object,
      property: "trimEnd" as const,
      keys: [
        [0, 0],
        [14 + index * 6, 0, ease.out],
        [30 + index * 4, 1],
      ] as const,
    })),
  ]);
  const from = up ? C - 8 : C - 30;
  const to = up ? C - 34 : C - 8;
  const loop = ab.animate("loop", 120, "loop", [
    ...pop(background, 0, 0),
    { object: tray.trim, property: "trimEnd", keys: [[0, 1]] },
    ...trims.map((object) => ({ object, property: "trimEnd" as const, keys: [[0, 1]] as const })),
    up
      ? {
          object: mover,
          property: "y",
          keys: [
            [0, C - 8],
            [40, C - 8, ease.in],
            [70, to],
            [71, C + 4, ease.out],
            [100, C - 8],
          ],
        }
      : {
          object: mover,
          property: "y",
          keys: [
            [0, C - 8],
            [40, C - 8, ease.in],
            [60, C + 6],
            [61, from, ease.out],
            [96, C - 8],
          ],
        },
    {
      object: mover,
      property: "opacity",
      keys: up
        ? [
            [0, 1],
            [50, 1],
            [70, 0],
            [71, 0],
            [100, 1],
          ]
        : [
            [0, 1],
            [44, 1],
            [60, 0],
            [61, 0],
            [90, 1],
          ],
    },
    {
      object: tray.shape,
      property: "scaleY",
      keys: up
        ? [[0, 1]]
        : [
            [0, 1],
            [56, 1, ease.out],
            [62, 0.82, ease.back],
            [76, 1],
          ],
    },
  ]);
  ab.play(intro, loop);
  ab.play(loop);
  return file;
}

function warning() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#F5A524"));
  const soft = file.color("soft", argb("#F5A524", 0.16));
  const ab = file.artboard("Warning", 120, 120);
  const background = badge(ab, soft);
  const group = ab.node({ x: C, y: C + 2 });
  const triangle = line(
    ab,
    group,
    [
      [0, -25, 5],
      [27, 21, 5],
      [-27, 21, 5],
    ],
    accent,
    6,
    { x: 0, y: 0 },
    true,
  );
  const bar = line(
    ab,
    group,
    [
      [0, -9],
      [0, 4],
    ],
    accent,
    6,
    { x: 0, y: 0 },
  );
  const dot = ab.shape({ x: 0, y: 13, scale: 0 }, group);
  ab.ellipse(dot, 7);
  ab.fill(dot, accent);
  const intro = ab.animate("intro", 40, "oneShot", [
    ...pop(background, 0, 24),
    {
      object: triangle.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [8, 0, ease.out],
        [34, 1],
      ],
    },
    {
      object: bar.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [24, 0, ease.out],
        [34, 1],
      ],
    },
    ...pop(dot, 30, 40),
  ]);
  const loop = ab.animate("loop", 100, "loop", [
    ...pop(background, 0, 0),
    ...pop(dot, 0, 0),
    { object: triangle.trim, property: "trimEnd", keys: [[0, 1]] },
    { object: bar.trim, property: "trimEnd", keys: [[0, 1]] },
    {
      object: group,
      property: "rotation",
      keys: [
        [0, 0],
        [50, 0, ease.inOut],
        [56, -0.12, ease.inOut],
        [62, 0.1, ease.inOut],
        [68, -0.06, ease.inOut],
        [74, 0],
      ],
    },
  ]);
  ab.play(intro, loop);
  ab.play(loop);
  return file;
}

function empty() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#2E6BF2"));
  const soft = file.color("soft", argb("#2E6BF2", 0.12));
  const ab = file.artboard("Empty", 120, 120);
  const shadow = ab.shape({ x: C, y: 104 });
  ab.ellipse(shadow, 44, 6);
  ab.fill(shadow, soft);
  const sheet = ab.node({ x: C, y: C - 2 });
  const paper = ab.shape({ x: 0, y: 0 }, sheet);
  ab.path(
    paper,
    [
      [-24, -32, 7],
      [24, -32, 7],
      [24, 32, 7],
      [-24, 32, 7],
    ],
    true,
  );
  ab.fill(paper, soft);
  ab.stroke(paper, accent, 4);
  const rows = [-14, -2, 10].map((y, index) =>
    line(
      ab,
      sheet,
      [
        [-12, 0],
        [index === 2 ? 2 : 12, 0],
      ],
      accent,
      4,
      { x: 0, y },
    ),
  );
  const sparkles = (
    [
      [-38, -26, 0],
      [36, -14, 30],
      [30, 30, 60],
    ] as const
  ).map(([x, y, delay]) => {
    const star = ab.shape({ x: C + x, y: C + y, scale: 0 });
    ab.path(
      star,
      [
        [0, -6],
        [1.5, -1.5],
        [6, 0],
        [1.5, 1.5],
        [0, 6],
        [-1.5, 1.5],
        [-6, 0],
        [-1.5, -1.5],
      ],
      true,
    );
    ab.fill(star, accent);
    return { star, delay };
  });
  ab.play(
    ab.animate("loop", 180, "loop", [
      {
        object: sheet,
        property: "y",
        keys: [
          [0, C - 2, ease.inOut],
          [90, C - 9, ease.inOut],
          [180, C - 2],
        ],
      },
      {
        object: shadow,
        property: "scaleX",
        keys: [
          [0, 1, ease.inOut],
          [90, 0.78, ease.inOut],
          [180, 1],
        ],
      },
      ...rows.map(({ trim }, index) => ({
        object: trim,
        property: "trimEnd" as const,
        keys: [
          [0, 0],
          [10 + index * 10, 0, ease.out],
          [40 + index * 10, 1],
          [150, 1, ease.in],
          [176, 0],
        ] as const,
      })),
      ...sparkles.flatMap(({ star, delay }) => [
        ...scale(star, [
          [delay, 0, ease.out],
          [delay + 20, 1, ease.in],
          [delay + 44, 0],
        ] as const),
        {
          object: star,
          property: "rotation" as const,
          keys: [
            [delay, 0],
            [delay + 44, Math.PI / 2],
          ] as const,
        },
      ]),
    ]),
  );
  return file;
}

function confetti() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#12A594"));
  const palette: Paint[] = [
    accent,
    argb("#2E6BF2"),
    argb("#F5A524"),
    argb("#E5484D"),
    argb("#8E4EC6"),
    argb("#3DD68C"),
  ];
  const ab = file.artboard("Confetti", 360, 360);
  let seed = 7;
  const random = () => {
    seed = (seed * 16_807) % 2_147_483_647;
    return (seed - 1) / 2_147_483_646;
  };
  const tracks = Array.from({ length: 56 }, (_, index) => {
    const angle = -Math.PI / 2 + (random() - 0.5) * Math.PI * 0.95;
    const speed = 90 + random() * 110;
    const x0 = 180 + (random() - 0.5) * 30;
    const y0 = 190;
    const apexX = x0 + Math.cos(angle) * speed * 0.7;
    const apexY = y0 + Math.sin(angle) * speed;
    const endX = apexX + Math.cos(angle) * speed * 0.35 + (random() - 0.5) * 40;
    const endY = apexY + 220 + random() * 140;
    const piece = ab.shape({ x: x0, y: y0, rotation: random() * TAU, scale: 0 });
    if (index % 3 === 0) ab.ellipse(piece, 7);
    else ab.rectangle(piece, 6, 12);
    ab.fill(piece, palette[index % palette.length]!);
    const delay = Math.floor(random() * 6);
    const apex = 22 + Math.floor(random() * 10);
    const end = 70 + Math.floor(random() * 26);
    return [
      {
        object: piece,
        property: "x" as const,
        keys: [
          [delay, x0, ease.out],
          [apex, apexX, ease.soft],
          [end, endX],
        ] as const,
      },
      {
        object: piece,
        property: "y" as const,
        keys: [
          [delay, y0, ease.out],
          [apex, apexY, [0.33, 0, 0.67, 0.33]],
          [end, endY],
        ] as const,
      },
      {
        object: piece,
        property: "rotation" as const,
        keys: [
          [delay, 0],
          [end, (random() - 0.5) * TAU * 4],
        ] as const,
      },
      {
        object: piece,
        property: "scaleX" as const,
        keys: [
          [delay, 0, ease.out],
          [delay + 8, 1],
          [end - 30, 1, ease.inOut],
          [end, 0.2],
        ] as const,
      },
      {
        object: piece,
        property: "scaleY" as const,
        keys: [
          [delay, 0, ease.out],
          [delay + 8, 1],
          [end, 1],
        ] as const,
      },
      {
        object: piece,
        property: "opacity" as const,
        keys: [
          [delay, 1],
          [end - 24, 1],
          [end, 0],
        ] as const,
      },
    ];
  });
  ab.play(ab.animate("burst", 100, "oneShot", tracks.flat()));
  return file;
}

function freeze() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#FFFFFF"));
  const ab = file.artboard("Freeze", 120, 120);
  const flake = ab.node({ x: C, y: C });
  const arms = Array.from({ length: 6 }, (_, index) => {
    const arm = ab.shape({ x: 0, y: 0, rotation: (index / 6) * TAU }, flake);
    ab.path(arm, [
      [0, 0],
      [0, -34],
    ]);
    const stem = ab.stroke(arm, accent, 5, { end: 0 });
    const twig = ab.shape({ x: 0, y: 0 }, arm);
    ab.path(twig, [
      [-9, -30],
      [0, -21],
      [9, -30],
    ]);
    const branch = ab.stroke(twig, accent, 5, { end: 0 });
    return [stem.trim!, branch.trim!] as const;
  });
  const intro = ab.animate("intro", 48, "oneShot", [
    ...arms.flatMap(([stem, branch], index) => [
      {
        object: stem,
        property: "trimEnd" as const,
        keys: [
          [0, 0],
          [index * 3, 0, ease.out],
          [index * 3 + 22, 1],
        ] as const,
      },
      {
        object: branch,
        property: "trimEnd" as const,
        keys: [
          [0, 0],
          [index * 3 + 14, 0, ease.out],
          [index * 3 + 30, 1],
        ] as const,
      },
    ]),
    {
      object: flake,
      property: "rotation",
      keys: [
        [0, -0.6, ease.out],
        [48, 0],
      ],
    },
  ]);
  const loop = ab.animate("loop", 720, "loop", [
    ...arms.flatMap(([stem, branch]) => [
      { object: stem, property: "trimEnd" as const, keys: [[0, 1]] as const },
      { object: branch, property: "trimEnd" as const, keys: [[0, 1]] as const },
    ]),
    {
      object: flake,
      property: "rotation",
      keys: [
        [0, 0],
        [720, TAU / 6],
      ],
    },
  ]);
  ab.play(intro, loop);
  ab.play(loop);
  return file;
}

function verify() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#2E6BF2"));
  const soft = file.color("soft", argb("#2E6BF2", 0.14));
  const ab = file.artboard("Verify", 120, 120);
  const background = badge(ab, soft);
  const card = line(
    ab,
    undefined,
    [
      [-30, -20, 6],
      [30, -20, 6],
      [30, 20, 6],
      [-30, 20, 6],
    ],
    accent,
    5,
    {},
    true,
  );
  const head = ab.shape({ x: C - 14, y: C - 4, scale: 0 });
  ab.ellipse(head, 12);
  ab.fill(head, accent);
  const body = line(
    ab,
    undefined,
    [
      [-9, 0],
      [9, 0],
    ],
    accent,
    5,
    { x: C - 14, y: C + 9 },
  );
  const rows = [-6, 4].map((y, index) =>
    line(
      ab,
      undefined,
      [
        [0, 0],
        [index ? 10 : 16, 0],
      ],
      accent,
      5,
      { x: C + 4, y: C + y },
    ),
  );
  const scan = ab.shape({ x: C, y: C - 24, opacity: 0 });
  ab.path(scan, [
    [-34, 0],
    [34, 0],
  ]);
  ab.stroke(scan, accent, 3);
  const steady = [
    ...pop(background, 0, 0),
    ...pop(head, 0, 0),
    { object: card.trim, property: "trimEnd" as const, keys: [[0, 1]] as const },
    { object: body.trim, property: "trimEnd" as const, keys: [[0, 1]] as const },
    ...rows.map(({ trim }) => ({ object: trim, property: "trimEnd" as const, keys: [[0, 1]] as const })),
  ];
  const intro = ab.animate("intro", 40, "oneShot", [
    ...pop(background, 0, 24),
    {
      object: card.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [6, 0, ease.out],
        [30, 1],
      ],
    },
    ...pop(head, 20, 32),
    {
      object: body.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [24, 0, ease.out],
        [36, 1],
      ],
    },
    ...rows.map(({ trim }, index) => ({
      object: trim,
      property: "trimEnd" as const,
      keys: [
        [0, 0],
        [26 + index * 4, 0, ease.out],
        [38 + index * 4, 1],
      ] as const,
    })),
  ]);
  const loop = ab.animate("loop", 110, "loop", [
    ...steady,
    {
      object: scan,
      property: "y",
      keys: [
        [0, C - 22, ease.inOut],
        [55, C + 22, ease.inOut],
        [110, C - 22],
      ],
    },
    {
      object: scan,
      property: "opacity",
      keys: [
        [0, 0.9],
        [110, 0.9],
      ],
    },
  ]);
  ab.play(intro, loop);
  ab.play(loop);
  return file;
}

function passkey() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#2E6BF2"));
  const soft = file.color("soft", argb("#2E6BF2", 0.14));
  const ab = file.artboard("Passkey", 120, 120);
  const background = badge(ab, soft);
  const frame = ab.node({ x: C, y: C });
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([sx, sy]) =>
    line(
      ab,
      frame,
      [
        [sx! * 28, sy! * 14],
        [sx! * 28, sy! * 28, 8],
        [sx! * 14, sy! * 28],
      ],
      accent,
      5,
      { x: 0, y: 0 },
    ),
  );
  const eyes = [-9, 9].map((x) =>
    line(
      ab,
      undefined,
      [
        [0, -3],
        [0, 3],
      ],
      accent,
      5,
      { x: C + x, y: C - 6 },
    ),
  );
  const nose = line(
    ab,
    undefined,
    [
      [1, -5],
      [1, 4],
      [-2, 4],
    ],
    accent,
    4,
    { x: C, y: C + 2 },
  );
  const smile = ab.shape({ x: C, y: C + 12 });
  ab.curve(smile, [
    { x: -10, y: -1, out: [-5, 5] },
    { x: 10, y: -1, in: [5, 5] },
  ]);
  const smileTrim = ab.stroke(smile, accent, 4, { end: 0 }).trim!;
  const features = [...eyes.map(({ trim }) => trim), nose.trim, smileTrim];
  const intro = ab.animate("intro", 44, "oneShot", [
    ...pop(background, 0, 24),
    ...corners.map(({ trim }, index) => ({
      object: trim,
      property: "trimEnd" as const,
      keys: [
        [0, 0],
        [6 + index * 3, 0, ease.out],
        [24 + index * 3, 1],
      ] as const,
    })),
    ...features.map((object, index) => ({
      object,
      property: "trimEnd" as const,
      keys: [
        [0, 0],
        [22 + index * 4, 0, ease.out],
        [36 + index * 4, 1],
      ] as const,
    })),
  ]);
  const loop = ab.animate("loop", 120, "loop", [
    ...pop(background, 0, 0),
    ...corners.map(({ trim }) => ({ object: trim, property: "trimEnd" as const, keys: [[0, 1]] as const })),
    ...features.map((object) => ({ object, property: "trimEnd" as const, keys: [[0, 1]] as const })),
    ...scale(frame, [
      [0, 1, ease.inOut],
      [60, 0.9, ease.inOut],
      [120, 1],
    ]),
    ...eyes.map(({ shape }) => ({
      object: shape,
      property: "scaleY" as const,
      keys: [
        [0, 1],
        [84, 1, ease.inOut],
        [90, 0.1, ease.inOut],
        [96, 1],
      ] as const,
    })),
  ]);
  ab.play(intro, loop);
  ab.play(loop);
  return file;
}

function status() {
  const file = new RivFile();
  const info = file.color("info", argb("#2E6BF2"));
  const infoSoft = file.color("infoSoft", argb("#2E6BF2", 0.14));
  const good = file.color("success", argb("#12A594"));
  const goodSoft = file.color("successSoft", argb("#12A594", 0.14));
  const bad = file.color("error", argb("#E5484D"));
  const badSoft = file.color("errorSoft", argb("#E5484D", 0.14));
  const toSuccess = file.trigger("succeed");
  const toFailure = file.trigger("fail");
  const toPending = file.trigger("wait");
  const ab = file.artboard("Status", 120, 120);
  const waiting = ab.node({});
  const waitingBadge = badge(ab, infoSoft, waiting);
  const arc = ab.shape({ x: C, y: C }, waiting);
  ab.ellipse(arc, 46);
  const { trim: arcTrim } = ab.stroke(arc, info, 6, { start: 0, end: 0.02 });
  const done = ab.node({ opacity: 0 });
  const doneBadge = badge(ab, goodSoft, done);
  const check = line(
    ab,
    done,
    [
      [-17, 1],
      [-5, 13],
      [18, -11],
    ],
    good,
    6,
  );
  const failed = ab.node({ opacity: 0 });
  const failedBadge = badge(ab, badSoft, failed);
  const cross = ab.node({ x: C, y: C }, failed);
  const first = line(
    ab,
    cross,
    [
      [-13, -13],
      [13, 13],
    ],
    bad,
    6,
    { x: 0, y: 0 },
  );
  const second = line(
    ab,
    cross,
    [
      [13, -13],
      [-13, 13],
    ],
    bad,
    6,
    { x: 0, y: 0 },
  );
  const show = (visible: Shape, other: Shape, end: number) => [
    {
      object: visible,
      property: "opacity" as const,
      keys: [
        [0, 0, ease.out],
        [end, 1],
      ] as const,
    },
    {
      object: waiting,
      property: "opacity" as const,
      keys: [
        [0, 1, ease.out],
        [end, 0],
      ] as const,
    },
    { object: other, property: "opacity" as const, keys: [[0, 0]] as const },
  ];
  const wait = ab.animate("wait", 96, "loop", [
    { object: waiting, property: "opacity", keys: [[0, 1]] },
    { object: done, property: "opacity", keys: [[0, 0]] },
    { object: failed, property: "opacity", keys: [[0, 0]] },
    ...pop(waitingBadge, 0, 0),
    {
      object: arc,
      property: "rotation",
      keys: [
        [0, 0],
        [96, TAU * 1.25],
      ],
    },
    {
      object: arcTrim!,
      property: "trimEnd",
      keys: [
        [0, 0.02, ease.inOut],
        [48, 0.72],
        [96, 0.77],
      ],
    },
    {
      object: arcTrim!,
      property: "trimStart",
      keys: [
        [0, 0],
        [48, 0, ease.inOut],
        [96, 0.75],
      ],
    },
  ]);
  const succeed = ab.animate("succeed", 40, "oneShot", [
    ...show(done, failed, 10),
    ...scale(doneBadge, [
      [0, 0.82, ease.back],
      [24, 1],
    ]),
    {
      object: check.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [8, 0, ease.out],
        [32, 1],
      ],
    },
  ]);
  const fail = ab.animate("fail", 60, "oneShot", [
    ...show(failed, done, 10),
    ...scale(failedBadge, [
      [0, 0.82, ease.back],
      [24, 1],
    ]),
    {
      object: first.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [8, 0, ease.out],
        [22, 1],
      ],
    },
    {
      object: second.trim,
      property: "trimEnd",
      keys: [
        [0, 0],
        [16, 0, ease.out],
        [30, 1],
      ],
    },
    {
      object: cross,
      property: "x",
      keys: [
        [30, C, ease.inOut],
        [36, C - 6, ease.inOut],
        [42, C + 5, ease.inOut],
        [48, C - 3, ease.inOut],
        [54, C + 1, ease.inOut],
        [60, C],
      ],
    },
  ]);
  ab.play(wait);
  ab.play(succeed);
  ab.play(fail);
  ab.on(toSuccess, succeed);
  ab.on(toFailure, fail);
  ab.on(toPending, wait);
  return file;
}

function reveal() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#FFFFFF", 0.9));
  const ab = file.artboard("Reveal", 343, 216);
  const band = ab.shape({ x: -100, y: 108, rotation: 0.35 });
  ab.rectangle(band, 90, 520);
  ab.gradient(
    band,
    [-45, 0],
    [45, 0],
    [
      [0, argb("#FFFFFF", 0)],
      [0.5, argb("#FFFFFF", 0.4)],
      [1, argb("#FFFFFF", 0)],
    ],
  );
  const lock = ab.node({ x: 171.5, y: 108 });
  const body = ab.shape({ y: 8 }, lock);
  ab.rectangle(body, 34, 26, 6);
  ab.fill(body, accent);
  const shackle = line(
    ab,
    lock,
    [
      [-10, 0],
      [-10, -10, 0],
      [10, -10, 0],
      [10, 0],
    ],
    accent,
    5,
    { x: 0, y: -4 },
  );
  ab.play(
    ab.animate("loop", 90, "loop", [
      {
        object: shackle.trim,
        property: "trimEnd",
        keys: [[0, 1]],
      },
      {
        object: band,
        property: "x",
        keys: [
          [0, -100, ease.inOut],
          [70, 450],
          [90, 450],
        ],
      },
      ...scale(lock, [
        [0, 1, ease.inOut],
        [45, 1.12, ease.inOut],
        [90, 1],
      ]),
    ]),
  );
  return file;
}

function mode() {
  const file = new RivFile();
  const debit = file.color("debit", argb("#12A594"));
  const credit = file.color("credit", argb("#2E6BF2"));
  const ab = file.artboard("Mode", 160, 80);
  const track = ab.shape({ x: 80, y: 40 });
  ab.rectangle(track, 120, 52, 26);
  ab.fill(track, argb("#7F7F7F", 0.18));
  const left = ab.shape({ x: 54, y: 40 });
  ab.ellipse(left, 40);
  ab.fill(left, debit);
  const right = ab.shape({ x: 54, y: 40, opacity: 0 });
  ab.ellipse(right, 40);
  ab.fill(right, credit);
  const knob = (object: Shape) =>
    ({
      object,
      property: "x" as const,
      keys: [
        [0, 54, "hold"],
        [40, 54, ease.inOut],
        [70, 106, "hold"],
        [130, 106, ease.inOut],
        [160, 54, "hold"],
        [200, 54],
      ],
    }) as const;
  ab.play(
    ab.animate("loop", 200, "loop", [
      knob(left),
      knob(right),
      {
        object: right,
        property: "opacity",
        keys: [
          [0, 0, "hold"],
          [40, 0, ease.inOut],
          [70, 1, "hold"],
          [130, 1, ease.inOut],
          [160, 0, "hold"],
          [200, 0],
        ],
      },
    ]),
  );
  return file;
}

function scanner() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#FFFFFF"));
  const ab = file.artboard("Scanner", 240, 240);
  const frame = ab.node({ x: 120, y: 120 });
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([sx = 1, sy = 1]) =>
    line(
      ab,
      frame,
      [
        [sx * 100, sy * 64],
        [sx * 100, sy * 100, 18],
        [sx * 64, sy * 100],
      ],
      accent,
      6,
      { x: 0, y: 0 },
    ),
  );
  const beam = ab.shape({ x: 120, y: 40, opacity: 0 });
  ab.rectangle(beam, 176, 3, 1.5);
  ab.fill(beam, accent);
  ab.play(
    ab.animate("intro", 24, "oneShot", [
      ...corners.map(({ trim }) => ({
        object: trim,
        property: "trimEnd" as const,
        keys: [
          [0, 0, ease.out],
          [24, 1],
        ] as const,
      })),
    ]),
    ab.animate("loop", 150, "loop", [
      ...corners.map(({ trim }) => ({ object: trim, property: "trimEnd" as const, keys: [[0, 1]] as const })),
      ...scale(frame, [
        [0, 1, ease.inOut],
        [75, 0.95, ease.inOut],
        [150, 1],
      ]),
      {
        object: beam,
        property: "y",
        keys: [
          [0, 40, ease.inOut],
          [75, 200, ease.inOut],
          [150, 40],
        ],
      },
      {
        object: beam,
        property: "opacity",
        keys: [
          [0, 0.15, ease.inOut],
          [37, 0.75, ease.inOut],
          [75, 0.15, ease.inOut],
          [112, 0.75, ease.inOut],
          [150, 0.15],
        ],
      },
    ]),
  );
  return file;
}

function pay() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#12A594"));
  const deep = file.color("deep", argb("#008573"));
  const start = file.trigger("pay");
  const ab = file.artboard("Pay", 343, 64);
  const base = ab.shape({ x: 171.5, y: 32 });
  ab.rectangle(base, 343, 64, 8);
  ab.fill(base, accent);
  const bar = ab.shape({ x: 0, y: 32 });
  const rect = ab.rectangle(bar, 0, 64, 8);
  ab.fill(bar, deep);
  const fill = (keys: readonly (readonly [number, number, Ease?])[]) => [
    { object: rect, property: "width" as const, keys },
    {
      object: bar,
      property: "x" as const,
      keys: keys.map(([frame, width, curve]) => [frame, width / 2, curve] as const),
    },
  ];
  const idle = ab.animate("idle", 1, "oneShot", fill([[0, 0]]));
  const paying = ab.animate(
    "paying",
    300,
    "oneShot",
    fill([
      [0, 0, ease.out],
      [300, 309],
    ]),
  );
  ab.play(idle);
  ab.play(paying);
  ab.on(start, paying);
  return file;
}

function source(path: string) {
  return readFileSync(new URL(path, import.meta.url).pathname, "utf8");
}

function icons() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#ECEEED"));
  const soft = file.color("soft", argb("#ECEEED", 0.14));
  const categories = [...source("../../components/activity/CategoryIcon.tsx").matchAll(/generated\/icons\/(\w+)"/g)];
  for (const name of new Set(["CircleX", "ClockAlert", "Import", "QrCode", ...categories.map(([, icon]) => icon!)])) {
    const ab = file.artboard(name, 120, 120);
    const background = badge(ab, soft);
    const trims = glyph(ab, name, accent, { x: C - 30, y: C - 30, scale: 2.5, thickness: 5 });
    ab.play(
      ab.animate("draw", 30 + trims.length * 4, "oneShot", [...pop(background, 0, 24), ...draw(trims, 6, 24, 4)]),
    );
  }
  return file;
}

function tabs() {
  const file = new RivFile();
  const accent = file.color("accent", argb("#12A594"));
  for (const name of ["Home", "CreditCard", "CalendarCheck", "History"]) {
    const ab = file.artboard(name, 48, 48);
    const icon = ab.node({ x: 24, y: 24 });
    const trims = glyph(ab, name, accent, { x: -24, y: -24, scale: 2, thickness: 3.2 }, icon);
    ab.play(
      ab.animate("draw", 22 + trims.length * 3, "oneShot", [
        ...scale(icon, [
          [0, 0.8, ease.back],
          [18, 1],
        ]),
        ...draw(trims, 2, 18, 3),
      ]),
    );
  }
  return file;
}

function glyph(
  ab: Artboard,
  name: string,
  color: Paint,
  at: { scale: number; thickness: number; x: number; y: number },
  parent?: Shape,
) {
  const markup = source(`../../generated/icons/${name}.tsx`);
  return contours(markup.slice(markup.indexOf(">", markup.indexOf("<Svg")) + 1, markup.indexOf("</Svg>"))).map(
    (element) => {
      const shape = ab.shape({ x: at.x, y: at.y }, parent);
      for (const { closed, vertices } of element)
        ab.curve(
          shape,
          vertices.map(({ x, y, in: from, out: to }) => ({
            x: x * at.scale,
            y: y * at.scale,
            in: from && [from[0] * at.scale, from[1] * at.scale],
            out: to && [to[0] * at.scale, to[1] * at.scale],
          })),
          closed,
        );
      return ab.stroke(shape, color, at.thickness, { end: 0 }).trim!;
    },
  );
}

function draw(trims: Shape[], start: number, length: number, step: number) {
  return trims.map((object, index) => ({
    object,
    property: "trimEnd" as const,
    keys: [
      [0, 0],
      [start + index * step, 0, ease.out],
      [start + length + index * step, 1],
    ] as const,
  }));
}

const animations = {
  status,
  success,
  failure,
  spinner,
  pending,
  received: () => transfer(false),
  sent: () => transfer(true),
  warning,
  empty,
  confetti,
  freeze,
  verify,
  passkey,
  reveal,
  mode,
  scanner,
  pay,
  icons,
  tabs,
};

for (const [name, build] of Object.entries(animations))
  writeFileSync(new URL(`${name}.riv`, import.meta.url).pathname, build().export());
