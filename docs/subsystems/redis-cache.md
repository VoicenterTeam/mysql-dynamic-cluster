# Subsystem: Redis cache

The `Redis` singleton is an **optional** query-result cache that sits in
front of the pool retry loop. When enabled, `GaleraCluster.query` first
asks Redis for a cached result keyed by the post-format SQL string and
the database it asks for; on a
hit (and if the in-payload freshness check passes) it returns the cached
rows without ever touching MySQL. On a miss the query falls through to
the normal pool loop and `Pool.query` writes the successful result back
to Redis. The cache also doubles as a **stale-while-down** fallback when
the query fails on its nodes.

The cache is **off by default** in the V3 schema
([src/configs/schema.ts](../../src/configs/schema.ts) —
`redis.enabled` defaults to `false`). The user-facing `useRedis` flag on
the cluster (`_useRedis`) is read directly from `redis.enabled`
(the `_useRedis` field of [src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts)),
so unless the caller flips that bit, the cache
is bypassed entirely and no `ioredis` client is constructed.

Source: [src/Redis/Redis.ts](../../src/Redis/Redis.ts). See also
[../configuration.md](../configuration.md) for the schema keys and
[../known-issues.md](../known-issues.md) for known caveats.

## Initialisation

[src/Redis/Redis.ts:15-22](../../src/Redis/Redis.ts#L15).

`Redis.init(newRedis, clusterName, redisSettings)` is invoked by
`GaleraCluster` after the `ioredis` client has been constructed. The
method:

1. Stores the `ioredis` `Redis` or `Cluster` instance on
   `this.redis` ([src/Redis/Redis.ts:17](../../src/Redis/Redis.ts#L17)).
2. Stores a copy of the merged `redisSettings`
   ([src/Redis/Redis.ts:18](../../src/Redis/Redis.ts#L18)).
3. **Prefixes `keyPrefix` of that copy with the cluster name**:
   `this.redisSettings.keyPrefix = ${clusterName}_${redisSettings.keyPrefix}`
   ([src/Redis/Redis.ts:19](../../src/Redis/Redis.ts#L19)). This is the
   only place `clusterName` is used by the cache, and it guarantees that
   two clusters sharing the same Redis backend produce disjoint keys.
4. Wires the `'ready'` event via `connectEvents()`
   ([src/Redis/Redis.ts:36-43](../../src/Redis/Redis.ts#L36)). On
   `'ready'` the singleton flips `isReady = true` and, if
   `clearOnStart` is set, calls `clearAll()`.

`isEnabled()` ([src/Redis/Redis.ts:45-47](../../src/Redis/Redis.ts#L45))
returns `true` only when both the client exists **and** `'ready'` has
fired; every `get`/`set` early-returns `null` otherwise, so queries
issued during the warm-up window simply miss the cache.

## Connection model

`ioredis` initiates a TCP connection on construction by default, so the
client is typically already connecting (or connected) by the time
`Redis.init` runs.

`Redis.connect()` ([src/Redis/Redis.ts:49-53](../../src/Redis/Redis.ts#L49))
is intended as an idempotent entry point: it short-circuits when
`isEnabled()` is true, otherwise calls `this.redis?.connect(callback)`.
The `isEnabled()` guard only filters the **fully ready** state, not the
transient `connecting`/`reconnecting` states, which means calling
`Redis.connect()` after `init()` can race the auto-connect and reject
with `Redis is already connecting/connected`. See
[../known-issues.md#8-redisconnect-double-connect-risk](../known-issues.md#8-redisconnect-double-connect-risk)
for the full write-up and suggested fix.

`Redis.disconnect(reconnect?)`
([src/Redis/Redis.ts:55-59](../../src/Redis/Redis.ts#L55)) forwards to
`ioredis.disconnect` and clears `isReady`. `GaleraCluster.disconnect()` calls it
only when that cluster's own `redis.enabled` is true: the client is one per
process, so a cluster without redis must not close the one another cluster
uses. Two Redis-enabled clusters still share it, and either one's
`disconnect()` closes it.

## Key derivation

[src/Redis/Redis.ts:86-90](../../src/Redis/Redis.ts#L86).

Every `get` and `set` derives the storage key as:

```text
key = keyPrefix + hash(cacheKey(sql, timezone, database))
hash(text) = createHash(algorithm).update(text).digest(encoding)
```

- `algorithm` — `md5` (default) or `sha256`
  ([src/configs/schema.ts](../../src/configs/schema.ts)).
- `encoding` — `base64` (default) or `hex`
  ([src/configs/schema.ts](../../src/configs/schema.ts)).
- `keyPrefix` — `${clusterName}_${prefix}` with `prefix` defaulting to
  `mdc:`
  ([src/configs/schema.ts](../../src/configs/schema.ts)).

The `sql` in it is the **post-format** string built by
`GaleraCluster._formatSQL(sql, values)` in
[src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts),
i.e. value interpolation has already happened. Different parameter
bindings therefore hash to different keys and produce independent cache
entries — `SELECT * FROM t WHERE id = 1` and
`SELECT * FROM t WHERE id = 2` do not share storage.

A cluster with a [`timezone`](../configuration.md#timezone) puts it in
front of that text before the hash, through `cacheKey()` in
[src/utils/CacheKey.ts](../../src/utils/CacheKey.ts): a NUL, `timezone `,
the timezone and a NUL. The cached rows hold each `DATETIME`, `DATE` and
`TIMESTAMP` as the Date that timezone read, so a cluster in another
timezone with the same `keyPrefix`, or the same app before it set one,
must not get them. The key of a cluster without one has no such part. The
timezone goes in as written, not as an
offset: two processes with `'local'` in different `TZ` still share their
entries, as two without the setting do, and `'Z'` and `'+00:00'` have keys
of their own. Since 4.3.1-rc.3 (#196). The pool's `set`,
the fresh `get` and the stale `get` of `query()` all use `cacheKey()`.

**The database of the query** goes in front of the text as well (#206): a
NUL, `database `, its name and a NUL, after the timezone when there is
one. It is the `database` option of the query, else the one in the
settings of the node. Before, the same text on two databases shared one
entry, so a query on one could get the rows of the other, fresh or stale.
A query with no `database` on a node with none keeps its old key. Every
other query misses its old entry once after the upgrade, and the old
entries expire by their TTL.

- **Hosts with different databases.** A query with no `database` is looked
  up under the one of the node that would be asked first, and written
  under the one of the node that answered. With no valid node there is no
  telling which one it would run on, so it gets no stale rows. One with a
  `database` option does.
- **A pool with no database and a query with none.** It runs on the
  database its connection was left on, see
  [pool.md](pool.md#the-session-of-a-connection), and the cache cannot
  tell which one that was. So the rows of `a` can be cached under the text
  alone, and each later query with none gets them, also on a connection
  that is on `b`, until they expire. Pass `database` or write
  `schema.table` there.
- **A name written in two ways**, such as `app` and `APP` on a server that
  does not tell them apart, has two entries.

## Write path

`query()` in [src/pool/Pool.ts](../../src/pool/Pool.ts).

After a successful pool query, `Pool.query` writes the result back to
Redis when `queryOptions.redis` is true:

```ts
if (queryOptions.redis) {
    const redisExpired = new Date().getTime()
        + queryTimer.get() * 1000 * queryOptions.redisFactor;
    const redisData: IRedisData = {
        data: result,
        expired: redisExpired,
    };
    const key = cacheKey(
        sql, this._timezone, queryOptions.database || this._database);
    Redis.set(key, JSON.stringify(redisData), queryOptions.redisExpire);
}
```

The payload shape is `IRedisData = { data: any, expired: number }`
([src/types/RedisInterfaces.ts](../../src/types/RedisInterfaces.ts), `IRedisData`).
There are **two independent expiries** on every cache entry:

1. **Redis-level TTL.** `Redis.set` uses `expireMode` (`EX` by default)
   and `expire` seconds
   ([src/Redis/Redis.ts:61-73](../../src/Redis/Redis.ts#L61)). The
   per-query `queryOptions.redisExpire` takes precedence; otherwise the
   schema default of **1 000 000 s** applies
   ([src/configs/schema.ts](../../src/configs/schema.ts)).
   When the TTL fires, Redis evicts the key entirely.
2. **In-payload `expired` timestamp.** Stored as
   `now + queryTime * 1000 * redisFactor`, where `queryTime` is the
   measured query duration in seconds and `redisFactor` defaults to `1`
   ([src/configs/schema.ts](../../src/configs/schema.ts)).
   The cluster-side read path uses this timestamp to decide whether the
   entry is fresh enough to return without re-querying MySQL.

Worked example: a query that takes `1 s` with `redisFactor = 100`
produces `expired = now + 100 000 ms`, i.e. the entry is treated as
"fresh" for 100 seconds. A query that takes `10 ms` with the default
`redisFactor = 1` is fresh for only 10 ms. The factor is therefore a
"how much slower than the query is it worth waiting?" knob: large
factors keep slow queries cached aggressively, small factors keep cheap
queries cached barely at all.

## Read path

[src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts), the `queryOptions.redis` read in `query`, which logs "Get result of query from redis".

Before entering the pool retry loop, `GaleraCluster.query` performs:

1. Skip the cache entirely when `queryOptions.redisRefreshCache` is
   set, even if `queryOptions.redis` is true
   ([src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts), `query`).
2. Otherwise time a `Redis.get(this._cacheKey(sql, queryOptions, database))` call, with the
   `database` of the node that is asked first. Its duration is recorded as
   `mysql_dynamic_cluster.cache.lookup.duration` with the result `hit`,
   `expired` or `miss`
   ([src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts)).
3. If `Redis.get` returns a JSON string, parse it into `redisData` and
   compare `redisData.expired` to `Date.now()`
   ([src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts), `query`).
   - **Fresh** (`expired > Date.now()`): record the cluster query with
     source `cache` and return
     `redisData.data` immediately. MySQL is not touched.
   - **Stale** (`expired <= Date.now()`): record the lookup as
     `expired` and **keep `redisData` in scope** while
     falling through to the pool retry loop.

A Redis miss (`get` returns `null`) is treated the same as the cache
being disabled: the pool loop runs and any successful result is written
back by the write path above.

## Stale-while-down fallback

[src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts), the `if (redisData)` guard after the retry loop in `query`, which logs
"The query failed. Use old data from Redis".

When the retry loop ends without a result, `GaleraCluster.query`
checks whether it has a stashed `redisData` from the earlier read
attempt. If so, it logs a warning, records the cluster query with source
`stale_cache`, and returns the **expired**
cached `data` rather than throwing. `query` also serves cached data, even
expired, before the loop starts, when no pool passes the validator. It logs
"No valid pool. Use old data from Redis" and records the source
`stale_cache` too. The behaviour below is that of the end-of-query fallback:

- Runs when every node the loop tried failed, and also when the loop
  stopped early after a statement that may have run, see
  [cluster.md](cluster.md#8-retry-loop).
- Only triggers when the entry was found in Redis but was older than
  `expired`; a clean cache miss does not provide a fallback.
- Returns potentially stale data without surfacing it to the caller as
  "stale" — there is no flag on the return value. Callers that need to
  distinguish must either set `redisRefreshCache` (which skips the
  read path and therefore the fallback) or check the cluster's emitted
  metrics.
- Bypasses the throw at
  [src/cluster/GaleraCluster.ts](../../src/cluster/GaleraCluster.ts), the final
  `throw error` of `query`, entirely.

## Key prefix override

Because `init()` builds its own prefix,
`${clusterName}_${redisSettings.keyPrefix}`
([src/Redis/Redis.ts:19](../../src/Redis/Redis.ts#L19)), two
`GaleraCluster` instances pointed at the same Redis server with
different `clusterName` values cannot collide on keys, even if their
SQL hashes happen to match. The combined prefix is also what
`clearAll()` matches against (see below), so each cluster's clear is
scoped to its own keys. That holds for clusters in separate processes. In
one process the clusters share the singleton: its client and its prefix
are those of the last `createPoolCluster` that passed a `redisInstant`,
see [../architecture.md](../architecture.md#singletons).

The prefix lives on a copy of the settings that the singleton keeps.
`config.current.redis.keyPrefix` stays as the app set it, so calling
`init()` again with the same settings prefixes the cluster name once.

## `clearOnStart`

[src/Redis/Redis.ts:24-34, 36-43](../../src/Redis/Redis.ts#L24).

When `redis.clearOnStart` is `true`
([src/configs/schema.ts](../../src/configs/schema.ts) —
default `false`), the `'ready'` handler invokes `clearAll()`:

1. `this.redis.keys(keyPrefix + "*")` — scans for every key under the
   combined `${clusterName}_${prefix}` namespace.
2. Pipelines a `DEL` for each match and executes the pipeline.

Only keys matching the prefix are deleted; the rest of the Redis
database (other clusters, other applications) is untouched. The
operation runs once per `'ready'` event, so a reconnect that re-fires
`'ready'` would also re-clear — relevant if you treat
`clearOnStart` as a one-shot.
