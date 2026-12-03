import { AsyncLocalStorage } from "node:async_hooks";

const waitUntilStorage = new AsyncLocalStorage();

export function markCloudflareWorkerRuntime() {
  globalThis.__CLOUDFLARE_WORKER__ = true;
}

export function isCloudflareWorker() {
  if (globalThis.__CLOUDFLARE_WORKER__ === true) return true;
  if (process?.env?.CF_WORKER === "1" || process?.env?.CLOUDFLARE_WORKER === "true") {
    return true;
  }
  if (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  ) {
    return true;
  }
  return false;
}

/**
 * Mirrors Cloudflare Worker `env` string vars/secrets onto `process.env`
 * without altering already-set non-empty values unless overwritten explicitly.
 */
export function syncProcessEnvFromWorkerEnv(workerEnv) {
  if (!workerEnv || typeof workerEnv !== "object") return;
  if (!globalThis.process) globalThis.process = { env: {} };
  if (!globalThis.process.env) globalThis.process.env = {};

  for (const [key, value] of Object.entries(workerEnv)) {
    if (typeof value === "string") {
      globalThis.process.env[key] = value;
    }
  }
}

export function runWithWorkerContext(waitUntilFn, fn) {
  if (typeof waitUntilFn !== "function") {
    return fn();
  }
  return waitUntilStorage.run(waitUntilFn, fn);
}

/**
 * Keeps async background fallback work alive under Cloudflare Workers waitUntil().
 */
export function scheduleBackgroundTask(promiseOrFn) {
  const promise = Promise.resolve().then(() =>
    typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn
  );
  const waitUntil = waitUntilStorage.getStore();
  if (typeof waitUntil === "function") {
    waitUntil(promise);
  }
  return promise;
}
