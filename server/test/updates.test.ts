import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Updates from "./updates";
import type * as ChildProcess from "node:child_process";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const exports: (() => void)[] = [];

describe("updates", () => {
  let root: string;
  let output: string;
  let app: ReturnType<typeof Updates.default>;

  beforeEach(async () => {
    exports.length = 0;
    root = await mkdtemp(path.join(tmpdir(), "updates-test-"));
    output = path.join(root, "exa-updates");
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- test root
    await mkdir(path.join(root, "src/generated"), { recursive: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- test root
    await writeFile(path.join(root, "src/generated/release.js"), "module.exports = ('mobile@1.0.0')");
    vi.resetModules();
    vi.stubEnv("TMPDIR", root);
    const { execFile } = await import("node:child_process");
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, result: { stdout: string }) => void,
    ) => {
      const directory = args.includes("--output-dir") ? args[args.indexOf("--output-dir") + 1] : undefined;
      if (!directory) {
        callback(null, { stdout: "{}" });
        return;
      }
      exports.push(() => {
        Promise.all([
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- export output
          writeFile(
            path.join(directory, "metadata.json"),
            JSON.stringify({ fileMetadata: { ios: { bundle: "bundle.js", assets: [] } } }),
          ),
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- export output
          writeFile(path.join(directory, "bundle.js"), "release mobile@1.0.0"),
        ]).then(
          () => callback(null, { stdout: "" }),
          (error: unknown) => callback(error as Error, { stdout: "" }),
        );
      });
    }) as unknown as typeof ChildProcess.execFile);
    const { default: updates } = await import("./updates");
    app = updates(root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("keeps the export in flight on a reset with nothing published", async () => {
    const before = await check();

    expect(before.status).toBe(204);
    await vi.waitFor(() => {
      expect(exports).toHaveLength(1);
    });

    const reset = await app.request("/reset", { method: "POST" });

    expect(reset.status).toBe(200);
    await expect(reset.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(access(output)).resolves.toBeUndefined();

    exports[0]?.();
    const publish = await app.request("/", { method: "POST" });

    expect(publish.status).toBe(200);
    await expect(publish.json()).resolves.toStrictEqual({ n: 1, release: "mobile@1.0.0+1" });
    expect(exports).toHaveLength(1);
  });

  it("clears published updates and exports on a reset after a publish", async () => {
    await check();
    await vi.waitFor(() => {
      expect(exports).toHaveLength(1);
    });
    exports[0]?.();
    await app.request("/", { method: "POST" });

    await expect(access(output)).resolves.toBeUndefined();

    const reset = await app.request("/reset", { method: "POST" });

    expect(reset.status).toBe(200);
    await expect(reset.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(access(output)).rejects.toThrow("ENOENT");

    const publish = await app.request("/", { method: "POST" });

    expect(publish.status).toBe(409);
    await expect(publish.json()).resolves.toStrictEqual({ code: "no client" });

    const after = await check();

    expect(after.status).toBe(204);
    await vi.waitFor(() => {
      expect(exports).toHaveLength(2);
    });
  });

  function check() {
    return app.request("/exa.localhost", { headers: { "expo-platform": "ios" } });
  }
});
