import { AsyncLocalStorage } from "node:async_hooks";

const runtimeStorage = new AsyncLocalStorage();

let activeWorkerRuntime = {
  waitUntil: null,
  env: null,
  sql: null,
  wsBroadcaster: null,
  wsDisconnector: null,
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
 * while normalizing trimmed keys and URI secrets cleanly.
 */
export function syncProcessEnvFromWorkerEnv(workerEnv) {
  if (!workerEnv || typeof workerEnv !== "object") return;
  if (!globalThis.process) globalThis.process = { env: {} };
  if (!globalThis.process.env) globalThis.process.env = {};

  for (const [rawKey, value] of Object.entries(workerEnv)) {
    if (typeof value !== "string") continue;
    const key = rawKey.trim();
    if (!key) continue;
    const normalizedVal =
      key === "MONGO_URI" || key === "MONGODB_URI" || key.endsWith("_URI")
        ? value.trim()
        : value;
    globalThis.process.env[key] = normalizedVal;
  }
}

/**
 * Safely resolves an environment variable from Worker `env` bindings first,
 * then `process.env` (with trimmed key fallback for local `.env` edge cases).
 */
export function getNormalizedEnvVar(name) {
  const target = String(name || "").trim();
  if (!target) return "";

  const workerEnv = activeWorkerRuntime.env || runtimeStorage.getStore()?.env;
  if (workerEnv && typeof workerEnv === "object") {
    if (typeof workerEnv[target] === "string" && workerEnv[target].trim()) {
      return workerEnv[target].trim();
    }
    for (const [k, v] of Object.entries(workerEnv)) {
      if (k.trim() === target && typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
  }

  const procEnv = globalThis.process?.env;
  if (procEnv && typeof procEnv === "object") {
    if (typeof procEnv[target] === "string" && procEnv[target].trim()) {
      return procEnv[target].trim();
    }
    for (const [k, v] of Object.entries(procEnv)) {
      if (k.trim() === target && typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
  }

  return "";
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
    wsDisconnector: scoped.wsDisconnector || activeWorkerRuntime.wsDisconnector,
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

export function getWsDisconnector() {
  return getWorkerContext()?.wsDisconnector || null;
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
