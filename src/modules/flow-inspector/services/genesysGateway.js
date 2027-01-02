/**
 * Genesys Cloud HTTP Gateway wrapping the hostApi adapter.
 * Enforces read-only GET, max 4 concurrent requests, pagination,
 * 429 Retry-After / exponential backoff, and per-client 5-minute TTL cache.
 */

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RETRIES_429 = 3;
const DEFAULT_MAX_PAGES = 50;

function sleepWithSignal(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildPathWithQuery(path, query) {
  if (!query || typeof query !== 'object') return path;
  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || val === null || val === '') continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item !== undefined && item !== null && item !== '') {
          params.append(key, String(item));
        }
      }
    } else {
      params.append(key, String(val));
    }
  }
  const qs = params.toString();
  if (!qs) return path;
  return path.includes('?') ? `${path}&${qs}` : `${path}?${qs}`;
}

export function extractStatus(err) {
  if (!err || typeof err !== 'object') return 0;
  if (Number.isFinite(err.status)) return err.status;
  if (Number.isFinite(err.statusCode)) return err.statusCode;
  return 0;
}

export function extractRetryAfterMs(err) {
  if (!err || typeof err !== 'object') return null;
  let raw = err.retryAfter;
  if ((raw === undefined || raw === null) && err.headers && typeof err.headers.get === 'function') {
    raw = err.headers.get('Retry-After');
  }
  if (raw === undefined || raw === null || raw === '') return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(30000, Math.ceil(sec * 1000));
  }
  const dateMs = Date.parse(String(raw));
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(30000, diff);
  }
  return null;
}

/**
 * Creates a rate-limited, cached read-only gateway over hostApi.
 * @param {object} params
 * @param {object} params.hostApi
 * @param {number} [params.maxConcurrency=4]
 * @param {number} [params.cacheTtlMs=300000]
 * @param {number} [params.maxRetries429=3]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [params.sleepFn]
 */
export function createGenesysGateway({
  hostApi,
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  maxRetries429 = DEFAULT_MAX_RETRIES_429,
  sleepFn = sleepWithSignal
} = {}) {
  if (!hostApi || typeof hostApi.request !== 'function') {
    throw new Error('GenesysGateway requires hostApi.request(method, path, options).');
  }

  let activeCount = 0;
  const queue = [];
  const cacheByClient = new Map(); // clientKey -> Map<cacheKey, { expiresAt, value }>
  const inflightByClient = new Map(); // clientKey -> Map<cacheKey, Promise>

  function resolveClientKey(clientOverride) {
    const client = clientOverride || (typeof hostApi.getActiveClient === 'function' ? hostApi.getActiveClient() : null);
    if (!client) return '__default__';
    return String(client.key || client.orgId || client.clientId || client.orgName || '__default__');
  }

  function getClientCache(clientKey) {
    let map = cacheByClient.get(clientKey);
    if (!map) {
      map = new Map();
      cacheByClient.set(clientKey, map);
    }
    return map;
  }

  function getClientInflight(clientKey) {
    let map = inflightByClient.get(clientKey);
    if (!map) {
      map = new Map();
      inflightByClient.set(clientKey, map);
    }
    return map;
  }

  function clearCache(clientKey = null) {
    if (clientKey) {
      cacheByClient.delete(clientKey);
      inflightByClient.delete(clientKey);
    } else {
      cacheByClient.clear();
      inflightByClient.clear();
    }
  }

  function enqueue(task, signal) {
    if (signal && signal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      const entry = { task, signal, resolve, reject, aborted: false };
      if (signal) {
        const onAbort = () => {
          entry.aborted = true;
          const idx = queue.indexOf(entry);
          if (idx !== -1) queue.splice(idx, 1);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      queue.push(entry);
      pump();
    });
  }

  function pump() {
    while (activeCount < maxConcurrency && queue.length > 0) {
      const entry = queue.shift();
      if (!entry || entry.aborted) continue;
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort);
      }
      activeCount++;
      Promise.resolve()
        .then(() => entry.task())
        .then(entry.resolve, entry.reject)
        .finally(() => {
          activeCount--;
          pump();
        });
    }
  }

  async function executeWithRetry(path, options = {}) {
    const { query, signal, client } = options;
    for (let attempt = 0; attempt <= maxRetries429; attempt++) {
      if (signal && signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        return await enqueue(
          () => hostApi.request('GET', path, { query, signal, client }),
          signal
        );
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        const status = extractStatus(err);
        if (status === 429 && attempt < maxRetries429) {
          const retryAfterMs = extractRetryAfterMs(err);
          const backoffMs = 1000 * Math.pow(2, attempt); // 1s -> 2s -> 4s
          const waitMs = retryAfterMs !== null ? retryAfterMs : backoffMs;
          await sleepFn(waitMs, signal);
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  /**
   * Performs a read-only GET request with caching, deduping, concurrency limiting, and 429 retry.
   * @param {string} path
   * @param {{ query?: Record<string, any>, signal?: AbortSignal, skipCache?: boolean, client?: object }} [options]
   */
  async function get(path, options = {}) {
    const { query, signal, skipCache = false, client } = options;
    const clientKey = resolveClientKey(client);
    const fullKey = buildPathWithQuery(path, query);
    const cache = getClientCache(clientKey);

    if (!skipCache) {
      const hit = cache.get(fullKey);
      if (hit && hit.expiresAt > Date.now()) {
        return hit.value;
      }
      if (hit) cache.delete(fullKey);
    }

    const inflight = getClientInflight(clientKey);
    if (!skipCache && !signal && inflight.has(fullKey)) {
      return inflight.get(fullKey);
    }

    const promise = executeWithRetry(path, { query, signal, client })
      .then((res) => {
        if (!skipCache) {
          cache.set(fullKey, {
            value: res,
            expiresAt: Date.now() + cacheTtlMs
          });
        }
        return res;
      })
      .finally(() => {
        inflight.delete(fullKey);
      });

    if (!skipCache && !signal) {
      inflight.set(fullKey, promise);
    }
    return promise;
  }

  /**
   * Automatically paginates a Genesys Cloud list endpoint.
   * Supports nextUri or pageNumber/pageCount envelopes.
   * @param {string} path
   * @param {{ query?: Record<string, any>, signal?: AbortSignal, skipCache?: boolean, client?: object, pageSize?: number, maxPages?: number }} [options]
   */
  async function getAllPages(path, options = {}) {
    const {
      query = {},
      signal,
      skipCache = false,
      client,
      pageSize = 100,
      maxPages = DEFAULT_MAX_PAGES
    } = options;

    const entities = [];
    let pageNumber = Number(query.pageNumber) || 1;
    let total = 0;
    let pagesFetched = 0;

    while (pagesFetched < maxPages) {
      const pageQuery = { ...query, pageSize, pageNumber };
      const data = await get(path, { query: pageQuery, signal, skipCache, client });
      pagesFetched++;

      const list = Array.isArray(data?.entities) ? data.entities : [];
      entities.push(...list);

      if (Number.isFinite(data?.total)) {
        total = data.total;
      }

      const hasNextUri = Boolean(data?.nextUri);
      const pageCount = Number.isFinite(data?.pageCount) ? data.pageCount : null;
      const hasMoreByPageCount = pageCount !== null ? pageNumber < pageCount : false;
      const hasMore = hasNextUri || hasMoreByPageCount;

      if (!hasMore || list.length === 0) break;
      pageNumber++;
    }

    return {
      entities,
      total: Math.max(total, entities.length),
      truncated: pagesFetched >= maxPages
    };
  }

  return {
    get,
    getAllPages,
    clearCache,
    getActiveCount: () => activeCount,
    getQueueLength: () => queue.length
  };
}
