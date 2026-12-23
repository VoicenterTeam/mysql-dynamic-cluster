# Testing

This document describes the test layout of `@voicenter-team/mysql-dynamic-cluster` and — importantly — the current state of those tests against the V3 public API. See [architecture.md](./architecture.md) for the runtime layout the tests exercise and [configuration.md](./configuration.md) for the settings shape they should be using.

## Framework and commands

- Runner: **Jest 30** (`jest ^30.4.2`) with `ts-jest ^29.4.9` (see `devDependencies` in [package.json:50](../package.json#L50)).
- Node: running the suite needs Node 20 or later, because of the two `overrides` below. The library itself has no such floor. `tests/metrics/no-side-effects.test.ts` counts timers with `process.getActiveResourcesInfo()`, which needs Node 17.3 or later.
- `overrides` in [package.json](../package.json): `glob ^14.0.2` and `minimatch ^11.0.1` are dev-only and lift jest and test-exclude past the ranges they declare, for GHSA-3g3m-2fjr-6pw4 (glob) and GHSA-g3hv-75wg-m249 (minimatch). Remove them when jest and test-exclude declare patched ranges: delete the block, run `npm install` and check that `npm audit` shows neither advisory.
- Config: [jest.config.js:1](../jest.config.js#L1). Uses the `ts-jest` preset, `node` test environment, and a 5-minute per-test timeout (`testTimeout: 300000`).
- Scripts ([package.json:33](../package.json#L33)):
  - `npm test` runs `jest`.
  - `npm run coverage` runs `jest --coverage`. Coverage is collected from `src/**/*.ts` and `index.ts` (`collectCoverageFrom` in [jest.config.js](../jest.config.js)) and checked against the `coverageThreshold` in the same file: statements 79, branches 73, functions 78, lines 80. Measured with the suites that run: statements 84.89 %, branches 78.83 %, functions 83.41 %, lines 85.63 %. Each floor is the measured number less 5, rounded down. The command exits 1 either way, as `npm test` does, because of the four stale suites below. So a missed threshold does not change the exit code today: look for a line that starts with `Jest: Coverage for` in the output. There is none when the thresholds are met.
- The `tests/loads` directory is excluded from `npm test` via `testPathIgnorePatterns` ([jest.config.js:9](../jest.config.js#L9)). Load tests must be invoked explicitly (e.g. `npx jest tests/loads`).
- The build emits no source maps: `tsconfig.build.json` sets `sourceMap` to false. Jest compiles with `tsconfig.json` through ts-jest, which keeps them, so the stack traces of a test still point into the source.

## Layout

```
tests/
  timers.ts                      # recordTimers(): the timers a scenario started that still keep the process alive at its end, by an async_hooks hook. Timers other code starts before or ends meanwhile do not count, which a count of every timer of the process got wrong under load. Used by query-timer.test.ts and session-state.test.ts
  cluster/
    hashing.test.ts              # ClusterHashing wiring against a live cluster + helper schema (stale)
    hashing-upgrade.test.ts      # Hashing schema: backward compatible upgrade in place
    hashing-restart.test.ts      # Cluster hashing after stop(): a second connect, a check that ends late
    hashing-create-db.test.ts    # _createDB runs its statements on the first valid pool, and none when no pool is valid (#43); a setup run of connect() sends every statement to one pool, the one that passed or the first valid one, and the checks of the timer through the cluster; once its node is down nothing more goes to it, and no other node gets the drop (#179); the late first check of a stopped run changes nothing of the next one; updateNodeForService sends a write that failed with 1452 or 1305 on another node once more to the pool of the setup, and not again for a node whose row that pool lacks too; a late failure of that second write in a stopped run holds nothing back in the next one (#185)
    hashing-connect-overlap.test.ts # Two connect() calls of cluster hashing that overlap (#61): one shared run, a stop() during the schema steps, steps that never interleave; the status check with its timer off
    no-valid-pool-cache.test.ts  # GaleraCluster.query when no pool is valid: stale cache fallback
    named-values.test.ts         # object values: always escaped, an escapeNamedValues option ignored, the setting refused
    named-values-setting.test.ts # named values through createPoolCluster: escaped, the setting refused
    named-values-context.test.ts # where a :name stands (#131): replaced in code, kept in a comment, refused in quotes or backticks; a seeded differential test against sql-escaper's format(), MariaDB's /*M! among its symbols, which skips the texts format() refuses outright and still compares 20000
    comment-values.test.ts       # a value that adds /* or */ to a statement with /*+, /*!NNNNN, /*M! or /*!? anywhere (#134): refused with MDC_UNSAFE_COMMENT_VALUE before any node (the inputs of the reviews, text in a hint, ?, ??, :name, SET objects); any value written where such a comment holds a /* (a nested comment) or a string, identifier or comment opens inside it and runs past its end, refused with its own message; balanced quotes in a hint, /*! */ alone, values without them, a hint with no value written and execute() as before; the ? that sql-escaper 1.10 refuses itself (a */ in /*! */ or /*! 99999 */, a ? after /*M!) refused with MDC_UNSAFE_COMMENT_VALUE and its TypeError as the cause; the values written once (one toSqlString(), a later change to the values, the key of stale data)
    values-in-text.test.ts       # values in the text (#121): a ? in "...", a # comment and the other quotes left alone, ??, plain objects, toSqlString(); the text equals mysql2's format()/escape() over a matrix of values
    redis-database.test.ts       # The Redis cache and the database of a query (#206), real mysql2 on loopback and a Redis client that keeps its entries in a Map: the same text on two databases has two entries, fresh and stale; none, an empty option and the database of the pool share one; another `database` setting; hosts with a database of their own, the same or not, also after a retry and with no valid pool; no database at all keeps the key of before
    timezone.test.ts             # The timezone setting (#196): the values taken and given to every host (a leading space made a +), left out or undefined, the ones refused with their path (past a clock too), one on a host refused, undefined on a host kept, createPoolCluster fails. Real mysql2 on loopback with +02:00, Z, -05:30 and left out: the pool, the version login and the check connection get it, a connection of getConnection() has it, query() writes a Date of array, named, SET and IN (?) values in it, a DATETIME reads back in it, with a fake server that answers the session probe. Redis, with a client that keeps a Map: a cluster gets its own fresh and stale rows, and none of a cluster in another timezone or without one; the key without one is the text alone
    execute.test.ts              # execute() and the execute option on loopback: prepare, bound values, NO_BACKSLASH_ESCAPES, the probe that reads the session before values in the text (the sql_mode and the charset, #48) and the refusal with MDC_UNSAFE_CHARSET
    host-ids.test.ts             # Host ids: which id each host gets, with and without an id in the settings
    query-pool-order.test.ts     # The order query() tries its pools in: load score, the pool of the service first
    two-clusters.test.ts         # Two clusters of createPoolCluster in one process, real mysql2 on loopback (#86): the pool, check and query lines of each go to its own logger at its own level, also after the second was made; the module logger follows the last call; the query, operation, health-check, connection and node-gauge points of each carry its own clusterName; one cluster alone logs and records what it did before; a validator error and disconnect() go to each cluster's own logger and Redis to the module logger; disconnect() closes the shared Redis client only for a cluster with redis enabled; cache lookups and the wait metric carry each cluster's name
    retry-skip.test.ts           # A retry skips a node that is no longer valid (#151), over fake pools: not asked, no step, a debug line, not a try for maxRetry, the last error when none is left, stale Redis, execute: true
    query-error.test.ts          # What a failed query() rejects with, real mysql2 on loopback: the mysql2 error, nodeId, errors, MDC_NO_NODE_AVAILABLE
    query-error-edges.test.ts    # The same over fake pools: one error from two nodes, a frozen error, a non-object, the stale cache
    query-error-log.test.ts      # The log line of a failed attempt (#106): one per node tried; an error whose message, errors, code or errno cannot be read, a Proxy that throws included, does not change what the call rejects with
    query-error-metric.test.ts   # The query-duration point of an error whose code or errno cannot be read (#106)
    format-sql-metric.test.ts    # A value that throws while it is written into the text, or an object of values that throws while its placeholders are checked (#48): recorded once as a failed query, before Redis, the service name and the nodes
    query-retry.test.ts          # Which nodes one query() sends its statement to (#87), real mysql2 on loopback: an error reply, a timeout or a connection lost after the statement went out end the call; a refused connection, a failed USE, 1047 and a refused login
    query-retry-sent.test.ts     # sent on the outcome and the error of Pool.query(), and which errors let query() try the next node: 1047, retryNotReady, a hashing update that throws
    query-signal.test.ts         # The signal option of query() (#89), real mysql2 on loopback: already aborted, not an AbortSignal, an abort while queued, during the USE, the reset, or right after the connection arrived, and a signal without a reason (already aborted, while queued, during the statement)
    node-api.test.ts             # Node API over fake pools: getConnection, failWaiting, getPoolStats, nodes
    node-api-public.test.ts      # Node API through createPoolCluster, before connect()
    node-api-loopback.test.ts    # Node API with the real mysql2 against its server class on loopback, getConnection with a signal included
    with-connection.test.ts      # withConnection() (#199), real mysql2 on loopback with a fake node that keeps the user variables of each session: a CALL and the SELECT of its OUT parameter on one connection, the reset at release with no USE after it, execute binding, with no values too, values execute refuses as cluster.execute does, a hole included, with no prepare sent, and a throw of mysql2 at the send (sent false, no move), a toSqlString() that throws coming back untouched, values in the text refused while another statement is out, the values of conn.query in the timezone of the cluster and its refusals (quoted :name, unsafe comment, NO_BACKSLASH_ESCAPES set by fn, also in a batch whose reply is an error, which makes the next values read the session with the probe, and the one of every session of a server, which the first statement with values reads with the probe); the moves: a refused connection and a failed USE move, a refused login does not, 1047 on the first statement runs fn again on node 2, on the first of two sent at once or on the second one it does not, nor with retryNotReady false, where fn may go on on the same connection, nor an error of fn; the last node's error with nodeErrors, maxRetry, the pin update; 1644 released after its reset, a lost connection and a statement past its timeout destroyed at once, the first told to passive health, the timeout of each statement, packets out of order; a call after fn settled, a statement still out then, no unhandled rejection; an abort while fn runs with a string reason (the destroy gets no argument), in the queue, as the borrow resolves, before the call, and no listener left after a call that resolved or rejected; the refusals before any node; the metric records; #202: a second call on one connection sends no USE and no probe, a USE in fn brings USE back on the next call, values in the text first send the probe and what fn sends meanwhile waits in call order, values in the text after a header or while that probe is out, a server with NO_BACKSLASH_ESCAPES, 1047 on that probe (fn runs again, sent false; with retryNotReady false no move), on it after fn sent a statement (no move, the statements behind it still go) and on the statement after it, that probe past its timeout, packets out of order, a lost connection and a throw of mysql2 at its send, an abort and the end of fn while it is out, no unhandled rejection; #48: a session that reads gbk while mysql2 sends utf8mb4 refuses values in the text with MDC_UNSAFE_CHARSET and no other node, execute still runs, an error reply makes the charset unknown so the probe reads it again, and a header that told the sql_mode still leaves the charset to the probe
    node-down-queue.test.ts      # A node that goes down fails the calls that wait for its connections (#98), createPoolCluster over a fake mysql2: a query() or execute() that waits at node 1 runs at node 2, with its onStep and onTiming; with maxRetry 1 each call rejects with an MDC_NODE_DOWN of its own; getConnection() rejects with it and asks no other node
    get-connection-signal.test.ts # getConnection({ signal }) over fake pools: what counts as a signal, already aborted, the reason, nodeId
    ready.test.ts                # cluster.ready: pass, fail, never rejects, one promise per connect(); connect() as before
    ready-unhandled.test.ts      # cluster.ready and firstReady leave no unhandled rejection, in a clean Node process
    first-ready.test.ts          # cluster.firstReady: first pass, none pass, never rejects, one promise per connect()
    connect-edges.test.ts        # connect() (#61): a cluster without hosts, a pool that rejects with no Error or with a value that is not text, a second connect() without disconnect(), a second cluster.disconnect() (#180), the pool that passed first handed to the hashing (#179)
    check-error.test.ts          # checkError over fake pools: nodes(), the results of ready and firstReady
    check-error-loopback.test.ts # checkError with the real mysql2 on loopback: refused login, timeouts, reconnect
    health-check-refusal-loopback.test.ts # A healthCheck node whose login the real mysql2 sees refused on loopback: down at once, the next login after authRetryInterval, a refusal held back past the timeout
    passive-health-loopback.test.ts # Passive health with the real mysql2 on loopback: a refused connection, a connection dropped under a query, a deadlock, a refused login. Behind a TCP proxy, with ten connections per pool: idle connections the path forgot, a path that resets or swallows everything, a process that stalls past the connect timer. By name: a name that resolves to an address with no route, for a real ENETUNREACH of a call and of the check after it, with pools that hold a connection and with pools that hold none, and a path that swallows new connections only. The check connection: a pool at its limit, connect and disconnect, a connection lost while idle or forgotten by the path, a check that times out, a process that stalls past the check timer. The repro of #98 scaled down: two nodes behind proxies, the path of one swallows new connections, twelve queries at once, and the queries that waited at that node are answered by the other one less than 450 ms after it went down
    idle-ping-loopback.test.ts   # The ping of the idle pooled connections with the real mysql2 behind a TCP proxy on loopback: a path that forgets a flow after 1500 ms and a pause of 3 s of real time, a connection the path forgot before its ping, by a reset and by silence, the app drawing a connection whose ping is out, a node without the block, a cluster with the block on one host only, an `idleCheckInterval` Node runs every millisecond, disconnect with a ping that has no answer and with one answered within the 2 s of the logout (#102), disconnect and connect
    query.test.ts                # GaleraCluster.query() shapes: no values, scalar, array, named, timeout (stale)
    query-timer.test.ts          # The time limit of a command (#120), real mysql2 on loopback: no timer left after an abort or a lost connection (statement, execute, USE, the session probe, multiStatementQuery), the timeout error and outcome, a negative timeout refused
    kill-on-abort.test.ts        # killOnAbort (#219), real mysql2 on loopback: after an abort at statement, KILL QUERY with the thread id of the call on another connection, the call settled after its answer; query() and execute(); no kill without the option or before the statement went out; gone, timed out and failed; the kill connection closed; a disconnect() ends a kill that is out as failed, and an abort after it sends none; the kill bound at most 10 s; a value that is not a boolean refused
    kill-on-abort-lent.test.ts   # killOnAbort of withConnection() (#219), real mysql2 on loopback: an abort while a statement of fn is out sends KILL QUERY with the thread id of the lent connection on another connection, the statement out rejects at once and the call after the answer, the attempt recorded with step kill; the same for the session probe of a conn.query() with values in its text; no kill without the option, with false or null, or between two statements of fn; gone, timed out at the timeout of the call and at 10 s, and failed in the outcome and the info line; a disconnect() ends a kill that is out as failed, and an abort after it sends none; a value that is not a boolean refused before any node
    query-step.test.ts           # onStep (#140), real mysql2 on loopback: the steps of a call on a fresh connection, of one that waits for the one connection, probes, prepares and runs, of one that fails without sending on node 1 and runs on node 2, of one node 1 answers with 1047; two failed probes then a good one, queue and probe again for each connection; statement told once mysql2's query() or execute() returned; an abort inside onStep at each step and at the queue after a failed probe, with its connection; what onStep throws or rejects with, a warning per call; a value that is not a function, null, the refusals before any node, a Redis hit, getConnection() and multiStatementQuery(); onTiming beside it, and the last onStep equal to what onTiming reports in every scenario, an abort during the login after a failed probe included
    query-timing.test.ts         # onTiming (#122), real mysql2 on loopback: the step and the time queued of a call that waits for the one connection, is aborted queued, probing, preparing or running, a USE that times out on two nodes, probes that fail, stale Redis data; what onTiming throws or rejects with, an unhandled rejection checked in a clean Node process; null; the calls that ask no node
  configs/
    settings.test.ts             # Settings schema: defaults, strict validation, mixSettings, no env reading
    settings-guard.test.ts       # createPoolCluster with settings that are not an object
  metrics/
    no-side-effects.test.ts      # Requiring the package has no side effects
    otel-metrics.test.ts         # OpenTelemetry metrics recorded by the cluster, the step of an attempt and its wait for a connection included
    pool-metrics.test.ts         # Pool connection metrics read at collection: values, attributes, connect and disconnect
    server-attributes.test.ts    # metrics.serverAttributes (#160): the schema, one cluster with it false has no server.address, server.port or db.namespace on any point and the id as pool name of a host without a name, Pool.name stays host:port, two clusters in one process in both orders; every instrument of MetricNames must make a point
    health-metrics.test.ts       # Health-check metric and node gauges: every result, the timeout of the check by its name (#210), what records nothing, the gauge values
  pool/
    flags.test.ts                # The flags pool setting reaches mysql2's createPool
    tls-public-key.test.ts       # ssl, serverPublicKey and allowPublicKeyRetrieval: the schema takes the types mysql2 takes and refuses others by path, allowPublicKeyRetrieval true by default, a host overrides, each host its own ssl object; real mysql2 on loopback: the pool, the version login, the check connection, the kill connection and a connection of getConnection() get them; ssl reaches createPool and the kill connection; a Pool without the schema gives true
    auto-flags.test.ts           # Flags picked from the server greeting: the rule, the pool, the log lines
    server-greeting.test.ts      # The probe login against mysql2's own server class on loopback
    probe-timer.test.ts          # The 2 s close timer of the probe: length, unref, cleared on a clean end
    auto-flags-loopback.test.ts  # The real Pool on loopback: which capability each login announces
    idle-defaults.test.ts        # Idle connection defaults in the settings schema
    multi-statement.test.ts      # Pool.multiStatementQuery: order, commit, rollback
    query-hygiene.test.ts        # Pool.query error paths and availableConnectionCount
    query.test.ts                # Single-pool round-trip: connect, query, disconnect, query timeout (stale)
    reaper.test.ts               # IdleConnectionReaper: the age rule
    reaper-forget.test.ts        # What the reaper forgets (#102): a connection the age rule closed while its ping was out, one mysql2 took out of its free list by itself
    idle-ping.test.ts            # The ping of the idle pooled connections of a healthCheck node: the reaper alone, then a Pool over a mysql2 the test drives. Which connections get a ping, what a ping ends with, its limit, the app drawing the connection, stop and start with the 2 s a connection whose ping is out gets for its logout and a timer that keeps no process alive (#102), the pace of the ping for an `idleCheckInterval` below 100 or above 2147483647, the warn line of a pool whose ping closes connections, at most one per 10 minutes (#102), no event, no metric, no check
    status-invalid.test.ts       # PoolStatus.checkStatus validity
    status-missing-key.test.ts   # A status key missing from SHOW GLOBAL STATUS
    check-failed-event.test.ts   # pool_check_failed: the payload, every failed check, a listener that throws
    check-failed-event-public.test.ts # pool_check_failed through createPoolCluster and cluster.on
    check-loop.test.ts           # Health check loop: stop and start, a check that ends late, odd errors
    check-error.test.ts          # PoolStatus.checkError: what it holds, when it is set and cleared, odd errors
    check-error-paths.test.ts    # Every way a check of a real Pool fails, and what checkError holds after each
    reconnect-checks.test.ts     # A pool connected, disconnected and connected again is checked again
    health-check-legacy.test.ts  # Health check of the legacy mode: waits, timeout, down and up, time to leave rotation
    health-check.test.ts         # Health check with a healthCheck block: interval, timeout, fall, rise, refused logins, authRetryInterval and its slow pace, settings, timing
    check-connection.test.ts     # The check connection of a healthCheck node against a mysql2 the test drives: its options and flags, what a check sends, kept or dropped, the one new connection after a loss, the new connection after a call of the app that could open none, the timeout and its turn of the event loop, connect and disconnect, the operation metric
    check-connection-loopback.test.ts # The check connection with the real mysql2 on loopback (#97): two checks on a connection that still logs in, the debug line of a check on a new connection
    lifecycle.test.ts            # Pool lifecycle (#61): a disconnect() during the check of a connect(), pool_connected and pool_disconnected listeners that throw, Events.emit with listeners that throw, the log line of failWaiting(), a second disconnect() (#172)
    lifecycle-loopback.test.ts   # The same with the real mysql2 on loopback: acquire, release and connection listeners that throw, cluster.disconnect() with a listener that throws, idle connections the server closed, a second disconnect() of a pool and of a cluster, and one during the server-version step of a connect() after a disconnect() (#172)
    passive-health.test.ts       # Passive health of a healthCheck node: the four kinds of error from query, transaction and getConnection, the check that opens a new connection for one it lost, once, the check that asks on a new connection after a call that could open none, the check that finds no route itself and counts toward fall, what never counts, one check at a time, fall and rise, passive false, the legacy check, timing
    node-api.test.ts             # Pool.getConnection, failWaiting and stats over a mocked mysql2 pool
    node-down-queue.test.ts      # A node that goes down fails the requests that wait for its connections (#98), over a mocked mysql2 pool: every way down in both modes fails a waiting getConnection(), query(), execute and transaction, each with an MDC_NODE_DOWN of its own; passive health starts no check for it; the status query of the legacy check keeps its place and counts no failure, and one mysql2 wrapped asks again and is not failed either; a queue without shift() or one whose shift() throws leaves the check going; probe: false passed by PoolStatus alone; a lent connection and a running statement are left alone; a node that is down, no waiting request and disconnect() do nothing
    get-connection-signal.test.ts # Pool.getConnection with a signal over a mocked mysql2 pool: queue, login, listener, reason
    borrow.test.ts               # Borrow with the real mysql2 on loopback, counting the commands of the server: the probe after probeIdle and its timeout, the ping of the reaper, a failed probe, an abort during it, the health check that is never probed, resetAfterStatements, packets out of order, the reset at release() of getConnection(). A wall-clock upper bound is the least time of the slower path its row rules out, such as a second probeTimeout, and a path with no timer of its own gets the margin of a one-second timer. The two rows of a node cut off during the probe count new pooled connections of node 1 in its mysql2 pool, not logins at the server: the first one's checks open new connections and drop one whose login outlasts their timeout (#178)
    disconnect-reset.test.ts     # disconnect() while a reset is out (#193), real mysql2 on loopback: the pool ends once a slow reset is answered, its statements closed and then the logout, with no release event after pool_disconnected; within resetTimeout for one never answered; a query meanwhile fails with Pool is closed. and is not sent, also with a free connection; a call that waits fails at once, and gets no new connection when a reset destroys a connection; at once with no reset out. The lasting 'error' listener: the closes of a reset that starts during the wait and is answered after end(), and two closes of a statement on a connection the app holds across disconnect(), throw nothing and are debug lines
  toolchain/
    compiler.test.ts             # The compiler parses the syntax zod 4 needs; every import resolves through exports maps
    declarations.test.ts         # The built declarations export the node API types, the types of onTiming and of withConnection, and type the healthCheck block, checked by compiling an app
  utils/
    logger.test.ts               # Logger: levels, console default, app-supplied logger
    logger-injection.test.ts     # A logger passed to createPoolCluster
    redis-init.test.ts           # Redis.init: the key prefix, the settings left as they were
    service-names.test.ts        # ServiceNames.getID: the name is passed as a value
    settings.test.ts             # Merge of user settings + defaults via Settings (stale, dev API)
    utils.test.ts                # Pure-unit tests for Timer and Utils.clamp
    timer.test.ts                # Timer: one pending run, dispose, activate
  galera/                        # The Galera contract suite, see "The Galera rig". Skipped unless MDC_TEST_GALERA is set
    support.ts                   # Shared by the suites: describeRig (skip, one suite at a time), the env file, root connections, until()
    rig.test.ts                  # Smoke test of the three-node Galera rig: connect, each node answers, wsrep_cluster_size is 3, no error logged
    comment-values.test.ts       # Contract test of #134 on MySQL 8.0.42: a value with */ inside /*+ */ (two positions) or /*!99999 */, a comment nested in /*!99999 */, a /* value in it, a version written by a value and a /* in a string of /*!99999 */ add a column on the server; query() refuses the values with ? and with :name; a hint with a number still runs
    kill-on-abort.test.ts        # Contract test of #219 on MySQL 8.0.42, one node: with killOnAbort a long SELECT, also one inside fn of withConnection(), and an UPDATE that waits for a row lock no longer run once the call settled, and the row stays as it was; without it the SELECT runs on
    bound-values.test.ts         # Contract test of #91 on MySQL 8.0.42: hostile strings through execute() under the default mode, ANSI_QUOTES and NO_BACKSLASH_ESCAPES, query() refused under the last, also on a new connection under the global mode; cluster hashing (from dist/, as root) registers its nodes
    charset-values.test.ts       # Contract test of #48 on MySQL 8.0.42, one node and one connection: after a SET NAMES gbk with the session tracking of character_set_client on or off, execute() returns each value as one row, and query() returns rows when the session tracked the charset, and also when it did not (mysql2 3.26.2 reads the charset back after a SET NAMES it sees), and is refused with MDC_UNSAFE_CHARSET after a SET NAMES mysql2 does not see (EXECUTE of a prepared one) on a session that does not track it
    timezone.test.ts             # Contract test of #196 on MySQL 8.0.42, per node, with timezone 'Z', -05:30 and left out (-05:30 tells the setting from 'local' at any offset of the process; run it with TZ=Asia/Jerusalem too): the pool, the version login and the check connection get it; query() sends and execute() binds a Date in it; a DATETIME reads back in it through both; a connection of getConnection() has it; a row written with the Date holds its text on another node
    node-drops-out.test.ts       # #87, #90: a node isolated with gmcast.isolate=1 answers 1047, the call answers from another node; back and Synced, the node is used again
    double-write.test.ts         # #87: write_then_fail() and write_then_sleep() (timeout 1000) reject and leave one row each
    left-open-transaction.test.ts # #90, #93: a transaction left open by a query or by a getConnection() caller is gone for the next caller, its row lock free
    no-database.test.ts          # #186: a pool with no database. A query with none, after one on a database or a USE of a getConnection() caller, runs on that database, with no USE of an empty name; an execute() prepared before the app's own USE runs where a text query does; cluster hashing drops a schema at another version and builds it again
    dead-connection.test.ts      # #93: a pooled connection whose path went silent is replaced after 1 s idle, the write runs once on a new connection
    with-connection.test.ts      # #199: withConnection() reads OUT parameters of a real procedure through CALL and SELECT @x, the next caller sees neither @x nor the transaction fn left open, a write runs once, and a node isolated with gmcast.isolate=1 hands fn to another node within one call; #202, on one node with one connection: the OUT-parameter call twice sends no USE and no probe, a USE in fn makes the next call send USE and run on the pool's database, values in the text after the reset send one probe
  loads/
    load.test.ts                 # Manual load harness; ignored by jest config (stale)
```

## The Galera rig

`tests/rig/galera.sh` runs three nodes of `codership/mysql-galera:8.0.42` in docker, for suites that need a real Galera cluster. The image must be on the machine already: the script never pulls or builds. Three nodes, because with two, isolating one leaves no primary component to fail over to.

```
bash tests/rig/galera.sh up       # prints the path of the env file when all three nodes are Synced
npm run build                     # bound-values.test.ts loads dist/ for cluster hashing
MDC_TEST_GALERA=1 npx jest tests/galera
bash tests/rig/galera.sh down     # removes containers, network and state; safe to run twice
bash tests/rig/galera.sh status   # one line per node
```

- `up` returns when each node reports `wsrep_cluster_size = 3`, `wsrep_cluster_status = Primary` and `wsrep_local_state_comment = Synced`. After `MDC_RIG_TIMEOUT` seconds (default 240) it names the node that is not ready, prints the tail of its log and exits 1.
- Each node is published on a random port of 127.0.0.1 only, on the user-defined network `mdc-rig-net`. The passwords are generated at every `up` and stay in the state dir (mode 700, under `${TMPDIR:-/tmp}`), which `down` removes. `down` and `up` leave a `MDC_RIG_STATE` directory alone unless it holds the marker file `.mdc-rig` that `up` writes, and `down` kills the node processes only of a directory with that marker.
- The env file (`MDC_GALERA_HOST`, `MDC_GALERA_PORT1`..`3`, `MDC_GALERA_USER`, `MDC_GALERA_PASSWORD`, `MDC_GALERA_DATABASE`, and `MDC_GALERA_ROOT_PASSWORD` for a suite that must create a schema with stored routines: the app user owns only its database, and with binary logging on only root may create a function) is `${TMPDIR:-/tmp}/mdc-rig-state/rig.env`. The suites read it. Set `MDC_RIG_ENV` to move it, for `up` and the jest run alike. Its first line says the rig wrote it: `down` removes only such a file, and `up` refuses to write over a file without that line.
- Without `MDC_TEST_GALERA` the suites under `tests/galera` are skipped, so `npm test` needs no docker.
- Other settings: `MDC_RIG_IMAGE`, `MDC_RIG_NAME` (prefix of the containers and the network, default `mdc-rig`), `MDC_RIG_STATE`.
- The nodes use the package's default settings and no server settings beyond what Galera needs to form a cluster.

`MDC_RIG_DOCKER_RUN` is the command that starts a node, default `docker run`. A node runs in the foreground, in the background of the script, with its output in `<state dir>/node<N>.log`. On the shared CI machine a bare `docker run` is refused, and the container must go through the slot:

```
export MDC_RIG_DOCKER_RUN="bash $HOME/ci-box/tests/slot.sh docker run"
npm run build
bash tests/rig/galera.sh up
MDC_TEST_GALERA=1 ~/ci-box/bin/lane-cpus npx jest --maxWorkers=6 tests/galera
bash tests/rig/galera.sh down
```

On that machine `up` takes about a minute, the suite under half a minute and `down` a few seconds, see the table at the end of this section.

### The contract suite

Each suite in `tests/galera` runs a cluster with the package's default settings, as the app user, with cluster hashing off (the app user may not create its schema; `bound-values.test.ts` and `no-database.test.ts` run their hashing part as root). None changes a pool setting, apart from `bound-values.test.ts` (one connection and a health check ten minutes apart, so every call runs in the session its `SET` changed) and `no-database.test.ts` (one connection and no database); `write_then_sleep()` is called with a query `timeout` of 1000, and the `INSERT` of `dead-connection.test.ts` with a signal of 10 s. So they check the defaults: `probeIdle`, `probeTimeout`, `resetTimeout`, `errorRetryCount` and the legacy health check. Tables and routines are made as root on a connection of its own, and dropped at the end.

| Suite | Scenario | What it proves |
| --- | --- | --- |
| `node-drops-out.test.ts` | `SET GLOBAL wsrep_provider_options = 'gmcast.isolate=1'` on the node the cluster asks first. The cluster asks again until the node sees it is out of the primary component, about 6 s later. Then `isolate=0`. | The first call after the drop gets 1047 from that node and answers from another node within the same call, in under 1 s (#87, #90: no change of user that waits for its timeout). Once the node is Synced again, the cluster's next check takes it back and `getConnection()` hands it out. The statement reads a table: a node out of the primary component still answers `SELECT 1` and `SELECT @@hostname`. |
| `double-write.test.ts` | `write_then_fail()` inserts a row, then `SIGNAL`s. `write_then_sleep()` inserts a row, then sleeps 3 s, called with `timeout: 1000`. Three nodes valid. | Each call rejects (errno 1644, or `PROTOCOL_SEQUENCE_TIMEOUT` after 1 s), with `sent: true` and an empty `errors`, and leaves one row, counted with `wsrep_sync_wait = 1` after the sleep is over. Earlier releases wrote two rows each (#87). |
| `left-open-transaction.test.ts` | One node. A `CALL` that leaves a transaction open with a row lock, and a `getConnection()` caller that does the same and calls `release()`. | The next caller on that connection gets reply headers without the in-transaction bit, and another session takes the row lock at once with `FOR UPDATE NOWAIT` and reads the value as it was: the reset rolled the transaction back (#90 for the query, #93 for the lent connection). |
| `dead-connection.test.ts` | A TCP proxy in front of node 1. After a call through it, the proxy goes silent on the open flows, without a close on the client's side. 1.1 s later, an `INSERT` of `CONNECTION_ID()`. | The call resolves, the row is there once, and the connection id in it is higher than any id the node had before the cut: the idle connection failed its ping and the write ran on a new connection (#93). |
| `bound-values.test.ts` | Hostile strings under the default mode, `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES`; `query()` with values refused on a new connection of a node whose global `sql_mode` has `NO_BACKSLASH_ESCAPES` (restored after); cluster hashing as root, which drops its schema first so each run takes the create path of #179, and reads the node rows on each node with `wsrep_sync_wait = 1`. | See #91. |
| `charset-values.test.ts` | One node, one connection, `useClusterHashing: false`. A `query()` with values first, so the pool reads the session. Then three sessions go to gbk: `SET NAMES gbk` with `session_track_system_variables` at its default, so the reply tells mysql2; `SET NAMES gbk` with tracking set to an empty string first, so mysql2 learns it by reading the charset back; and `EXECUTE` of a prepared `SET NAMES gbk` with tracking off, which mysql2 does not see. | Each session reads gbk. `execute()` returns each of two values as one row with one column on each session, and `SELECT 1` still runs. On the first two sessions, `query()` with values returns one row with one column. On the third it rejects with `MDC_UNSAFE_CHARSET` and `sent: false` (#48). |
| `comment-values.test.ts` | A value holding `*/` inside `/*+ */`, after a select item and in a hint, and inside `/*!99999 */`; the same after a comment nested in `/*!99999 */`; a `/*` value in `/*!99999 */` and a `*/` value after it; `/*!? , ? AS b */` with the version `99999` as a value; a `'/*'` in `/*!99999 */` and a `'y */'` string of the app after it, with a value that holds neither. The text `query()` would have sent, as sql-escaper's `format()` wrote it before 1.8 (each value through `escape()`; `format()` now refuses these texts, which a row pins), through mysql2 on a connection of its own, then `query()` itself. | The server ends the comment inside a value: the raw text returns the column the values added. `query()` refuses the same values with `MDC_UNSAFE_COMMENT_VALUE`, with `?` and with `:name`, and `MAX_EXECUTION_TIME(:ms)` with a number still runs (#134). |
| `no-database.test.ts` | One node, one connection, `database: ''`. A query with a `database`, then one without; a `getConnection()` caller that sends its own `USE`, then a query without; an `execute()` prepared on a database, the app's own `USE information_schema` through `query()`, then a text query and the `execute()` again. Then cluster hashing as root, on a hashing schema at version 0 with a table of its own. | Each query without a database runs on the database its connection is on, the `execute()` too, and nothing is logged as an error. Before #186 it was rejected with 1046, no database selected; with the `USE` skipped but the prepared texts kept, the `execute()` ran on the database it was prepared on. The setup of hashing drops the schema it just read the version from, builds it again and is on; before #186 the drop was rejected and hashing stayed off. |
| `rig.test.ts` | Connect to the three nodes. | Smoke test of the rig: every node valid and answering, `wsrep_cluster_size` 3, nothing logged as an error. |
| `with-connection.test.ts` | `withConnection()` with three procedures: `lent_twice(a, OUT b)`, `lent_write(w, OUT id)` and `lent_write_then_fail()`. Then `gmcast.isolate=1` on the node the cluster asks first, after a `query('DO 0')` left its connection clean with a known `sql_mode`, and `isolate=0` at the end. | The OUT parameter reads back through `execute` and through `query` with values. After the release the next caller on that connection has no `@x`, no open transaction, and another session takes the row lock `fn` held at once. A `SIGNAL` after a write, and a write before a failed statement, leave one row with `sent: true` and no other node. The isolated node answers the first statement of `fn` with 1047 and `fn` runs again on another node in under 1 s (#199). Such a node answered `USE` and `DO 0` with 1047 as well, which a borrow would meet first. The session probe of #48 was not measured there. A second cluster on node 1 with `connectionLimit: 1` records every `USE` and every session probe mysql2 is asked to send: the OUT-parameter call twice sends none, with the same connection id and no `@x` left over; a `USE information_schema` in `fn` makes the next call send `USE` of the pool's database and run there; values in the text after the reset send one probe (#202). |

jest runs the files side by side, and a suite that isolates a node would break one that counts the nodes. `describeRig` in `support.ts` takes a lock (a directory next to the env file) before the hooks of its block and gives it back after them, so the suites run one at a time whatever `--maxWorkers` says. A lock whose process is gone is taken over. `node-drops-out.test.ts` sets `isolate=0` and waits for the node to be Synced in its `afterAll`, also when a test failed, so the next suite gets three nodes.

Measured on the shared CI machine before the 4.0.0 release, three runs in a row, each from a fresh `up` to `down`, 107 tests passed in each:

| Run | `up` | jest `tests/galera` | `down` |
| --- | --- | --- | --- |
| 1 | 51 s | 24 s | 2 s |
| 2 | 59 s | 24 s | 3 s |
| 3 | 49 s | 24 s | 2 s |

Most of the jest time is `node-drops-out.test.ts` (about 12 s: 6 s until the node sees it is out, 5 s until it is Synced again) and the 3.5 s of `write_then_sleep()`. `with-connection.test.ts` (#199) adds about 14 s the same way: one node isolated, and back.

## Prerequisites for integration suites

The integration suites (`tests/pool/query.test.ts`, `tests/cluster/query.test.ts`, `tests/cluster/hashing.test.ts`, `tests/loads/load.test.ts`) open real MySQL connections via `mysql2` and require a `.env` file at the repo root. The keys, copied from [.env.example:1](../.env.example#L1):

| Variable | Used by | Notes |
| --- | --- | --- |
| `DB_HOST1` | (declared but unused by current tests) | Present for parity with three-node Galera setups. |
| `DB_HOST2` | [tests/pool/query.test.ts:13](../tests/pool/query.test.ts#L13), [tests/cluster/query.test.ts:14](../tests/cluster/query.test.ts#L14), [tests/cluster/hashing.test.ts:17](../tests/cluster/hashing.test.ts#L17), [tests/loads/load.test.ts:19](../tests/loads/load.test.ts#L19) | Primary node in cluster suites. |
| `DB_HOST3` | Same files as `DB_HOST2` (second host slot) | Secondary node. |
| `DB_USERNAME`, `DB_PASSWORD`, `DB_DATABASE` | All integration tests | The MySQL user must have permission to read `officering_api_doc.MethodType` (cluster/pool query suites) and to create/drop `test_hashing` plus run the hashing helper schema in `mysql-dynamic-cluster` (hashing suite). |

`dotenv.config({ path: './.env' })` is invoked inside each of these suites, so tests must be run from the repo root. `dotenv` is a devDependency for this purpose only; the library itself reads no `.env` file.

## File-by-file summary

- [tests/utils/utils.test.ts](../tests/utils/utils.test.ts) — Pure unit tests. Confirms `Timer` fires roughly N times over a sleep window and that `Utils.clamp` clamps below, above, and within bounds. No DB, no settings layer, fully schema-agnostic.
- [tests/utils/settings.test.ts](../tests/utils/settings.test.ts) — Drives the `Settings` merge layer (`src/utils/Settings.ts`) with a hand-rolled `IUserSettings` and asserts the merged result. **Currently broken on V3** — see below.
- [tests/pool/query.test.ts](../tests/pool/query.test.ts) — Builds a single `Pool` against `DB_HOST2` and exercises `pool.query()` without arguments and with `{ timeout: 5 }`. **Currently broken on V3** — see below.
- [tests/cluster/query.test.ts](../tests/cluster/query.test.ts) — Uses `createPoolCluster` over two hosts and verifies the four `query()` parameter shapes (none, scalar, array, named-object) plus the inactivity-timeout path. **Currently broken on V3** — see below.
- [tests/cluster/hashing.test.ts](../tests/cluster/hashing.test.ts) — Builds a cluster, instantiates `ClusterHashing`, then validates that the helper schema gets created from the SQL assets under [assets/sql/create_hashing_database](../assets/sql/create_hashing_database) and that the in-memory `serviceNodeMap` matches the result of `FN_GetServiceNodeMapping()`. **Currently broken on V3** — see below.
- [tests/loads/load.test.ts](../tests/loads/load.test.ts) — Fires 100 `select sleep(100)` queries across two pools and asserts that `Threads_running` on both nodes climbs above 22. Excluded from the default Jest run. **Currently broken on V3** — see below.

---

## **Warning: four suites are stale on V3.0**

> **Four suites were written against the dev-branch API and no longer compile against the V3 source: `tests/cluster/hashing.test.ts`, `tests/cluster/query.test.ts`, `tests/pool/query.test.ts` and `tests/utils/settings.test.ts`.** They are kept in-tree as a starting point for a future rewrite. `npm test` reports them as failed before they reach any DB call; every other suite passes. `tests/loads/load.test.ts` is stale too, but Jest does not run it.

### `tests/utils/settings.test.ts`

- [tests/utils/settings.test.ts:7](../tests/utils/settings.test.ts#L7) imports `AmqpLoggerConfig` from `../../src/configs/AmqpLoggerConfig` — that module has been removed from V3. Since 4.0.0 the library has no AMQP logger at all; see [subsystems/logger.md](./subsystems/logger.md).
- [tests/utils/settings.test.ts:8](../tests/utils/settings.test.ts#L8) imports `LOGLEVEL` from `../../src/types/AmqpInterfaces`. In V3 `LOGLEVEL` is exported from [src/types/LoggerInterfaces.ts](../src/types/LoggerInterfaces.ts) (and re-exported via [src/types/SettingsInterfaces.ts](../src/types/SettingsInterfaces.ts)).
- The fixture builds `IUserSettings` with a top-level `globalPoolSettings` block ([tests/utils/settings.test.ts:27](../tests/utils/settings.test.ts#L27), [tests/utils/settings.test.ts:88](../tests/utils/settings.test.ts#L88)) and a `useAmqpLogger: true` flag ([tests/utils/settings.test.ts:112](../tests/utils/settings.test.ts#L112)). V3 renamed the key to `defaultPoolSettings` (see [src/types/SettingsInterfaces.ts:28](../src/types/SettingsInterfaces.ts#L28)) and dropped `useAmqpLogger`; since 4.0.0 the app passes its own `logger` instead (see [subsystems/logger.md](./subsystems/logger.md)).
- The `redisSettings` block is flat (`algorithm`, `keyPrefix`, `expiryMode`, `expire`, `clearOnStart` at the top level — see [tests/utils/settings.test.ts:33](../tests/utils/settings.test.ts#L33) and [tests/utils/settings.test.ts:113](../tests/utils/settings.test.ts#L113)). V3 calls this block `redis`, moves `enabled` into it, and rejects `redisSettings`; consult [configuration.md](./configuration.md) for the current shape.

### `tests/cluster/hashing.test.ts`

- [tests/cluster/hashing.test.ts:53](../tests/cluster/hashing.test.ts#L53) calls `new ClusterHashing(cluster, null, database)` passing a database name string in slot 3. The V3 signature is `constructor(cluster: GaleraCluster, clusterName: string, options: IClusterHashingSettings, logger?: ILogger)` — see [src/cluster/ClusterHashing.ts](../src/cluster/ClusterHashing.ts). The actual database name is now derived as `${clusterName}_${options.dbName}` ([src/cluster/ClusterHashing.ts](../src/cluster/ClusterHashing.ts)), so passing a raw schema name is silently wrong even if the call compiled.
- [tests/cluster/hashing.test.ts:72](../tests/cluster/hashing.test.ts#L72) calls `new ClusterHashing(cluster)` with a single argument — V3 requires three.
- [tests/cluster/hashing.test.ts:73](../tests/cluster/hashing.test.ts#L73) and [tests/cluster/hashing.test.ts:74](../tests/cluster/hashing.test.ts#L74) reach into private members: `clusterHashing._checkHashing()` and `clusterHashing.serviceNodeMap`. In V3 `_checkHashing` is `private` ([src/cluster/ClusterHashing.ts](../src/cluster/ClusterHashing.ts)) and the map is stored as `_serviceNodeMap` with no public getter; both accesses fail typecheck.
- The cluster fixture itself uses the dev-branch top-level shape (see next section).

### `tests/cluster/query.test.ts` and `tests/loads/load.test.ts`

- The `createPoolCluster({...})` argument at [tests/cluster/query.test.ts:11](../tests/cluster/query.test.ts#L11) and [tests/loads/load.test.ts:16](../tests/loads/load.test.ts#L16) places `user`, `password`, `database`, `validators`, and `loadFactors` at the **top level** of the settings object. In V3 those fields belong under `defaultPoolSettings` ([src/types/SettingsInterfaces.ts:28](../src/types/SettingsInterfaces.ts#L28); see [configuration.md](./configuration.md) for the resolved shape). Only `hosts` and per-host overrides may stay at the top level.
- Same applies to [tests/cluster/hashing.test.ts:14](../tests/cluster/hashing.test.ts#L14)–[tests/cluster/hashing.test.ts:35](../tests/cluster/hashing.test.ts#L35).

### `tests/pool/query.test.ts`

- [tests/pool/query.test.ts:11](../tests/pool/query.test.ts#L11) calls `new Pool({...})` with a single argument. The V3 `Pool` constructor signature is `constructor(settings: IUserPoolSettings, clusterName: string, context?: IClusterContext)` ([src/pool/Pool.ts](../src/pool/Pool.ts)). The second arg is required, though `Pool` does not use it. Since 4.2.0-rc.3 the logger and the metrics cluster name of the pool come in the optional `context` (#86); without it the pool logs through the module logger and records the name of `Metrics.init`.
- The settings object passed in is the dev-branch per-host shape (with `validators`/`loadFactors` and no `defaultPoolSettings` resolution). In V3, a bare `Pool` is rarely instantiated directly outside the cluster — the supported entry point is `createPoolCluster()` (see [architecture.md](./architecture.md)).

---

## What still works

The other suites run clean on V3: [tests/utils/utils.test.ts](../tests/utils/utils.test.ts) and the suites written for this line (everything under `tests/` that the warning above does not name). `utils.test.ts` depends solely on [src/utils/Timer.ts](../src/utils/Timer.ts) and [src/utils/Utils.ts](../src/utils/Utils.ts), neither of which has changed shape between branches. Use it as the canonical reference for a test that doesn't need rewriting.

## Guidance for future agents

When you touch these tests, **rewrite them against the V3 schema documented in [configuration.md](./configuration.md)**. Concretely:

1. Move `user` / `password` / `database` / `validators` / `loadFactors` into `defaultPoolSettings` on every `createPoolCluster()` call.
2. Replace `globalPoolSettings` with `defaultPoolSettings` and drop the top-level `useAmqpLogger` flag (the library has no AMQP logger; see [subsystems/logger.md](./subsystems/logger.md)).
3. Import `LOGLEVEL` from `src/types/LoggerInterfaces` (or `src/types/SettingsInterfaces`), not `src/types/AmqpInterfaces`.
4. Update the `ClusterHashing` test fixture to construct `new ClusterHashing(cluster, clusterName, { nextCheckTime, dbName })`, and drive it through its public surface (`connect()` / `stop()`) instead of poking `_checkHashing` and `serviceNodeMap`. If you genuinely need to assert internal state, add a public read-only getter on `ClusterHashing` first.
5. For the `Pool` suite, pass a `clusterName` as the second constructor argument, or replace the direct `new Pool(...)` with a cluster fixture.
6. Re-enable the commented-out cases in `cluster/query.test.ts` and `cluster/hashing.test.ts` once the schema-changing operations they wrap (`SP_NodeInsert`, `FN_GetServiceNodeMapping`) are validated against current [assets/sql](../assets/sql) — see [sql-assets.md](./sql-assets.md).

**Do not** revert the V3 source to the dev-branch API to make the tests compile. The V3 settings shape is the contract; the tests are the side that's out of date.
