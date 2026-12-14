import { $, ExecaError } from "execa";
import { mkdir, rm } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

import domain from "@exactly/common/domain";

const cwd = "node_modules/@exactly/.spotlight";

export default async function setup() {
  await rm(cwd, { recursive: true, force: true });
  await mkdir(cwd, { recursive: true });
  const subprocess = $({
    cwd,
    env: { SPOTLIGHT_CAPTURE: "1" },
    forceKillAfterDelay: 33_333,
  })`spotlight --allowed-origin ${domain}`;
  const deadline = Date.now() + 33_333;
  while (
    !(await fetch("http://localhost:8969/health", {
      signal: AbortSignal.timeout(Math.min(1000, Math.max(deadline - Date.now(), 1))),
    }).then(
      (response) => response.ok,
      () => false,
    ))
  ) {
    if (
      subprocess.nodeChildProcess.exitCode !== null ||
      subprocess.nodeChildProcess.signalCode !== null ||
      Date.now() >= deadline
    ) {
      subprocess.kill();
      const result = await subprocess.catch((error: unknown) => {
        if (error instanceof ExecaError) return error;
        throw error;
      });
      throw new Error(`spotlight sidecar not ready: ${[result.stderr, result.stdout].filter(Boolean).join("\n")}`, {
        cause: result,
      });
    }
    await setTimeout(100);
  }

  return async function teardown() {
    const killed = subprocess.kill();
    await subprocess.catch((error: unknown) => {
      if (
        killed &&
        error instanceof ExecaError &&
        (error.isCanceled || error.isTerminated || error.signal === "SIGKILL" || error.signal === "SIGTERM")
      ) {
        return;
      }
      throw error;
    });
  };
}
