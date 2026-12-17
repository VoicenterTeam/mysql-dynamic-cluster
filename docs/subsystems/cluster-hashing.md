# Subsystem: `ClusterHashing`

`ClusterHashing` is the sticky-routing layer that sits next to
`GaleraCluster`. Its job is to remember, for every `serviceId` the
caller passes into a query, which pool last successfully served that
service, and to bias subsequent routing decisions toward the same pool.
The motivation is read-skew minimisation across a Galera cluster: a
read that follows a write for the same service should land on the node
the write hit, so the application is not exposed to inter-node
replication lag.

The mapping is stored in a small helper database on the cluster itself
(`${clusterName}_${dbName}`) and cached in-memory. Reads are served
from the in-memory cache; writes go to both the cache and the helper
database. A periodic timer refreshes the cache so that mappings made by
other consumers — different processes, different node fleets — converge
in this process as well.

Source: [src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

Companion docs:

- [cluster.md](cluster.md) for the `GaleraCluster` orchestrator that
  instantiates and consumes this subsystem.
- [../sql-assets.md](../sql-assets.md) for the helper-database schema,
  routines, version row, and capacity caps.
- [../known-issues.md](../known-issues.md) for outstanding bugs in the
  current implementation (referenced in-line below).

## Construction

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

The constructor takes `(cluster, clusterName, options:
IClusterHashingSettings)` and pulls two values off `options`:

- `_nextCheckTime` ← `options.nextCheckTime` (default `5000` ms; see
  [src/configs/schema.ts](../../src/configs/schema.ts)).
- `_database` ← `` `${clusterName}_${options.dbName}` ``
  ([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)).

The internal map `_serviceNodeMap` is a `Map<number, number>` keyed by
service id and valued by pool id
([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)).
A `Timer` wrapper is created bound to `_checkHashing` but not started;
`connect()` is what actually kicks the timer off
([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)).

`_databaseVersion` is the hard-coded constant `1`
([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)).
Bumping it drops and rebuilds the schema (emptying `node_services`), and an
older version sharing the schema would see a different number and drop it
back on its next start. So schema changes must stay backward compatible and
go into `_upgradeInPlace()` instead, which runs when the version matches.
Since 3.2.2 it:

- widens `node.port` to `smallint unsigned` (`ALTER TABLE ... MODIFY`) if
  `information_schema.COLUMNS` shows it signed (ports above 32767 were
  rejected);
- recreates `FN_GetServiceNodeMapping` if `information_schema.ROUTINES`
  shows it missing or without `READS SQL DATA` (MySQL 8 error 1418 with
  binary logging on);
- recreates `SP_NodeInsert` if its `_Port` parameter is not unsigned.

Since 4.0.0 the schema name of the three `information_schema` checks is
bound by the server: through `cluster.execute()` until #179, on the pool
of the setup run since.

Each step is checked first, only widens or recreates with the same
signature (so 3.2.1 instances keep working against the result), drops no
data, and logs and moves on if it fails (it is retried on the next start).
A routine is briefly missing between its `DROP` and `CREATE`, since MySQL 8
has no `CREATE OR REPLACE PROCEDURE`; an old instance calling it in that
moment gets one logged error.
Bumping this constant is what forces existing deployments to drop and
recreate the helper schema on next boot.

## `connect()` — flow

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

`connect` does four things in order:

1. **Version check.** Calls `_isDatabaseVersionEquals()`
   ([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)):
   - Runs `` SHOW DATABASES WHERE `Database` = '...' `` to confirm
     the helper schema exists. An empty result returns `false`
     immediately.
   - Otherwise runs `SELECT version FROM metadata;` and compares the
     first row's `version` against `_databaseVersion`. Match returns
     `true`; anything else (mismatch, missing metadata, query throw)
     returns `false`.
2. **Drop + recreate on mismatch, upgrade in place on a match.** If the
   version check returned `false`, the helper schema is dropped
   (`DROP SCHEMA IF EXISTS ...`) and rebuilt via `_createDB()`. If it
   returned `true`, both are skipped and `_upgradeInPlace()` runs
   instead: it widens a column or recreates a routine where the schema
   needs it, and drops no data. A step of it that fails is logged and the
   run goes on (see `_databaseVersion` above, since 3.2.2).
3. **Insert nodes.** `_insertNodes()` registers every pool currently
   in `GaleraCluster.pools` into the helper database's `node` table
   ([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)).
4. **Prime cache and arm timer.** Awaits `_checkHashing()` once, on the
   pool of the setup run since #179; that method fetches the current
   service-to-node mapping, schedules itself to run again, and sets
   `connected` to whether the check succeeded
   (since 3.2.2 — before, `connected = true` was set regardless, so a
   missing function still reported connected).
   Until `connected` flips to `true`, callers of `getNodeByService` /
   `updateNodeForService` are short-circuited by guards in
   `GaleraCluster` (see below).

**One node for the whole setup (#179).** Every statement of steps 1 to 4
of a run goes to one pool: the pool whose connect passed first and so
started the run, or the first valid pool in the order of the settings when
that one is not valid any more. That covers the version check, the drop,
`_createDB` or `_upgradeInPlace`, `_insertNodes` and the first
`_checkHashing`. They go to that pool directly (`pool.query`, with the
values bound by the server for the procedure calls and the
`information_schema` checks), so they add no `query.duration` record, only
the `operation.duration` of the pool. A failed one is logged as
`cluster.query()` logs it, with the name of the pool and the code. The
three multi-statement payloads of `_createDB` go through
`pool.multiStatementQuery` instead: a failed one is logged with its
message alone. The run logs the name of its pool at `info`. The checks of
the timer after the run, and the first write of `updateNodeForService`,
still go through the cluster.

Before, each of these statements went to one node too, but not always the
same one. The three multi-statement payloads of `_createDB` ran on the
first valid pool, and all the others went through `cluster.query()` and
`cluster.execute()` with `maxRetry: 1`, to the best valid pool of the
moment. Galera applies DDL on the node that ran it before the statement
returns, and on the other nodes a little later. Under load the
`INSERT INTO metadata` then met a node that had no `metadata` table yet
(`ER_NO_SUCH_TABLE`, 1146), the run failed and hashing stayed off.

The run never moves to another pool. When the node of the pool goes down,
every statement left fails at once, where a node that went silent would
hold each of them for the connect timeout. Down means that the pool is not
valid and the last statement of the run failed. A pool that turns invalid
while its node still answers, such as after one check with too many
running threads, finishes the run. With the node down:
- In the version check, the drop or `_createDB` that ends the run, with
  hashing off until the next `connect`. The drop goes to no other node, so
  a version read that failed with its node drops no schema elsewhere.
- In the upgrade steps and the node rows it is logged and the run goes on,
  and the first check goes through the cluster, so hashing comes on with
  the schema that was there. The steps and rows left are done at the next
  start.

With no valid pool the version check logs "No valid node to create the
hashing database on" and returns `false`, the drop throws the same error,
and the run ends there with hashing off.

Since 4.1.1 a second `connect` while one runs gets the promise of the
first, so the steps run once. After `stop()` the next `connect` starts a
run of its own, see [`stop()`](#stop).

Any thrown error in steps 1-3 propagates out of `connect`; `GaleraCluster._enableHashing`
([`_enableHashing`](../../src/cluster/GaleraCluster.ts))
catches and logs it so a hashing failure does not abort
`GaleraCluster.connect`.

### `_createDB`

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

Three SQL bundles are loaded off disk via `_readFilesInDir`
([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)):

- `tables/` — `node`, `node_services`.
- `routines/` — `SP_NodeInsert`, `SP_NodeServiceUpdate`,
  `SP_RemoveNode`, `FN_GetServiceNodeMapping`.
- `metadata/` — the `metadata` table that holds the schema version.

The order of operations
([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)):

1. `CREATE SCHEMA IF NOT EXISTS ${database} COLLATE utf8_general_ci;`.
2. `multiStatementQuery` with one `DROP PROCEDURE IF EXISTS` per
   routine (`DROP FUNCTION IF EXISTS` for `FN_*` files). This makes the
   routine replay idempotent.
3. `multiStatementQuery` with the combined tables + routines payload.
4. `multiStatementQuery` with the metadata payload.
5. `INSERT INTO metadata (version) VALUES (${_databaseVersion});`.

Every step runs on the pool of the setup run (above) since #179. Since
4.1.1 steps 2 to 4 ran on the first valid pool in the order of the
settings. Hashing starts after the first pool that connected, which need
not be the first pool. With no valid pool, `_createDB` throws before
step 1 (since #179; before step 2 since 4.1.1), and a run of `connect()`
has thrown already, at the drop. Before 4.1.1 it used `pools[0]` whatever
its state.

The version row is inserted **last**: presence of the row is the
implicit success signal for the next `connect`.

The SQL files live under `assets/sql/create_hashing_database/`; see
[../sql-assets.md](../sql-assets.md) for the full schema, routine
signatures, and the column-width caps (TINYINT signed, max 127
nodes / 127 services). The asset paths are resolved against
`__dirname` and are fragile to build-output layout changes — see
[../known-issues.md](../known-issues.md) for the dist-depth issue.

### `_insertNodes`

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

Iterates `cluster.pools` and calls
`SP_NodeInsert(pool.id, pool.name, pool.host, pool.port)` for each,
on the pool of the setup run since #179, before that through
`cluster.execute()` since 4.0.0: the values are bound by the
server, so a node with `NO_BACKSLASH_ESCAPES` takes them too.
The procedure is idempotent — the `(ip, port)` unique constraint on
`node` means re-running this on an already-populated helper schema is
safe.

Since 3.2.2 each insert is awaited in order and a failure is logged.
Before, the `try/catch` wrapped a non-awaited Promise, so a rejection was
unhandled. See
[#6 in known-issues](../known-issues.md#6-clusterhashing_insertnodes-swallows-errors-silently).

## Periodic refresh — `_checkHashing`

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

Called once synchronously at the end of `connect()` and then
re-armed on a `_nextCheckTime` timer
([src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts)).
Each tick:

1. Bails if `_timer.active` is false (i.e. `stop()` has been called).
2. Runs `SELECT FN_GetServiceNodeMapping() AS Result;` against the
   helper database: the first check on the pool of the setup run while it
   is valid (#179), the checks of the timer through `cluster.query()` with
   `maxRetry: 1`.
3. Treats the returned `Result` as an `IServiceNodeMap[]` and writes
   every `(ServiceID, NodeID)` row into `_serviceNodeMap`.
4. Re-arms the timer via `_nextCheckHashing`.

Both the success and failure branches re-arm the timer, so a transient
query error does not stop the refresh loop. Failures are logged but
not propagated — callers continue to read from the last-good cache.

Note that `_checkHashing` only **adds** to `_serviceNodeMap`; it does
not remove keys. A service that was previously mapped but is no longer
returned by `FN_GetServiceNodeMapping` will keep its stale in-memory
entry until process restart.

## Write path — `updateNodeForService`

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

`updateNodeForService(serviceId, nodeId)` is called from
`GaleraCluster._queryRequest`
([`_queryRequest`](../../src/cluster/GaleraCluster.ts))
after a successful single-pool query, but only when both:

- `queryOptions.serviceId` is truthy, **and**
- `_clusterHashing.connected` is true.

The method runs `CALL SP_NodeServiceUpdate(?, ?)` against the helper
database, through `cluster.execute()` since 4.0.0, then writes the same `(serviceId, nodeId)` pair into
`_serviceNodeMap` so subsequent reads observe the update without
waiting for the next refresh tick. Errors are caught and logged; the
caller never sees a failure from the hashing write.

**A node that has not caught up (#185).** Galera applies the node rows and
the procedures of the setup on the other nodes a little after they
returned, so the first writes after a setup can reach a node that has not
applied them: `SP_NodeServiceUpdate` then fails with 1452 (no such node
row, the foreign key of `node_services`) or 1305 (no such procedure). On
those two codes, when the error came from another node and the pool of the
last setup run is valid, the write goes once more to that pool, as
`pool.query` with the values bound by the server. That pool has the rows
and the procedures, unless the setup did not write them, such as a node
row after the node of the setup went down, or the row of a host that got a
new id with the same ip and port, where `SP_NodeInsert` updates the row of
the old id. Then it answers with one of the two codes as well, and gets no
more second writes for that node until the next setup run: the first write
alone is sent and logged, as before #185. The procedure is an upsert, so a
second write is safe. A pass pins the service as above and logs a `debug`
line; a failure of that second write is logged at `error` with the name of
the pool and the code, as a failed statement of the setup is. The
cluster's own `Query failed in pool` line for the first write stays either
way. Before, the write was only logged, and the next query of that service
wrote again. Not covered: 1049, unknown database, from the `USE` of the
pool on a node that has not yet applied `CREATE SCHEMA`; the same lag,
rarer, and the next query of that service writes again.

The fallback service id (`0` / `${clusterName}_mdc`) inserted by
`GaleraCluster.query` when the caller supplies neither `serviceId`
nor `serviceName`
([`query`](../../src/cluster/GaleraCluster.ts))
is falsy, so the `if (queryOptions?.serviceId ...)` guard in
`_queryRequest` skips the write for unhashed traffic — only callers
that explicitly opt in by passing a non-zero `serviceId` (or a
`serviceName` resolvable to one) cause a pin.

## Read path — `getNodeByService`

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

`getNodeByService(serviceId)` is a one-line wrapper around
`_serviceNodeMap.get(serviceId)`. It returns the cached pool id or
`undefined` when no mapping is known. No I/O happens on this path —
reads are pure memory.

It is invoked exactly once per `query`, inside
`GaleraCluster._getActivePools`
([`_getActivePools`](../../src/cluster/GaleraCluster.ts)):

```ts
if (serviceId && this._clusterHashing.connected) {
    poolIdService = this._clusterHashing.getNodeByService(serviceId);
}
```

`poolIdService` starts as `-1`. If the guards fail (no service id, or
hashing not connected) or the map returns `undefined`, it stays at
`-1` and the downstream sort treats every pool equally.

## Effect on routing — `_getActivePools`

[`_getActivePools`](../../src/cluster/GaleraCluster.ts) and its helper
[`_validPools`](../../src/cluster/GaleraCluster.ts).

The pinning logic threads through three steps of active-pool selection:

1. **Filter and exclude the pin.** `_getActivePools` hands the pinned
   pool id to the helper that filters the pools:
   ```ts
   activePools = this._validPools([poolIdService]);
   ```
   `_validPools` keeps the pools that are valid and whose id is not in
   that list, so the pinned pool is out of the candidate set. Before
   4.0.0 the same filter was inline in `_getActivePools`.
2. **Sort by load score.** `_validPools` also sorts the remaining
   candidates ascending by `pool.status.loadScore`.
3. **Prepend the pin.** Back in `_getActivePools`, if the pinned pool id
   is non-negative, the pool can be found in `_pools` *and* it is valid,
   `unshift` it onto the front of the sorted list.

The consequence: a valid pinned pool always goes first, even if its
load score is the worst in the cluster. If the pinned pool is invalid
(failed validator) or otherwise missing from `_pools`, the query
falls back to the pure load-sorted order; nothing forces the query to
wait for the pinned node to come back. A pin is a *bias*, not a
constraint. The retry loop in `query`
([`query`](../../src/cluster/GaleraCluster.ts))
walks the resulting array left-to-right. When the pinned pool fails
before the statement went out, or answers 1047, the query moves on to
the next-best candidate. After an error reply, a timeout or a lost
connection it does not: the statement may have run on the pinned pool.
The rule is in [cluster.md](cluster.md#8-retry-loop).

The `isValid` check on the filter is what allows the pin to be
silently bypassed when the pinned node has been downgraded by
`PoolStatus` — see [health-and-scoring.md](health-and-scoring.md) for
that subsystem. Since 4.1.1 the prepend step checks `isValid` too, so an
invalid pinned pool is left out of the list and is never the first
attempt. Before, it was unshifted whatever its state, and a failure there
other than one before the statement went out, or 1047, ended the call.

## `stop()`

[src/cluster/ClusterHashing.ts](../../src/cluster/ClusterHashing.ts).

Disposes the refresh timer and sets `connected = false`. After `stop`,
`updateNodeForService` and `getNodeByService` are gated off at the
`GaleraCluster` call sites by the `_clusterHashing.connected` guard,
so they become no-ops. The `_serviceNodeMap` is **not** cleared —
calling `connect` again turns the timer back on and resumes populating
it. Before 4.0.0 a second `connect` left hashing off. A status check that
is still running at `stop` does not mark hashing as connected when it
ends, and logs nothing, also when `connect` ran again before it ended.
Since 4.1.1 a `connect` that is still in its schema steps at `stop`
returns before its status check, so it does not mark hashing as connected
beside the run of a later `connect`. That later run starts its schema steps
only once those steps ended, so the statements of two runs never
interleave. It can wait up to the query timeout of the stopped run for
them, when a statement of that run gets no answer. A run stopped before it
began its steps does none of them.

`GaleraCluster.disconnect` invokes `this._clusterHashing?.stop()`
as part of teardown
([`disconnect`](../../src/cluster/GaleraCluster.ts));
see [cluster.md](cluster.md) for the full shutdown order.

## Public API summary

| Member | Source | Notes |
| --- | --- | --- |
| `connected: boolean` | [ClusterHashing.ts](../../src/cluster/ClusterHashing.ts) | `true` only between a successful `connect()` and `stop()`. Read by `GaleraCluster._queryRequest` and `_getActivePools`. |
| `connect(passed?: Pool): Promise<void>` | [ClusterHashing.ts](../../src/cluster/ClusterHashing.ts) | Version-checks, recreates schema if needed, inserts nodes, primes the cache. `passed` is the pool whose connect passed: the setup runs on it while it is valid (#179). |
| `stop(): void` | [ClusterHashing.ts](../../src/cluster/ClusterHashing.ts) | Disposes the refresh timer. Leaves `_serviceNodeMap` intact. |
| `updateNodeForService(serviceId, nodeId)` | [ClusterHashing.ts](../../src/cluster/ClusterHashing.ts) | Writes the pin to both the helper db (`SP_NodeServiceUpdate`) and the in-memory cache. |
| `getNodeByService(serviceId): number` | [ClusterHashing.ts](../../src/cluster/ClusterHashing.ts) | Pure memory read; returns `undefined` when no mapping is known. |
