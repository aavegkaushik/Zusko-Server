import { AsyncLocalStorage } from "node:async_hooks";

const runtimeStorage = new AsyncLocalStorage();

let activeWorkerRuntime = {
  waitUntil: null,
  env: null,
  sql: null,
  wsBroadcaster: null,
  wsStatsGetter: null,
};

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
 * without altering runtime bindings.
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

export function setWorkerRuntimeState(partialState = {}) {
  if (!partialState || typeof partialState !== "object") return;
  activeWorkerRuntime = {
    ...activeWorkerRuntime,
    ...Object.fromEntries(
      Object.entries(partialState).filter(([, val]) => val !== undefined)
    ),
  };
}

export function runWithWorkerContext(contextOrWaitUntil, fn) {
  const ctxObj =
    typeof contextOrWaitUntil === "function"
      ? { waitUntil: contextOrWaitUntil }
      : contextOrWaitUntil && typeof contextOrWaitUntil === "object"
        ? contextOrWaitUntil
        : null;

  if (!ctxObj) {
    return fn();
  }

  setWorkerRuntimeState(ctxObj);
  return runtimeStorage.run(ctxObj, fn);
}

export function getWorkerContext() {
  const scoped = runtimeStorage.getStore();
  if (!scoped) return activeWorkerRuntime;
  return {
    waitUntil: scoped.waitUntil || activeWorkerRuntime.waitUntil,
    env: scoped.env || activeWorkerRuntime.env,
    sql: scoped.sql || activeWorkerRuntime.sql,
    wsBroadcaster: scoped.wsBroadcaster || activeWorkerRuntime.wsBroadcaster,
    wsStatsGetter: scoped.wsStatsGetter || activeWorkerRuntime.wsStatsGetter,
  };
}

export function getWorkerEnv() {
  return getWorkerContext()?.env || null;
}

export function getDOSql() {
  return getWorkerContext()?.sql || null;
}

export function getWsBroadcaster() {
  return getWorkerContext()?.wsBroadcaster || null;
}

export function getWsStats() {
  const getter = getWorkerContext()?.wsStatsGetter;
  if (typeof getter === "function") {
    try {
      return getter();
    } catch {
      return { activeWebSockets: 0, connectedRiders: 0 };
    }
  }
  return null;
}

/**
 * Keeps async background fallback work alive under Cloudflare Workers waitUntil().
 */
export function scheduleBackgroundTask(promiseOrFn) {
  const promise = Promise.resolve().then(() =>
    typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn
  );
  const waitUntil = getWorkerContext()?.waitUntil;
  if (typeof waitUntil === "function") {
    waitUntil(promise);
  }
  return promise;
}
