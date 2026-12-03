import logger from "./logger.js";
import { getWorkerEnv, getDOSql, isCloudflareWorker } from "./runtime.js";

const MAX_L1_ENTRIES = 500;
const VERSION_L1_TTL_MS = 15 * 1000;
const KV_MIN_TTL_SECONDS = 60; // Cloudflare KV minimum expirationTtl
const DEFAULT_SCOPE_VERSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

export const PUBLIC_CACHE_SCOPES = ["pricing", "coupons", "careers", "slots"];

// L1 short-lived bounded LRU/TTL cache inside Worker isolate / Node process
const l1Cache = new Map();
let doWriteCounter = 0;

const cacheMetrics = {
  hits: 0,
  misses: 0,
  l1Hits: 0,
  kvHits: 0,
  kvMisses: 0,
  kvReads: 0,
  kvWrites: 0,
  kvDeletes: 0,
  doSqliteHits: 0,
  doSqliteWrites: 0,
  doSqliteDeletes: 0,
  writes: 0,
  deletes: 0,
  invalidations: 0,
  kvErrors: 0,
  doErrors: 0,
};

function sweepExpiredL1(now = Date.now()) {
  for (const [k, entry] of l1Cache.entries()) {
    if (entry.expiresAt > 0 && entry.expiresAt <= now) {
      l1Cache.delete(k);
    }
  }
}

function getL1(key) {
  const entry = l1Cache.get(key);
  if (!entry) return undefined;

  const now = Date.now();
  if (entry.expiresAt > 0 && entry.expiresAt <= now) {
    l1Cache.delete(key);
    return undefined;
  }

  // Refresh LRU recency
  l1Cache.delete(key);
  l1Cache.set(key, entry);
  return entry.value;
}

function setL1(key, value, ttlSeconds = 300) {
  if (l1Cache.size >= MAX_L1_ENTRIES) {
    sweepExpiredL1();
    if (l1Cache.size >= MAX_L1_ENTRIES) {
      const oldestKey = l1Cache.keys().next().value;
      if (oldestKey !== undefined) {
        l1Cache.delete(oldestKey);
      }
    }
  }

  const ttlMs =
    ttlSeconds && Number(ttlSeconds) > 0 ? Number(ttlSeconds) * 1000 : 0;
  l1Cache.set(key, {
    value,
    expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
  });
}

function delL1(key) {
  return l1Cache.delete(key);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern) {
  const escaped = escapeRegExp(String(pattern || "")).replace(/\\\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function globToSqlLike(pattern) {
  return String(pattern || "")
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/\*/g, "%");
}

/**
 * Only coarse-grained, shared public read-heavy keys belong in Workers KV
 * (respects Free Plan 1,000 KV writes/day cap and prevents private data leaks).
 */
export function isSharedPublicKvKey(key) {
  const k = String(key || "");
  return (
    k.startsWith("pricing:") ||
    k.startsWith("coupons:public:") ||
    k.startsWith("careers:jobs:") ||
    k.startsWith("slots:config:") ||
    k.startsWith("cache:ver:") ||
    k.startsWith("kv:") ||
    k.startsWith("kvtest:")
  );
}

function getKvNamespace() {
  const env = getWorkerEnv();
  return env?.ZUSKO_CACHE || null;
}

function wrapKvPayload(value, ttlSeconds) {
  const exp =
    ttlSeconds && Number(ttlSeconds) > 0
      ? Date.now() + Number(ttlSeconds) * 1000
      : 0;
  return JSON.stringify({ __zk: 1, exp, data: value });
}

function unwrapKvPayload(rawText) {
  if (rawText === null || rawText === undefined) {
    return { found: false, expired: false, value: null, remainingSeconds: 0 };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && parsed.__zk === 1) {
      if (parsed.exp > 0 && parsed.exp <= Date.now()) {
        return { found: false, expired: true, value: null, remainingSeconds: 0 };
      }
      const remainingSeconds =
        parsed.exp > 0 ? Math.max(1, Math.ceil((parsed.exp - Date.now()) / 1000)) : 300;
      return {
        found: true,
        expired: false,
        value: parsed.data,
        remainingSeconds,
      };
    }
    return { found: true, expired: false, value: parsed, remainingSeconds: 300 };
  } catch {
    return { found: true, expired: false, value: rawText, remainingSeconds: 300 };
  }
}

function getFromDOSqlite(sql, key) {
  if (!sql) return undefined;
  try {
    const rows = [
      ...sql.exec(
        "SELECT value, expires_at FROM cache_entries WHERE cache_key = ?",
        key
      ),
    ];
    if (!rows.length) return undefined;

    const row = rows[0];
    const now = Date.now();
    if (row.expires_at > 0 && row.expires_at <= now) {
      sql.exec("DELETE FROM cache_entries WHERE cache_key = ?", key);
      return undefined;
    }

    let parsed = row.value;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      // Keep raw string value
    }

    const remainingSeconds =
      row.expires_at > 0 ? Math.max(1, Math.ceil((row.expires_at - now) / 1000)) : 300;
    setL1(key, parsed, Math.min(remainingSeconds, 60));
    return parsed;
  } catch (err) {
    cacheMetrics.doErrors += 1;
    logger.warn(`DO SQLite cache GET error for ${key}: ${err.message}`);
    return undefined;
  }
}

function setInDOSqlite(sql, key, value, ttlSeconds = 300) {
  if (!sql) return false;
  try {
    const serialized = JSON.stringify(value);
    const expiresAt =
      ttlSeconds && Number(ttlSeconds) > 0
        ? Date.now() + Number(ttlSeconds) * 1000
        : 0;

    sql.exec(
      "INSERT OR REPLACE INTO cache_entries (cache_key, value, expires_at) VALUES (?, ?, ?)",
      key,
      serialized,
      expiresAt
    );

    doWriteCounter += 1;
    if (doWriteCounter % 25 === 0) {
      sql.exec(
        "DELETE FROM cache_entries WHERE expires_at > 0 AND expires_at <= ?",
        Date.now()
      );
    }
    return true;
  } catch (err) {
    cacheMetrics.doErrors += 1;
    logger.warn(`DO SQLite cache SET error for ${key}: ${err.message}`);
    return false;
  }
}

export const getCache = async (key) => {
  try {
    const l1Hit = getL1(key);
    if (l1Hit !== undefined) {
      cacheMetrics.hits += 1;
      cacheMetrics.l1Hits += 1;
      return l1Hit;
    }

    if (isSharedPublicKvKey(key)) {
      const kv = getKvNamespace();
      if (kv) {
        try {
          cacheMetrics.kvReads += 1;
          const raw = await kv.get(key);
          const unwrapped = unwrapKvPayload(raw);
          if (unwrapped.found) {
            cacheMetrics.hits += 1;
            cacheMetrics.kvHits += 1;
            setL1(key, unwrapped.value, Math.min(unwrapped.remainingSeconds, 30));
            return unwrapped.value;
          }
          if (unwrapped.expired) {
            // Opportunistically clean expired short-TTL entry
            kv.delete(key).catch(() => {});
          }
          cacheMetrics.kvMisses += 1;
        } catch (err) {
          cacheMetrics.kvErrors += 1;
          logger.warn(`KV GET error for ${key}: ${err.message}`);
        }
      }
    } else {
      const sql = getDOSql();
      if (sql) {
        const doHit = getFromDOSqlite(sql, key);
        if (doHit !== undefined) {
          cacheMetrics.hits += 1;
          cacheMetrics.doSqliteHits += 1;
          return doHit;
        }
      }
    }

    cacheMetrics.misses += 1;
    return null;
  } catch (error) {
    logger.warn(`Cache GET error for key ${key}: ${error.message}`);
    cacheMetrics.misses += 1;
    return null;
  }
};

export const setCache = async (key, value, ttlSeconds = 300) => {
  try {
    const ttl = Math.max(0, Number(ttlSeconds) || 0);
    setL1(key, value, ttl);
    cacheMetrics.writes += 1;

    if (isSharedPublicKvKey(key)) {
      const kv = getKvNamespace();
      if (kv) {
        try {
          const kvTtl =
            ttl > 0
              ? Math.max(KV_MIN_TTL_SECONDS, Math.ceil(ttl))
              : DEFAULT_SCOPE_VERSION_TTL_SECONDS;
          await kv.put(key, wrapKvPayload(value, ttl), { expirationTtl: kvTtl });
          cacheMetrics.kvWrites += 1;
        } catch (err) {
          cacheMetrics.kvErrors += 1;
          logger.warn(`KV SET error for ${key}: ${err.message}`);
        }
      }
    } else {
      const sql = getDOSql();
      if (sql && setInDOSqlite(sql, key, value, ttl)) {
        cacheMetrics.doSqliteWrites += 1;
      }
    }

    return true;
  } catch (error) {
    logger.warn(`Cache SET error for key ${key}: ${error.message}`);
    return false;
  }
};

export const delCache = async (key) => {
  try {
    delL1(key);
    cacheMetrics.deletes += 1;

    if (isSharedPublicKvKey(key)) {
      const kv = getKvNamespace();
      if (kv) {
        try {
          await kv.delete(key);
          cacheMetrics.kvDeletes += 1;
        } catch (err) {
          cacheMetrics.kvErrors += 1;
          logger.warn(`KV DEL error for ${key}: ${err.message}`);
        }
      }
    } else {
      const sql = getDOSql();
      if (sql) {
        try {
          sql.exec("DELETE FROM cache_entries WHERE cache_key = ?", key);
          cacheMetrics.doSqliteDeletes += 1;
        } catch (err) {
          cacheMetrics.doErrors += 1;
          logger.warn(`DO SQLite DEL error for ${key}: ${err.message}`);
        }
      }
    }

    return true;
  } catch (error) {
    logger.warn(`Cache DEL error for key ${key}: ${error.message}`);
    return false;
  }
};

export const delCachePattern = async (pattern) => {
  try {
    const regex = globToRegex(pattern);
    for (const k of Array.from(l1Cache.keys())) {
      if (regex.test(k)) {
        l1Cache.delete(k);
      }
    }

    const sql = getDOSql();
    if (sql) {
      try {
        sql.exec(
          "DELETE FROM cache_entries WHERE cache_key LIKE ? ESCAPE '\\'",
          globToSqlLike(pattern)
        );
        cacheMetrics.doSqliteDeletes += 1;
      } catch (err) {
        cacheMetrics.doErrors += 1;
        logger.warn(`DO SQLite pattern DEL error for ${pattern}: ${err.message}`);
      }
    }

    // If pattern targets a public KV scope, bump its cache version
    const p = String(pattern || "");
    if (p.startsWith("pricing")) await bumpCacheVersion("pricing");
    if (p.startsWith("coupons:public")) await bumpCacheVersion("coupons");
    if (p.startsWith("careers:jobs")) await bumpCacheVersion("careers");
    if (p.startsWith("slots:config")) await bumpCacheVersion("slots");

    cacheMetrics.deletes += 1;
    return true;
  } catch (error) {
    logger.warn(`Cache DEL pattern error for ${pattern}: ${error.message}`);
    return false;
  }
};

export const getScopeVersion = async (scope) => {
  const versionKey = `cache:ver:${scope}`;
  const l1Ver = getL1(versionKey);
  if (l1Ver !== undefined) return String(l1Ver);

  const kv = getKvNamespace();
  if (kv) {
    try {
      cacheMetrics.kvReads += 1;
      const raw = await kv.get(versionKey);
      const unwrapped = unwrapKvPayload(raw);
      const ver = unwrapped.found && unwrapped.value ? String(unwrapped.value) : "1";
      setL1(versionKey, ver, Math.ceil(VERSION_L1_TTL_MS / 1000));
      return ver;
    } catch (err) {
      cacheMetrics.kvErrors += 1;
      logger.warn(`KV version read failed for ${scope}: ${err.message}`);
    }
  }

  return "1";
};

export const bumpCacheVersion = async (scope = "all") => {
  const scopes =
    scope === "all" ? PUBLIC_CACHE_SCOPES : [String(scope || "").trim()].filter(Boolean);
  const newVersion = String(Date.now());
  const kv = getKvNamespace();

  for (const s of scopes) {
    const versionKey = `cache:ver:${s}`;
    setL1(versionKey, newVersion, Math.ceil(VERSION_L1_TTL_MS / 1000));

    // Also purge any L1 entries for that scope
    for (const k of Array.from(l1Cache.keys())) {
      if (k.startsWith(`${s}:`)) {
        l1Cache.delete(k);
      }
    }

    if (kv) {
      try {
        await kv.put(
          versionKey,
          wrapKvPayload(newVersion, DEFAULT_SCOPE_VERSION_TTL_SECONDS),
          { expirationTtl: DEFAULT_SCOPE_VERSION_TTL_SECONDS }
        );
        cacheMetrics.kvWrites += 1;
      } catch (err) {
        cacheMetrics.kvErrors += 1;
        logger.warn(`KV version bump failed for ${s}: ${err.message}`);
      }
    }
  }

  cacheMetrics.invalidations += 1;
  return { scopes, version: newVersion };
};

export const invalidatePublicCache = async ({
  scope = "all",
  key = null,
  pattern = null,
} = {}) => {
  const result = { invalidatedKeys: [], invalidatedScopes: [], version: null };

  if (key) {
    await delCache(key);
    result.invalidatedKeys.push(key);
  }
  if (pattern) {
    await delCachePattern(pattern);
    result.invalidatedKeys.push(pattern);
  }
  if (scope) {
    const bumped = await bumpCacheVersion(scope);
    result.invalidatedScopes = bumped.scopes;
    result.version = bumped.version;
  }

  return result;
};

/**
 * Versioned Cache-Aside helper for shared public catalogs (L1 -> Workers KV -> MongoDB origin).
 */
export const getOrSetPublicCache = async ({
  scope,
  baseKey,
  ttlSeconds = 300,
  bypass = false,
  fetcher,
}) => {
  const version = await getScopeVersion(scope);
  const versionedKey = `${baseKey}:v${version}`;

  if (!bypass) {
    const l1 = getL1(versionedKey);
    if (l1 !== undefined) {
      cacheMetrics.hits += 1;
      cacheMetrics.l1Hits += 1;
      return { value: l1, source: "l1", hit: true, key: versionedKey, version };
    }

    const kv = getKvNamespace();
    if (kv) {
      try {
        cacheMetrics.kvReads += 1;
        const raw = await kv.get(versionedKey);
        const unwrapped = unwrapKvPayload(raw);
        if (unwrapped.found) {
          cacheMetrics.hits += 1;
          cacheMetrics.kvHits += 1;
          setL1(versionedKey, unwrapped.value, Math.min(unwrapped.remainingSeconds, 30));
          return {
            value: unwrapped.value,
            source: "kv",
            hit: true,
            key: versionedKey,
            version,
          };
        }
        cacheMetrics.kvMisses += 1;
      } catch (err) {
        cacheMetrics.kvErrors += 1;
        logger.warn(`KV read fallback for ${versionedKey}: ${err.message}`);
      }
    }
  }

  cacheMetrics.misses += 1;
  const freshValue = await fetcher();
  await setCache(versionedKey, freshValue, ttlSeconds);

  return {
    value: freshValue,
    source: "origin",
    hit: false,
    key: versionedKey,
    version,
  };
};

export const getCacheStats = () => {
  const totalReads = cacheMetrics.hits + cacheMetrics.misses;
  const hitRatio = totalReads > 0 ? Number((cacheMetrics.hits / totalReads).toFixed(4)) : 0;
  const sql = getDOSql();
  let doSqliteEntries = 0;

  if (sql) {
    try {
      const rows = [...sql.exec("SELECT COUNT(*) as cnt FROM cache_entries")];
      doSqliteEntries = Number(rows[0]?.cnt || 0);
    } catch {
      doSqliteEntries = 0;
    }
  }

  return {
    provider: isCloudflareWorker() ? "cloudflare-kv+do-sqlite" : "memory-lru",
    kvBound: Boolean(getKvNamespace()),
    doSqliteActive: Boolean(sql),
    l1Entries: l1Cache.size,
    doSqliteEntries,
    hitRatio,
    ...cacheMetrics,
  };
};

export const resetCacheStats = () => {
  for (const key of Object.keys(cacheMetrics)) {
    cacheMetrics[key] = 0;
  }
};
