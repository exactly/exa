import { TimeoutError } from "viem";

export default async function adaptiveFetch(input: RequestInfo | URL, init?: RequestInit) {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const { host } = new URL(input instanceof Request ? input.url : input);
  const admission = { full: false };
  function admit() {
    if (running >= width) return false;
    admission.full = ++running === width;
    return true;
  }
  if (signal?.aborted) throw signal.reason as Error;
  if (!admit()) {
    await new Promise<void>((resolve, reject) => {
      function resume() {
        if (!admit()) return;
        waiting.delete(resume);
        signal?.removeEventListener("abort", cancel);
        resolve();
      }
      function cancel() {
        waiting.delete(resume);
        reject(signal?.reason as Error);
      }
      waiting.add(resume);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(() => controller.abort(new TimeoutError({ body: {}, url: `https://${host}` })), 15_000);
  const start = Date.now();
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    const body = await response.text();
    const elapsed = Date.now() - start;
    const best = bests.get(host);
    if (response.status === 429 || response.status === 503) width = Math.max(1, Math.floor(width / 2));
    else if (response.ok && best !== undefined) {
      if (elapsed > 2 * best) width = Math.max(1, Math.floor(width / 2));
      else if (admission.full) width = Math.min(32, width + 1);
    }
    if (response.ok) bests.set(host, Math.min(best ?? Infinity, elapsed));
    return new Response([204, 205, 304].includes(response.status) ? null : body, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  } catch (error) {
    if (!controller.signal.aborted || signal?.aborted) throw error;
    width = Math.max(1, Math.floor(width / 2));
    throw controller.signal.reason;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    running--;
    if (running === 0 && waiting.size === 0) {
      bests.clear();
      width = 4;
    }
    for (const resume of waiting) resume();
  }
}

const waiting = new Set<() => void>();
const bests = new Map<string, number>();
let width = 4;
let running = 0;
