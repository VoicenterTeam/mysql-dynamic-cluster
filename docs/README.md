# mysql-dynamic-cluster — documentation (V3.0)

This directory documents the V3.0 line of `@voicenter-team/mysql-dynamic-cluster`.
Agents pick up context from [`../CLAUDE.md`](../CLAUDE.md) (added in Task 17);
this index is for humans browsing `docs/` directly.

## Start here

If you're new to the project, read in this order:
1. [glossary.md](glossary.md) — terms used everywhere (Galera, wsrep, validator, …)
2. [architecture.md](architecture.md) — system overview and lifecycle
3. [configuration.md](configuration.md) — how settings flow from `createPoolCluster` through validation to runtime
4. [subsystems/cluster.md](subsystems/cluster.md) — the orchestrator and query flow

## Foundation

- [architecture.md](architecture.md) — boot and runtime diagrams, singletons, and the connect/disconnect lifecycle.
- [configuration.md](configuration.md) — zod schema, strict validation, `Settings.mixSettings` merge order, defaults.
- [configuration.md, moving from `timerCheckRange` and `timerCheckMultiplier`](configuration.md#moving-from-timercheckrange-and-timercheckmultiplier): the migration note for an app on the legacy health check settings that wants the `healthCheck` block.
- [events.md](events.md) — catalog of cluster and pool events, their payloads, and the array-wrapping listener quirk.
- [sql-assets.md](sql-assets.md) — hashing-database tables, routines, capacity caps, and SQL path resolution.
- [testing.md](testing.md) — Jest layout, which suites run, and the four stale suites that still fail to compile.
- [known-issues.md](known-issues.md) — catalogued bugs/footguns with file:line refs, each with a suggested fix or a fixed-in status.
- [branch-divergence.md](branch-divergence.md) — side-by-side of `dev` vs V3 API shapes and what stayed the same.
- [glossary.md](glossary.md) — short defs: Galera, validator, load factor, hashing, OpenTelemetry metric terms.
- [releasing.md](releasing.md): how a release is cut: version bump, npm config check, dry run, registry and tag.
- [node-api.md](node-api.md): the node API: `getConnection`, `ready`, `failWaiting`, `getPoolStats`, `nodes`, and who owns a connection. It also has `firstReady` and `checkError`, and `withConnection`, which runs several statements on one connection with the handling of `query()` around them.

## Subsystems

- [subsystems/cluster.md](subsystems/cluster.md) — `GaleraCluster` orchestration, pool selection, and query flow.
- [subsystems/pool.md](subsystems/pool.md) — `Pool` lifecycle, query callback chain, multi-statement txns, events.
- [subsystems/health-and-scoring.md](subsystems/health-and-scoring.md) — `PoolStatus`, `Validator`, `LoadFactor`.
- [subsystems/cluster-hashing.md](subsystems/cluster-hashing.md) — service-to-node pinning, hashing DB, pool ordering.
- [subsystems/redis-cache.md](subsystems/redis-cache.md) — key derivation, TTL, stale fallback, `clearOnStart`.
- [subsystems/metrics.md](subsystems/metrics.md) — OpenTelemetry metrics, attributes, enabling an exporter, pm2 migration table.
- [subsystems/logger.md](subsystems/logger.md) — console logger, app-supplied `logger`, `LOGLEVEL`.
