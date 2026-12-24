# Changelog

## 4.7.0 (2026-12-24)

The same code as 4.7.0-rc.1, which vc-dal tested with its unit tests, its MySQL contract
suite and its three-node Galera contract suite, all green, and with a build that drops its own
retry rule and relies on `onMove` alone.

### Added

- **`onMove` option of `withConnection()`.** It is called once per move to another node,
  synchronously, right before that node is asked: `onMove(from, error, to, { attempt, fnRan
  })`. `from` and `to` are node ids. `error` is what the attempt on `from` failed with, the
  value the call would reject with had it stopped there. `attempt` is the number of the
  attempt about to start, 2 for the first move. `fnRan` says whether `fn` ran on `from`: true
  after a first statement that got 1047 or was held behind a failed read-back of the charset,
  false after a borrow that failed before `fn`. It is not called for the first attempt, nor
  when the call asks no other node. A throw in it, or the rejection of a promise it returns,
  is logged in one `warn` line, and the move goes on. When it aborts the signal of the call,
  the next node is not asked and the call rejects with the reason. Any other value than a
  function, `null` or `undefined` rejects with the `TypeError` `withConnection:
  options.onMove must be a function` and `sent: false`, before any node. The type of its
  last argument is exported as `IMoveInfo`.

## 4.6.1 (2026-12-24)

The same code as 4.6.1-rc.1, which vc-dal tested with its MySQL unit tests, its MySQL
contract suite and its three-node Galera contract suite, all green.

### Changed

- **`withConnection()` runs `fn` again on the next node after a failed read-back of the
  charset.** The release resets a dirty connection, and mysql2 then reads the charset back.
  When the next call gets that connection, the first statement of `fn` waits behind the read.
  If the read fails, as with the 1047 of a Galera node that left the primary component, the
  statement fails with `CLIENT_CHARSET_UNKNOWN` and was never written. That statement is now
  treated like a first statement that got 1047: when nothing else of `fn` was sent, `fn` runs
  again from the start on the next node, within `maxRetry`, unless the signal aborted. The
  probe before a `conn.query()` with values in its text counts as that first statement. With
  `retryNotReady: false`, or when `fn` sent another statement, nothing changes: the error goes
  to `fn`, and the call moves nowhere. Write `fn` so that it can run twice.

## 4.6.0 (2026-12-23)

The same code as 4.6.0-rc.1, which vc-dal tested with its whole test suite, its MySQL
contract suite and its three-node Galera contract suite, all green.

### Added

- **`onKill` option of `withConnection()`.** With `killOnAbort`, it is called once when the
  kill sent for the call ended, with its `KillResult` (`killed`, `gone`, `timed out` or
  `failed`) and the node id, before the call rejects with the reason of the signal. It is not
  called when no kill was sent. A throw in it, or the rejection of a promise it returns, is
  logged in one `warn` line and changes nothing. Any other value than a function, `null` or
  `undefined` rejects with the `TypeError` `withConnection: options.onKill must be a
  function` and `sent: false`, before any node.
- **`killTimeout` as a function**, for `query()`, `execute()` and `withConnection()`. It is
  called once, with no argument, as the kill is about to be sent, so it can return the time
  the call has left then. An integer from 1 to 10000 is the bound of the kill. When it
  throws or returns anything else, the kill gets the bound of the `timeout` of the call, at
  most 10 s and 10 s for a call with no `timeout`, and the pool logs one `warn` line. It is
  not called when no kill is sent. The `TypeError` for a bad `killTimeout` now reads `... must
  be an integer from 1 to 10000 or a function`.

## 4.5.0 (2026-12-23)

The same code as 4.5.0-rc.3, which vc-dal tested with its whole test suite, its MySQL
contract suite and its three-node Galera contract suite, all green.

### Changed

- **mysql2 `^3.27.0` and sql-escaper `^1.10.5`**, up from `^3.24.4` and `^1.6.0`.
- **mysql2 reads the charset of the session back.** Since mysql2 3.26.2 it sends
  `SELECT @@character_set_client` after a reset of a connection, after a statement that may
  change the charset, such as `SET NAMES`, and after some logins. That is one more round
  trip per reset of a dirty connection and per `release()` of a connection of
  `getConnection()`, which the `Com_select` of the server counts.
- **A failed read-back of the charset counts as not sent.** mysql2 holds the next statement
  behind that read. When the read fails, such as with the 1047 of a Galera node that left
  the primary component, mysql2 fails the statement with `code: 'CLIENT_CHARSET_UNKNOWN'`
  without writing it, and closes the connection. `query()` and `execute()` give that error
  `sent: false` and try the next node, as the retry rule allows. In `withConnection()`, the
  statement of `fn` rejects with `sent: false`, and the call does not move: `fn` ran. Other
  statements of `fn` held behind the same read reject with `MDC_CONNECTION_CLOSED` and
  `sent: false`.
- **After a `SET NAMES` or a reset, values in the text are no longer refused** with
  `MDC_UNSAFE_CHARSET` (#48): mysql2 reads the charset back and sends in it. A charset
  change mysql2 cannot see, such as a `SET NAMES` run through `EXECUTE` of a prepared
  statement, is still refused with `MDC_UNSAFE_CHARSET`.
- **Three texts with values in a comment are now refused.** sql-escaper 1.10 refuses to
  write a `?` whose value has `*/` inside `/*! */` or `/*! 99999 */`, and a `?` right after
  `/*M!`. `query()` and `conn.query()` of `withConnection()` reject them with the same
  `MDC_UNSAFE_COMMENT_VALUE` as for their own check (#134), with `sent: false`, before any
  node. `cause` holds the `TypeError` of sql-escaper. A `?` or a `:name` further inside
  MariaDB's `/*M! */` is now replaced, as sql-escaper reads that comment as code.
- **Two more `TypeError`s of sql-escaper 1.10 reach `query()`.** `SET ?` with an empty object
  or a `Date` throws "an object expanded into key = value pairs has no column to set". A raw
  value, one with `toSqlString()`, whose text forms `/*` with the text beside its `?`, such as
  `*2` in `SELECT 1/?`, throws "argument sql has a placeholder at position N whose value
  forms /* or -- ...". `query()` rejects with that `TypeError` as it is, with no `code`,
  `sent` or `nodeId`, and asks no node. Before, the text went to the node, which usually
  answered with a syntax error, 1064, and `sent: true`.
- **`execute()` with more values than its statement has `?` now rejects.** mysql2 3.25
  refuses it after the prepare, before the execute is sent, with a `RangeError` "Too many
  bind parameters: expected at most N, received M" and no `code`. The rejection has
  `sent: true`, as the statement was handed to mysql2, so no other node is tried. That holds
  when mysql2 had the prepare in its cache too, and sent nothing for the call. Before, the
  extra values were dropped. `conn.execute()` of `withConnection()` rejects the same way.

### Added

- **`killOnAbort`, an option of `query()` and `execute()`: an aborted statement stops on the server too** (#219). Without it, an abort of the `signal` after the statement went out rejects at once, and MySQL runs the statement to its end: a write commits, and a long read keeps the node busy. With `killOnAbort: true`, the pool sends `KILL QUERY` for the statement on a connection of its own to the same node, and the call rejects with the reason of the signal only once the kill answered, failed or ran out of the `timeout` of the call, at most 10 s. MySQL answers a `KILL QUERY` once it marked the statement to stop, and the statement stops at its next check of that mark. A `disconnect()` ends a kill that is out as `failed`.
  - `onStep` gets a new step, `kill`, and `onTiming` reports it with a field `kill`: `killed`, `gone`, `timed out` or `failed`. The `attempt.step` attribute of `operation.duration` can be `kill`.
  - A write may still have run: a kill does nothing to a statement that had finished, and a `CALL` keeps the statements that finished before it. The rejection keeps `sent: true`.
  - Per call only, and only with a `signal`. `withConnection()` takes it too, see below.
  - A pool whose host is a proxy or a virtual address in front of several nodes can send the kill to another node. Each aborted call opens its own kill connection, outside `connectionLimit`.
  - A kill that is out keeps no Node process alive: its timer, the socket of its connection
    and the login timer of mysql2 are unref'd. This matters only when nothing else keeps Node
    alive. The process may then exit with the kill out, and nothing settles: there is no
    `KillResult`, `onTiming` is not called, and the call neither resolves nor rejects. The
    `KILL` may not have reached the node, and the statement then runs on. While the process
    lives, the kill ends as `killed`, `gone`, `timed out` or `failed` and settles the call, and
    `disconnect()` ends a kill that is out as `failed`.
  - A kill that was answered logs out. One that timed out or failed is destroyed with its
    socket.
- **`killOnAbort` for `withConnection()`** (#219). With `killOnAbort: true` and a `signal`, an abort while a statement of `fn` is out on the lent connection also stops it on the server. The same holds for the session probe a `conn.query()` with values in its text sends first. The pool destroys the connection as before, then sends `KILL QUERY` for its thread on a connection of its own to the same node, as `query()` does. The statements out reject with the reason at once. The call rejects with the reason of the signal only once the kill answered, failed or ran out of the `timeout` of the call, at most 10 s. A `disconnect()` ends a kill that is out.
  - No kill when nothing of `fn` is out at the abort, such as between two awaited statements.
  - `withConnection()` has no `onStep` or `onTiming`. The pool logs the result in one `info` line, and the `operation.duration` record of the attempt has the step `kill`.
  - A value that is not a boolean, other than `null`, rejects with the `TypeError` `withConnection: options.killOnAbort must be a boolean`, before any node.
  - `getConnection()` does not take it. `multiStatementQuery()` of a pool takes no signal and ignores it.
- **`ssl`, `serverPublicKey` and `allowPublicKeyRetrieval`**, pool settings of
  `defaultPoolSettings` and of a host, passed to mysql2 for every connection the package
  opens. mysql2 3.26 no longer asks the server for its RSA public key over a connection
  without TLS, so a `caching_sha2_password` login on a server with no cached entry for the
  user failed. The package sets `allowPublicKeyRetrieval: true` by default, so logins work
  as before. mysql2 cannot check a key it gets that way: set it to `false`, with `ssl` or
  `serverPublicKey`, to avoid that. A host sets `ssl: false` to turn off the `ssl` of
  `defaultPoolSettings`. See
  [configuration.md](docs/configuration.md#ssl-serverpublickey-and-allowpublickeyretrieval).
- **`killTimeout`, an option of `query()`, `execute()` and `withConnection()`.** The ms the
  `KILL QUERY` of `killOnAbort` may take, its login included. When set, it replaces the
  `timeout` of the call as the bound of the kill. The bound is at most 10 s either way, also
  for a call made on a pool directly. Left out, the bound stays as it was. This lets a call
  with `timeout: 0` keep a kill that hangs short.
  - An integer from 1 to 10000, both ends valid, so `1` is taken as 1 ms. Any other value
    but `undefined` or `null` rejects with the `TypeError` `query: options.killTimeout must
    be an integer from 1 to 10000`, or `withConnection: ...`, with `sent: false`, before any
    node. That holds without `killOnAbort` too.
  - Used only when a kill is sent: with `killOnAbort`, a `signal`, and a statement out.

## 4.4.0 (2026-12-21)

The same code as 4.4.0-rc.1. vc-dal tested it with its whole test suite and its three-node Galera contract suite, all green. Its MySQL contract suite passed but for one row that counts the statements a call sent, which now sees the session probe of #48. vc-dal has a fix for that row on a branch.

### Breaking changes

- **`createPoolCluster` refuses a negative host id, and an id that two hosts wrote** (#71). Each is named by the path of the host, such as `hosts[2].id`. Up to 4.3.2 both were kept with a `warn`, and two nodes could share one id in events, in `nodes()`, in the pin of a service and in the hashing database. **A config that starts today with such an id stops starting**: give each host a whole number above `0` of its own, or leave `id` out. `0` and a host without an id are not affected, and no id that is taken today changes.

### Changed

- **A health check that runs into its own time limit is recorded with `error.type` `MDC_CHECK_TIMEOUT`** (#210). On `mysql_dynamic_cluster.health_check.duration` it had `_OTHER`, the value for errors with no name, so a dashboard showed every node of a cluster that was out as `error _OTHER`. A dashboard or alert that filters on `_OTHER` for timeouts needs the new value. `_OTHER` stays for the other failures the package makes itself. The name is on the metric alone: `checkError` of the node stays empty for the timeout, and the error that `pool_check_failed` listeners get still has no `code`.

### Fixed

- **A reconnect does not take a node that went down as up** (#61). After `disconnect()`, the next `connect()` starts each node as not valid until a check of that `connect()` passes. It is not valid from the start of that `connect()`, before the server is asked for its version. Up to 4.3.2 a node that was valid before kept its state over one failed check: its `connect()` passed, `ready` and `firstReady` said `ok: true`, `pool_connected` came, and queries could be sent to it until its second failed check. A second `connect()` with no `disconnect()` in between keeps the state, as before.
  - A `connect()` of a pool that a `disconnect()` cuts short now rejects for such a node too, as it already did for a node that was never valid. Its `ready` result has `ok: false`.
  - `nodes()` after `disconnect()` still shows the state of the last check, until the next `connect()`.
  - From the start of a reconnect until a check of it passes, `node.valid` reads `0`, and a node with a `healthCheck` block logs its `first_pass` line when that check passes.
- **`query()` refuses values in the text when the session reads its text in a multi-byte charset other than the one mysql2 sends** (#48). The error is `MDC_UNSAFE_CHARSET`, with `sent: false`, and `cluster.query()` tries no other node, as for `MDC_UNSAFE_SQL_MODE`. The escaping of mysql2 does not protect a value written into the text there. It applies when the charset the session reads and the one mysql2 sends differ and either is `big5`, `cp932`, `gbk`, `sjis` or `gb18030`. `execute()` is never refused, since the server binds its values: **use `execute()` for such a call**. `conn.query()` of `withConnection()` is refused the same way.
  - **Which setups.** Session tracking of `character_set_client` off (`session_track_system_variables` without it), a proxy that drops it, `init_connect` or `skip-character-set-client-handshake` on the server, or a `SET NAMES` of the app followed by a reset of the connection. mysql2 sends in the charset of its login, or the one session tracking last reported, and keeps it after a reset, while the session takes the defaults of the server.
  - **A default MySQL 8 setup whose app runs no `SET NAMES` is not affected.** It tracks `character_set_client`, so mysql2 sends in the charset the session reads.
  - **A new probe replaces `DO 0`.** Before values in the text, while the `sql_mode` of the connection was unknown, the pool sent `DO 0` and read the `NO_BACKSLASH_ESCAPES` bit from its header. It now sends `SELECT @@SESSION.sql_mode, @@SESSION.character_set_client, @@SESSION.autocommit, @@SESSION.session_track_system_variables` and reads the row: the `sql_mode` sets the same state, the charset is kept, and `autocommit` `0` marks the connection dirty, as the header of `DO 0` did. Only a header of session tracking tells the charset, so the probe runs once per connection and per reset also when a header already told the `sql_mode`, and before every `query()` with values on a session that does not track `character_set_client`. It runs only for `query()` with values in the text, and not when the `sql_mode` is known to have `NO_BACKSLASH_ESCAPES`. `askSqlMode()` of `withConnection()` became `askSession()` and sends the same probe.
  - **A `SET NAMES` of the app is followed.** A header of session tracking sets the charset, as mysql2 reads it. On a session that does not track `character_set_client`, every reply makes the charset unknown, so the probe reads it again. A reset puts the charset mysql2 sends in back to the one of the login, which a default MySQL 8 session has again. Tracking counts only when mysql2 asked for it and the server offers it: with `flags` that turn `SESSION_TRACK` off, every reply makes the charset unknown.
  - **A server whose default charset is one of the five.** A reset gives the session the defaults of the server, so after its first reset a connection refuses values in the text there. Use `execute()`.
  - **A gap.** An app that turns session tracking off after the probe, then sends `SET NAMES`, goes unseen until the next reset or error reply, and so does a proxy that drops the tracking data. `query()` refuses only a state it knows to be unsafe.

## 4.3.2 (2026-12-17)

The same code as 4.3.2-rc.1, which vc-dal tested with its whole test suite, its MySQL contract suite and its three-node Galera contract suite. vc-dal always sets a database, uses neither the Redis cache nor cluster hashing, and disconnects each cluster once, so those runs cover none of the fixes below. The tests of this repo do.

### Fixed

- **A second `cluster.disconnect()` does nothing** (#180). A `disconnect()` with no `connect()` since the last one disconnects no pool, calls no `Redis.disconnect()`, logs nothing and emits no `disconnected`. It only waits for the pools as the first one does, also for one whose reset is out (#193). When a step of the first one throws before every pool was told, such as `disconnect()` of a Redis client the app passed in, the next one runs all the steps, as in 4.3.1. In 4.3.1 every second call did: every cluster logged `Checking hashing in the cluster stopped` a second time, and a cluster with Redis also logged `Redis disconnected` again. A `disconnected` listener that calls `cluster.disconnect()` no longer recurses until the stack overflows. `connect()` clears the mark first, so a `disconnect()` during a `connect()` still stops it.
- **Cluster hashing sets up its schema on one node** (#179). Every statement of a setup run goes to the pool that connected first: the version check, the drop, the schema, the `metadata` row, the upgrade checks and their statements, the node rows and the first check. Before, only the multi-statement steps stayed on one pool, and each of the others went through `cluster.query()` or `cluster.execute()` to whichever node they picked. Galera applies DDL on the other nodes a little after the statement returns, so under load the `INSERT INTO metadata` could meet a node with no `metadata` table yet (`ER_NO_SUCH_TABLE`, 1146). The run then failed, and hashing stayed off until the next start.
  - When the node of the run goes down, its pool not valid and its last statement failed, the statements left fail at once and no other node gets them. There is one exception: when it goes down in the upgrade steps or the node rows, the first check goes through the cluster, so hashing can come on with the schema that was there. A version read that failed with its node no longer drops the schema, with its pins, on another node.
  - After a `disconnect()` and `connect()`, the setup no longer picks a node that is still connecting, which failed with `Pool is closed.` and left hashing off.
  - The setup statements add no `query.duration` record any more, only the `operation.duration` of their pool. The checks of the timer and the first write of `updateNodeForService` still go through the cluster. No schema change.
  - Each setup run logs one new `info` line, `Cluster hashing sets up <database> on pool <name>`.
- **A pin is written once more on the setup node when another node has not caught up** (#185). `updateNodeForService` goes through the cluster, and right after a setup run it could reach a node that had not yet applied the node rows or the procedure: `SP_NodeServiceUpdate` failed with 1452 or 1305, logged at `error`, and that query's service was not pinned until the next one. On those two codes from another node, the write now goes once more to the pool of the setup run while it is valid. When that pool answers with one of them too, the setup could not write the row, and it gets no more second writes for that node until the next setup. Any other failure is logged as before, and so is the first failed write, also when the second one passed.
- **A pool with no database sends no `USE` with an empty name** (#186). With no database for a statement and none for the pool (`database: ''`, the default), no `USE` goes first, since MySQL has no `USE` back to no database. A pool with a database is not affected.
  - **What to check on a pool with no database:** such a statement runs on the database its connection is on, which the `database` option of an earlier caller or a `USE` of the app may have chosen. It differs from connection to connection, and a new one is on none. A table name with no schema in front of it can so reach a database that another caller chose. Pass `database`, or write `schema.table`. With [Redis](docs/subsystems/redis-cache.md#key-derivation) on, the rows such a statement got are cached for every later one with no database, whichever database its connection is on.
  - Before, once a statement had put the connection on a database, or the app had it through `getConnection()`, or a reply said the session changed, the next statement with no database sent a `USE` with an empty name. MySQL answers that with 1046, no database selected. That attempt failed with `sent: false`, and the call went to the next node, or was rejected when none was left. The legacy health check, which asks through the pool, `multiStatementQuery()` and `withConnection()` failed the same way, and so did the drop of a hashing schema at another version, which left cluster hashing off.
  - A text `execute()` prepared while the database of the connection was not known, or before it became so, is closed and prepared again, so it runs where a text query would. While that database is not known, each `cluster.execute()` and each `withConnection()` call prepares again. On such a pool that lasts until a statement with a `database` option, often for the life of the connection.
- **The Redis key of a cached result holds the database** (#206). Before, it held the text of the query and the timezone alone, so the same text on two databases shared one entry, and a query on one could get the rows of the other, also as stale rows when no node is valid. The database is the `database` option of the query, else the one in the settings of the node.
  - **Every query that has a database, as its option or from the settings, misses its old entry once after the upgrade.** The old entries expire by their TTL. While old and new instances run side by side they share no such entries. A query with no database, on a node with none, keeps its key.
  - Hosts whose settings have different databases: a query with no `database` option gets the entry of the node that would be asked first. With no valid node it gets no stale rows any more, since there is no telling which database it would run on.

## 4.3.1 (2026-12-16)

The same code as 4.3.1-rc.5, which vc-dal tested with its whole test suite, its MySQL contract suite and its three-node Galera contract suite.

### Added

- **`cluster.withConnection(fn, options?)`: several statements on one connection, with the handling of `query()` around them** (#199, #202). A procedure's OUT parameter can only be read on the connection that ran the `CALL`: `CALL p(?, @n1)`, then `SELECT @n1`. Asked by vc-dal (its #211).
  - `fn` gets an `ILentConnection`, `{ nodeId, query(sql, values?), execute(sql, values?) }`, whose statements run on one connection of one node and resolve with the result alone, as `query()` and `execute()` do. `ILentConnection` and `IWithConnectionOptions` are exported.
  - The node is chosen as for `query()`, the pinned node of a service first, and the pin is updated when `fn` resolved.
  - The call moves to the next node in two cases only. The borrow failed before anything was sent, other than with a refused login or packets out of order: `fn` never ran there. Or the first statement `fn` sent got 1047, with nothing else of `fn` sent, and `retryNotReady` is not `false`: `fn` then runs again from the start, whatever it settled with. In every other case the call stays on the node `fn` ran on, also when `fn` threw or a statement was refused before it went out (`sent: false` on that statement). An abort of the `signal` during the borrow moves the call nowhere either. With `retryNotReady: false` the 1047 goes to `fn`, and the call rejects with it when `fn` rethrows it. When the moves run out it rejects with the error of the node tried last, with `nodeErrors`.
  - A connection that died while it idled for less than `probeIdle` fails the first statement `fn` sends on it, and the call moves nowhere. `query()` does not move either once its statement was sent. When such a connection is on another database than the call asks for, the `USE` before `fn` fails first, and the call moves.
  - Each statement has the `timeout` of the options, `queryTimeout` by default, and its error carries `nodeId` and `sent`.
  - `conn.query()` writes its values as `query()` does, in the timezone of the cluster, with the same refusals: `MDC_QUOTED_PLACEHOLDER`, `MDC_UNSAFE_COMMENT_VALUE` and `MDC_UNSAFE_SQL_MODE`, the last also for values in the text while another statement of `fn` is still out. `conn.execute()` checks its values as `cluster.execute()` does.
  - A `conn.query()` with values in its text needs the `sql_mode` of the connection. While that is unknown, after the connection was opened or reset until a reply with a header, and after an error reply, the query sends `DO 0` first, and the statements `fn` sends meanwhile wait behind it in call order. That `DO 0` counts as the first statement of `fn` for the 1047 rule when `fn` sent nothing before it. Its error has `sent: false`: the query that asked for it was not sent, though statements of `fn` before it may have run.
  - Once `fn` sent a statement, the release resets the connection, so the next caller gets none of its user variables. The reset keeps the database, so a bound `CALL` and the `SELECT` of its OUT parameter, called again on the same connection, take four round trips: the prepare and execute of the `CALL`, the `SELECT` and the reset. A `USE` makes it five when the database is unknown, see the next item.
  - A reply that says the session state changed makes the database of the connection unknown, and the next statement of the pool on it sends `USE` first. The reply to a `USE` in `fn` says so. The reply to a `CALL` can too, when the procedure is in another database or sets a tracked variable. A `USE` in `fn` whose reply does not say so goes unseen, such as on a server with `session_track_schema=OFF`: the next statement of the pool on that connection then runs in that database, when its caller asks for the database the pool has on record. One for another database sends `USE` first. [docs/node-api.md](docs/node-api.md#what-happens-to-the-connection) lists these cases.
  - A 1047, a lost connection, a timeout or packets out of order (`MDC_PACKETS_OUT_OF_ORDER`) destroy the connection, with no reset, and passive health hears of a lost connection. An abort while `fn` runs rejects the call and the statement out with the reason of the signal, as it is, and destroys the connection.
  - Once `fn` settled the connection takes no more statements (`MDC_CONNECTION_CLOSED`), and a statement still out then destroys it, with one `warn` line.
  - One `query.duration` record per call, with no `db.operation.name`, and one `operation.duration` record per node tried.
- **`defaultPoolSettings.timezone`, the timezone in which Dates are sent and read** (#196). It takes the values mysql2 takes without a warning: `'local'`, `'Z'`, `'+HH:MM'` or `'-HH:MM'`. It reaches every connection to a node: the mysql2 pool, the login that reads the server version and the connection of the health check, so `execute()` and a connection of `getConnection()` have it. It also reaches the values `query()` writes into its text, which the package formats itself. A setting that reached only the connections would still have written those in local time. Any other value, such as `'UTC'`, fails `createPoolCluster`, where mysql2 would print a warning and use UTC. An offset past the hours and minutes of a clock, such as `'+24:00'`, fails too: mysql2 takes it, and a DATETIME then reads back wrong: shifted through `query()`, an Invalid Date through `execute()` and for a DATE. It is one per cluster: `query()` writes its text once, before it picks a node, so a host that sets one fails `createPoolCluster`. With Redis, the key of a cluster with a timezone holds it too, since the cached rows hold each Date as that timezone read it: a cluster in another timezone, or the app before it set one, does not get them. Left out, mysql2's `'local'` applies, and the keys are the ones of before. Asked by vc-dal (its #213), for apps whose own mysql2 pool sets `timezone: 'Z'`.

### Fixed

- **`disconnect()` during the reset of a release no longer ends the process** (#193). A failed query leaves its connection dirty, and its release resets it after the caller has the answer. A `disconnect()` before that reset was answered ended the process with an uncaughtException, "Can't add new command when connection is in closed state", once the connection held 2 or more prepared statements: at the reply mysql2 closes them, and on a closed connection each close is an `'error'` event with one listener for the first only. Now `disconnect()` ends the mysql2 pool once no reset is out, within `resetTimeout`, so the statements are closed and the connection logs out. The calls that wait for a connection fail at once with `Pool is closed.`, as `end()` fails them, and until `end()` a new request for a connection of that pool fails the same way and is not sent. With no reset out nothing changes. The promise of `cluster.disconnect()` resolves once each pool has called `end()`, and `Pool.disconnect()` returns a promise. Every connection of the mysql2 pool also gets a lasting `'error'` listener that logs at `debug`, for an event no caller can see: the closes of a reset that started during that wait and was answered after `end()`, or of statements the app keeps on a connection from `getConnection()` across `disconnect()`.
- **A `warn` line when the idle ping closes connections** (#102). The first connection that a pool's idle ping closes is also one `warn` line, and after that at most one every 10 minutes. The line carries `pool`, `idlePing: 'closed'`, `closed` (how many since the last such line) and `idleCheckInterval`. Its text says that `idleCheckInterval` may be above the idle timeout of the network path when this keeps happening. Before, each close was only a `debug` line, so a ping that kept failing did not show at the default log level. The `debug` line per connection stays. A node without a `healthCheck` block has no idle ping and never writes this line.
- **`disconnect()` lets a connection whose idle ping is out log out** (#102). `disconnect()` asks mysql2 to log out of every connection, and mysql2 queues that logout behind a ping that is still out. Such a connection used to be dropped at once, so the logout never went out and the server counted an aborted client. It now gets 2 s: a ping answered in that time lets the logout go out. A ping that is never answered keeps the logout waiting, and the connection is dropped with its socket after the 2 s. The timer keeps no process alive, but that socket can keep a process that waits to exit up to 2 s after `disconnect()`. A connection the server resets or closes within the 2 s fails its logout, and `disconnect()` logs that failure as an `error` line, as it does for any logout that fails. In 4.3.0 such a connection was dropped first, and nothing was logged.
- **A second `disconnect()` does nothing** (#172). A pool's `disconnect()` with no `connect()` since the last one returns at once: it ends no mysql2 pool, emits no `pool_disconnected` and logs nothing. Before, it ended the mysql2 pool again, and a connection that was still closing answered that with "Can't add new command when connection is in closed state", which `disconnect()` logged at `error`. So `cluster.disconnect()` called twice no longer logs that line. A `pool_disconnected` listener that calls `disconnect()` no longer recurses until the stack overflows. A `disconnect()` during the server-version step of a `connect()` that came after a `disconnect()` stops that `connect()` and no longer ends the mysql2 pool of before a second time. The second `cluster.disconnect()` itself still emits `disconnected` as before.

## 4.3.0 (2026-11-29)

The same code as 4.3.0-rc.1, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig. vc-dal 3.0.1 reads `nodeErrors`.

### Added

- **`nodeErrors` on the error of `query()`** (#106). It lists the nodes tried before the last one, always as `{ nodeId, error }[]`, in the order tried. `errors` still gets the same list unless the error has an `errors` of its own, such as the one of an `AggregateError`, which it keeps. `IQueryError` and `INodeError` are exported.

### Changed

- **`db.response.status_code` only for an `errno` above 0, the error number of the server** (#106). A socket `errno` such as `-111` (refused) or `-104` (reset) gives none now; `error.type` still carries `ECONNREFUSED` and the like. This holds on the operation, query and health-check metrics.

### Fixed

- **An error keeps an `errors` of its own, of any shape** (#106). An error handed to `failWaiting()` keeps an `errors` of its own of any shape, `null` included. Before, `query()` set its list of nodes over one that was no array.

## 4.2.1 (2026-11-29)

The same code as 4.2.1-rc.2, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig, and now requires on its release-3.0 branch.

### Added

- **`metrics.serverAttributes`, a per-cluster switch that keeps server and database attributes off a cluster's metrics** (#160).
  - Default `true`: every metric point is the same as in 4.2.0.
  - With `false`, no point the cluster records or observes carries `server.address`, `server.port` or `db.namespace`. That covers the operation duration and its connection wait, the cluster query duration, the health-check duration, and the pool connection metrics and node gauges read at collection. Every other attribute stays.
  - A host with no `name` then reports its id as `db.client.connection.pool.name`, the same `nodeId` that errors, `onStep` and `onTiming` give. A host with a `name` keeps it. `Pool.name`, `nodes()[].name`, the logs and the events keep `host:port`.
  - The setting is per cluster, like the `clusterName` of #86: a later `createPoolCluster` does not change an earlier cluster.
  - With `false`, only the pool name and `clusterName` tell pools apart. Give each such cluster its own `clusterName`, and its hosts distinct ids or names that are not ids.
  - It is meant for clusters made from app data at run time, where the hosts and database names are tenant data and the number of series has no bound.

### Fixed

- **A cluster that did not enable Redis leaves the shared Redis client alone** (#163).
  - `disconnect()` closes the shared Redis client only when that cluster's own settings have `redis.enabled: true`. Before, closing any cluster, such as one made without Redis at run time, closed the cache client of another cluster in the same process, and logged "Redis disconnected".
  - Two Redis-enabled clusters still share one client, and either one's `disconnect()` closes it.

## 4.2.0 (2026-11-25)

The same code as 4.2.0-rc.4, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig.

### Added

- **`onStep`, a query option called as an attempt enters each step** (#140).
  - `query()` and `execute()` call `onStep(step, nodeId)` synchronously each time an attempt enters `queue`, `probe`, `prepare` or `statement`, and only when the step or the node changes.
  - `statement` comes right after mysql2 took the statement, so from then on the statement counts as sent.
  - When the call settles, the last `onStep` equals the step and node that `onTiming` reports. So an app knows at the moment it calls `abort()` whether the statement may have been sent, with no wait for `onTiming`.
  - After a failed probe, the new request to mysql2 is `queue` again. `statement` on one node followed by `queue` on another means that node answered 1047 and did not run the statement.
  - It follows the rules of `onTiming`. A value that is not a function rejects with a `TypeError` and `sent: false` before any node, and `null` counts as no option. A throw or a rejected promise is logged at most once per call and changes nothing. An `abort()` from inside it acts as an abort at that moment.
  - It is not called for a Redis hit, a refusal before any node, or after the call settled. `getConnection()` and `multiStatementQuery()` do not take it.
  - Without the option, nothing is allocated per attempt.

### Changed

- **A node that goes down fails the requests that wait for its connections** (#98).
  - When a node goes from valid to down, for any reason and in both check modes, its pool fails every request waiting for one of its connections. Each request gets its own error: `code: 'MDC_NODE_DOWN'`, `sent: false`, `nodeId`, and a message that names the host.
  - Before, those requests waited in mysql2's queue behind connection attempts of up to `connectTimeout` each, up to minutes.
  - `query()` and `execute()` move such an attempt to the next node under the retry rule, and reject with that error when no try is left. `getConnection()` rejects with it.
  - The legacy check's own status query that waits there is not failed.
  - The error does not count for passive health. `error.type` of the metrics can now be `MDC_NODE_DOWN`.
  - One info line names the host and how many requests were failed, when at least one was.
  - These are not touched: requests that already hold a connection, logins already running, and requests that arrive after the down. So the worst wait left is one connect timeout. A retry skips a node that already went down (#151, below).
  - `failWaiting()` is unchanged.
- **Each cluster has its own logger and its own metrics `clusterName`** (#86).
  - Each cluster logs through the `logger` and `logs.level` of its own settings, in every part of it: the cluster, its pools, health checks, validators, load factors, borrows, sessions, check connections, cluster hashing and service names.
  - Each cluster stamps its own `clusterName` on every metric it records, including the connection metrics and node gauges read at collection.
  - A second `createPoolCluster` in the same process no longer changes the first cluster's logger, level or metrics name.
  - Still shared: the event emitter, the Redis client with its key prefix (any cluster's `disconnect()` disconnects it), `config.current`, and the module logger. The shared parts log through the module logger, which gets the settings of the last `createPoolCluster`. See `docs/architecture.md#singletons`.
  - Calling `Logger.init` or `Metrics.init` directly after `createPoolCluster` now changes only those shared parts.
  - A one-cluster app sees the same log lines and metric points as before. Exports, settings, event payloads, and metric names and attributes are unchanged.
  - When `createPoolCluster` is called again, the warning says what the earlier cluster keeps: "createPoolCluster was called again: the earlier cluster keeps its own hosts, logger and metrics name; the Redis client and the events are shared with the new one". The prefix is the same as before.

### Fixed

- **A retry skips the nodes that are no longer valid** (#151).
  - `query()` and `execute()` take their list of nodes when the call starts. From the second attempt on, a node that is no longer valid when its turn comes is skipped. It is not asked, it gives no step and no metric record, and one debug line names it.
  - A skipped node does not count as a try. When no node is left, the call rejects with the error of the last node tried, as before.
  - The first attempt, the cluster-hashing order and the retry rule are unchanged.
  - So a call that got `MDC_NODE_DOWN` no longer joins the queue of another node that went down while it waited.
  - "Retrying query..." is logged only when a node is asked.

## 4.1.1 (2026-11-24)

The same code as 4.1.1-rc.2, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig.

### Fixed

- **`query()` refuses values that a `/*+ */` or `/*!NNNNN */` comment can turn into SQL** (#134). A server that skips such a comment ends it at a `*/`, also one written by a value, and takes a `/*` in it as a nested comment. A rig with MySQL 8.0.42 ran a value written there as SQL. `query()` now rejects with `code: 'MDC_UNSAFE_COMMENT_VALUE'`, before any node is asked, in two cases. In the first, the statement holds `/*+`, MariaDB's `/*M!`, or a `/*!` followed by a version or by a placeholder that can write one, and its values add a `/*` or a `*/`. In the second, values are written into a statement where such a comment holds a `/*`, or where a string, identifier or comment opens inside such a comment and runs past its end, so the server and sql-escaper read the rest differently. That case has its own message, which points to `execute()`. Balanced quotes in a hint (`SET_VAR(sql_mode = 'X')`), `MAX_EXECUTION_TIME(:ms)`, `/*! */` alone, statements without such a comment and `execute()` are unchanged. Two harmless shapes are refused too: an opener inside a string with no `*/` after it, such as `LIKE '%/*+%'`, and a `/*` nested in a hint. Use `execute()` for them. `query()` also writes the values into the text once, before it waits for anything. So a `toSqlString()` runs once, a later change to the values does not reach the text, and a value that throws while it is written rejects with its own error before the service-name lookup and before `MDC_NO_NODE_AVAILABLE`.
- **The log line of a failed attempt names the error** (#106). It carries the `code` and the `errno`. An `AggregateError`, `undefined` or `null` is named, where the line used to end at the colon.
- **An error whose `errors`, `code` or `errno` throws when it is read no longer replaces the error of the call** (#106). The call is recorded, and its query-duration point is still written.
- **A throw while values are written into the text is recorded as a failed query** (#48), also a throw while the placeholders of an object of values are checked, and also on the stale-cache path.
- **A pinned node that is not valid is left out** (#43). The node a service is pinned to is never the first attempt when it is not valid. Cluster hashing builds its schema on the first valid node.
- **`connect()` of a cluster** (#61):
  - A cluster without hosts resolves at once.
  - `connect()` rejects with a string for any rejection of a pool, and `ready` and `firstReady` resolve, also for a value that cannot be made text.
  - A second `connect()` without `disconnect()` settles. It settles within one tick when the cluster is connected, and otherwise with the connect that is running. It keeps its own `ready` and `firstReady`.
  - A `connect()` that `disconnect()` came after no longer marks the cluster connected, starts hashing, or emits `connected` or `hashing_created` after `disconnected`, also when `disconnect()` comes while the hashing runs.
  - Overlapping connects of cluster hashing share one run. A run that `disconnect()` stopped no longer interleaves its schema statements with the next run or marks hashing connected.
  - A pool no longer emits `pool_connected` after `pool_disconnected` when a `disconnect()` or a later `connect()` comes during the health check of its `connect()`.
- **Listeners that throw** (#61). A `connection`, `acquire`, `release`, `pool_connected` or `pool_disconnected` listener that throws is logged at warn. It no longer loses a connection, leaves `getConnection()` or `query()` pending, rejects `connect()`, or cuts `cluster.disconnect()` short. Such a listener also no longer keeps the listeners after it from the event: the first throw still reaches the code that emitted the event, and later ones are logged at warn with the name of the event. A `pool_check_failed` listener that throws a value whose stack cannot be read no longer rejects the health check.
- **`failWaiting()` logs one info line** with the host and how many requests it failed (#61).
- **The idle reaper** (#102) no longer logs a false "an idle connection failed its ping and was closed" for a connection its age rule closed. On a node without a `healthCheck` block, it forgets and drops idle connections that mysql2 took out of its pool.
- **A health check no longer asks again on a new connection** when a check connection that was still logging in is lost (#97). A check that asks on a new connection writes one debug line with how that connection ended.
- **One warn per host about its id** (#71): an id that is negative, not an integer, shared with another host, or above 127 with `useClusterHashing`. Ids the cluster gave are included, and the warning about a replaced id 0 is merged into it.

### Changed

- **The refusals of `query()` and `execute()` before any node carry `sent: false`.** These are the `TypeError`s of the options and of the `execute()` values, `MDC_QUOTED_PLACEHOLDER`, `MDC_UNSAFE_COMMENT_VALUE` and `MDC_NO_NODE_AVAILABLE`, so a caller can tell that the statement never went out without knowing each code. The reason of an aborted signal and an error the app's own values throw stay as they are. The errors of `getConnection()` carry no `sent`.
- **The package no longer ships source maps** (#38). `sourceMap` is off in `tsconfig.build.json`, so the tarball holds 78 files instead of 112.

## 4.1.0 (2026-11-23)

The same code as 4.1.0-rc.1, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig.

### Added

- **`onTiming`, a query option that tells where the time of a call went** (#122). `query()` and `execute()` call it once when the call settles, before its promise does, with `step`, `queuedMs` and `nodeId`. `step` is where the last attempt ended: `queue` (waiting for a connection of the pool, in mysql2's queue or while a new connection opens), `probe` (the ping of an idle connection), `prepare` (the reset, `USE` or `DO 0` before the statement) or `statement` (the statement was sent, also for a call that resolved). `queuedMs` is the time the call waited for a connection, summed over every node it tried, in milliseconds with a fraction. `nodeId` is the node of the last attempt. So an app can tell a call that waited for a busy pool from one that was slow on its node. It is not called for a Redis hit or a call refused before any node. A throw in it, or the rejection of a promise it returns, is logged once and changes nothing, and the error and the reason of the signal stay as they are. `null` counts as no option, as for `signal`. The package exports `IQueryTiming` and `QueryStep` as types. Any other value that is not a function rejects with a `TypeError` before any node. `multiStatementQuery()` and `getConnection()` do not take it.
- **The step and the wait of each attempt as metrics** (#122). Each attempt of `Pool.query` records the step it ended in as the attribute `mysql_dynamic_cluster.attempt.step` of `mysql_dynamic_cluster.operation.duration`, and the time it waited for a connection in the new histogram `mysql_dynamic_cluster.connection.wait_time`: seconds, the buckets of the other durations, and the attributes that name the node. The attempts of `query()` and `execute()` and the status query of the legacy health check record both. `multiStatementQuery()` and the check of a node with a `healthCheck` block record neither. The new attribute splits each existing `mysql_dynamic_cluster.operation.duration` series by step; sums over the other attributes are unchanged.

## 4.0.1 (2026-11-23)

The same code as 4.0.1-rc.1, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig.

### Fixed

- **A `:name` inside quotes or backticks is refused** (#131). 4.0.0 replaced a `:name` of the object wherever it stood, inside a string literal or backticks too, and the quotes of the escaped value closed the literal: `name = ':n'` with ` OR 1=1 OR ` sent `name = '' OR 1=1 OR ''`. Now `query()` rejects such a call with `code: 'MDC_QUOTED_PLACEHOLDER'` before any node is asked, when the object has that key. The text is read as sql-escaper reads it for a `?`. A `:name` inside a comment is left as text, where 4.0.0 replaced it too. In 4.0.0 a value that held `*/` could also close a `/* */` comment around a `:name`. The `:name` now stays text there. One inside `/*! */` or `/*+ */` is still replaced: it is treated as code, as sql-escaper treats a `?` there. MySQL reads `/*+ */` as a hint only right after the first keyword of `SELECT`, `INSERT`, `REPLACE`, `UPDATE` or `DELETE`, and skips `/*!NNNNN */` when `NNNNN` is above its version. Read as a plain comment, it ends at the first `*/`, also one inside a value. So keep values out of comments. Array and string values and `execute()` are not affected. An app writes `id = :id`, not `id = ':id'`. A quoted number such as `id = ':id'` with `{ id: 5 }` worked by accident in 4.0.0, as `id = '5'`, and now fails.

## 4.0.0 (2026-11-23)

The same code as 4.0.0-rc.2, which vc-dal tested on its unit and MySQL contract suites and a three-node Galera rig.

For an app that upgrades from 3.2.2. The table "Migrating from 3.x" in `docs/configuration.md` lists every setting that moved.

### Breaking changes

- **Settings come only from the object passed to `createPoolCluster`, and they are validated** (#17). The library no longer loads `.env` and no longer reads `MYSQL_*`, `LOGGER_*`, `LOG_AMQP_*` or `MYSQL_CONFIG_FILES`. A strict zod schema checks the settings, and `createPoolCluster` throws one error that names every unknown key and every wrong type. A numeric string such as `port: process.env.DB_PORT` is refused, and so is a host without `host`. `logs.level` must be one of the lowercase level names. `showMetricKeys` is removed. The Redis settings key is `redis`, as it always was at runtime: `redisSettings` in the TypeScript interface was ignored. The defaults are unchanged.
- **winston and the AMQP log transport are gone** (#15). `createPoolCluster` takes an optional `logger` with `debug`, `info`, `warn` and `error`. Without one, messages go to the console, one line each. `logs.level` filters before the call, and a logger that throws never fails a query. `logs.output` and the `amqp_logs` settings are removed: an app that ships logs over AMQP builds its own logger and passes it in.
- **Metrics go through OpenTelemetry, and `@pm2/io` is gone** (#14, #22). `@opentelemetry/api` ^1.7.0 is a required peer dependency. The package brings no SDK and no exporter: without a `MeterProvider` the app registers, every record is a no-op. The pm2 metrics are gone, and `docs/subsystems/metrics.md` maps them to the new instruments: the histograms `mysql_dynamic_cluster.operation.duration`, `mysql_dynamic_cluster.query.duration`, `mysql_dynamic_cluster.cache.lookup.duration` and `mysql_dynamic_cluster.health_check.duration`, the counters `mysql_dynamic_cluster.connection.count`, `mysql_dynamic_cluster.connection.pending_requests` and `mysql_dynamic_cluster.connection.limit`, and the gauges `mysql_dynamic_cluster.node.valid` and `mysql_dynamic_cluster.node.load_score`. Requiring the package no longer installs the `unhandledRejection` and `uncaughtException` listeners of `@pm2/io`, whose rejection handler only printed, so an app exits on an unhandled rejection again.
- **`cluster.query()` rejects with the mysql2 error itself** (#88). The error of the node tried last keeps its own `message`, `code`, `errno`, `sqlState`, `sqlMessage`, `sql` and `fatal`, and gets `nodeId`. The errors of the nodes tried before it are in `errors`, as `{ nodeId, error }`. The joined `Pool: <name>; Error: Query error: <message>` text is gone: read `code` and `errno` in place of the message. An error with an `errors` array of its own, such as Node's `AggregateError` of a host name with several addresses, keeps it and gets no list. The `All pools have error` log line is gone; each attempt is still logged.
- **An error the server answered `query()` with carries `sql`**, the statement as mysql2 sent it, with the values `query()` wrote into it. The 3.2.2 error had no `sql`. When the server refuses the `DO 0` or `USE` the pool sends before the statement, `sql` is that text. A lost connection or a timeout has no `sql`. An app that logs or ships errors whole now ships those values too, so it should drop `sql` first.
- **No valid node: `code: 'MDC_NO_NODE_AVAILABLE'`** on the error of `query()`, as on the error of `getConnection()`. The message loses the `Error: ` that 3.2.2 put in front of it. It is now `There is no pool that satisfies the parameters`.
- **`errorRetryCount: 0`** now tries one node. Before, the query tried none and rejected with an empty error.
- **`queryTimeout` must be 0 to 2147483647 ms.** Strict validation refuses a negative `queryTimeout` and one above 2147483647 ms, the longest wait a timer of Node takes, in `defaultPoolSettings` and on a host. A negative one fired at once and a longer one after 1 ms, so every statement timed out and its connection was destroyed. 0 still means no limit. A per-call `timeout` above 2147483647 ms is clamped to it for `query()`, `execute()` and `multiStatementQuery()`, and a negative `timeout` makes `query()` and `execute()` reject with a `TypeError` before any node is asked.
- **`cluster.query()` tries another node only when the statement cannot have run on the one before** (#87): it was never sent (no connection came, or the reset, the `USE` or the `DO 0` before it failed or timed out), or the node answered 1047, not ready. An error reply, a timeout or a connection lost after the statement went out ends the call. Before, the next node got the statement too, and one call could write twice. A refused login (errno 1045, 1698, 1044, 3118, 3955 or 1130) is not tried on another node either: Galera replicates the accounts, so the next node refuses it too, and each login counts toward a lockout. No setting brings the old retry back. `errorRetryCount` and `maxRetry` still cap how many nodes a call may try. The new query option `retryNotReady: false` stops the try after 1047, for a procedure that commits part of its work. A throw of the hashing update after the statement passed is logged as a warning and the call resolves, where before the statement went to the next node. The warning before stale Redis data now reads `The query failed. Use old data from Redis`.
- **No change of user before a query** (#90). `query()`, `multiStatementQuery()` and the health check sent a `COM_CHANGE_USER` before every statement, to switch the database. They now send `USE` only when the connection is on another database, so a query on the database of the pool is one command. The change of user also reset the whole session every time. Now a connection is reset (`COM_RESET_CONNECTION`) before it goes back to the pool only when it is dirty: the query failed, or a header of its reply says a transaction is open or autocommit is off. So every error reply, a duplicate key for one, now costs a reset, and that reset drops the session variables, user variables and prepared statements the connection held, also those `execute()` prepared. So session state a clean query leaves stays on the connection for the next query of the pool: user variables, session variables set with `SET`, named locks of `GET_LOCK()`, tables locked with `LOCK TABLES`, temporary tables and prepared statements. The change of user released all of them. A reset keeps the current database. It has a time limit of its own, the new pool setting `resetTimeout` (1000 ms by default): a reset that fails or runs out of time destroys the connection with its socket, and a connection the node answered 1047 on is destroyed with no reset, since such a node answers no reset. A connection an app took with `getConnection()` is reset at its `release()` (#93) and gets a `USE` before a query of the cluster uses it again. A pooled connection whose path was cut silently and that was used within `probeIdle` now fails under the statement, with `sent: true`, so the next node is not tried; before, the change of user met the reset first and the next node got the query. One idle longer than `probeIdle` fails its probe instead, and the query is answered on the next connection of the node (#93). On a Galera node outside the primary component a query now gets 1047 at once, where it waited for its timeout on a change of user that got no answer. The check of a node with a `healthCheck` block, on a connection of its own, sends a change of user before its status query.
- **A `USE` sent through `query()` stays on the connection when the server has `session_track_schema=OFF`** (#90): the pool sees it only by the session-state bit of the reply, so the next query of the pool on that connection runs in that database. Use the `database` query option instead.
- **The error of `query()` carries `sent`**, and so does each error in its `errors`: `false` when the statement never went to the server, `true` once it was handed to the connection. A frozen error goes without it. For a node without a `healthCheck` block, the check asks through the same pool path, so an error of the pool that a `pool_check_failed` listener gets carries `sent` too. The check's own `Status check timeout` does not.
- **Named values are always escaped** (#91). `query(sql, { name: value })` writes each value through sql-escaper's `escape` (the function mysql2 exports), as array and string values already were. In 3.2.2 each named value went into the text as it was. A service that relied on that must remove the quotes around its placeholders and move SQL fragments out of the values, see `docs/configuration.md`. The formatted SQL is the Redis key, so each such query misses the cache once.
- **`query()` refuses values in the text under `NO_BACKSLASH_ESCAPES`** (#91). When the last OK header on a connection had bit 512 set, a `query()` that wrote values into its text rejects with `code: 'MDC_UNSAFE_SQL_MODE'` and `sent: false` before the statement is sent, and no other node is tried. The connection goes back to the pool as it is. A query whose formatting left the text as it was, such as `query(sql, [])` or `query(sql, {})`, a query without values, and `execute()` are not affected. There is no setting. A connection learns the mode only from an OK header (the reply to a `SET`, `INSERT`, `UPDATE`, `USE` or `CALL`), never from rows, so the mode is unknown on a new connection, after every reset, and on a connection that only returned rows. Before a `query()` with values in its text on such a connection the pool sends one `DO 0` and reads the mode from its header, so the guard has no gap. That costs one `DO 0` per connection and per reset, only for calls that write values into the text: `execute()`, a query without values and `multiStatementQuery()` never send it. A `DO 0` that fails or runs out of the query's `timeout` fails the call with `sent: false`, so the next node may be tried. Under that mode `execute()` is the only safe way to send values. The package's own statements with values (the service-name lookup, `SP_NodeServiceUpdate`, `SP_NodeInsert` and the hashing schema checks) now go through `execute()`, so such a server does not stop them.
- **A connection is reset after `resetAfterStatements` replies** (#93), a new pool setting, 1000 by default, 1 at least: a connection goes back to the pool through a reset once it got that many replies since its last reset, so prepared statements a procedure left behind cannot pile up now that a clean connection goes back with no reset. The session state a clean query leaves on a connection (see #90 above) is dropped at that reset, every N replies, so no app may count on finding it. There is no value that turns the reset off.
- **Packets out of order: `code: 'MDC_PACKETS_OUT_OF_ORDER'`** (#94). mysql2 only warns when a reply comes with a wrong sequence number, and waits on, often until the timeout. While a statement of `query()` or `execute()` runs, during the probe, the reset and the `USE`, during the reset at the `release()` of a lent connection, and while an app holds a connection of `getConnection()`, the pool listens for that warning. The connection is destroyed with its socket, and the call rejects at once with `code: 'MDC_PACKETS_OUT_OF_ORDER'`, the numbers `expected` and `received`, `nodeId` and `sent: true`. A caller that got a timeout for such a reply (`PROTOCOL_SEQUENCE_TIMEOUT`) now gets this code, well before its timeout, so code that matched the timeout must match this code too. No other node is tried. During a probe it is a failed probe. On a lent connection the command of the app fails with the warning of mysql2. No `warn` listener stays on a connection after its call.

### Added

- **`cluster.getConnection(options)`** (#62, #74, #93): one connection of the valid node with the lowest load score that is not in `options.exclude`. It asks one node once and does not retry. It rejects with `code: 'MDC_NO_NODE_AVAILABLE'` when no node is left, and with the error of mysql2 plus `nodeId` when the node gives no connection. A `signal` option ends the wait for a connection and takes the request out of the queue of the pool. A connection that was idle longer than `probeIdle`, or one the reaper's ping is still out on, answers a ping before the app gets it; one that fails is destroyed and the next connection of the node is taken. The `release()` of the app resets the connection (`COM_RESET_CONNECTION`, bounded by `resetTimeout`, destroyed when the reset fails) before it goes back to the pool, so the next caller never gets a transaction, locks, temporary tables or session variables the app left. The connection counts as `used` until that reset is answered. A second `release()` does nothing, until a later `getConnection()` hands out the same connection again. While the app holds the connection, packets out of order destroy it (#94). See `docs/node-api.md`.
- **More of the node API** (#62, #66): `ready` resolves once every pool finished the first connect of the current `connect()` call, and `firstReady` when the first pool passed it, each with one result per node; neither rejects. `failWaiting(nodeId, error)` fails the requests that wait for a connection of one node and returns how many; a `query()` caller among them gets that error object itself, with `nodeId` and `errors` set on it. `getPoolStats()` counts the used, idle and waiting connections per node. `nodes()` lists the nodes as plain objects. A node and a result carry `checkError`, what the last health check failed with, reduced to `code`, `errno` and `sqlState`, so an app can see a refused login. The interfaces are exported as types.
- **A `healthCheck` block in the pool settings** (#76, #82, #96), in `defaultPoolSettings` and on a host, with `interval`, `timeout`, `fall`, `rise`, `authRetryInterval` and `passive`. A node with the block is checked every `interval` ms (5000 by default) on a connection of its own, so a busy pool does not fail its checks. It goes down after `fall` failed checks in a row (2 by default), and at once when a validator says no or the server refuses the login. It comes back after `rise` passes in a row (2 by default), and the first pass after `connect()` brings it up at once. After a refused login it waits `authRetryInterval`, by default the longer of 60000 ms and the interval, before it asks again. With `passive` (on by default) a call of the app that fails with an error of the network starts a check at once, and a refused connection takes the node down. The idle pooled connections of such a node get a ping, so a path that forgot them does not fail the next query. A node logs one warn when it goes down and one info when it comes back. A node without the block keeps the legacy check. See `docs/subsystems/health-and-scoring.md`.
- **The `pool_check_failed` event** (#23), with the error of each failed health check, so an app can tell a wrong password from a node that is down. The listener gets `[error, poolId]`, wrapped like every other payload.
- **The pool setting `flags`** (#33), in `defaultPoolSettings` and on a host: the `flags` connection option of mysql2, passed to `createPool` as it is. The flags of a host replace the default ones. A pool without `flags` logs in once before it creates its mysql2 pool, reads the greeting of the server, and turns `CLIENT_QUERY_ATTRIBUTES` off for a server older than 8.0.26 that announces it, since such a server never answers a prepared statement of mysql2 3.21.0 and later (#41).
- **A `signal` query option** (#89): an `AbortSignal` that cancels a `cluster.query()`. The call rejects with the reason of the signal as it is, without `nodeId`, `errors` or `sent` on it. An abort while the request waits for a connection takes it out of the queue of the pool, as `getConnection({ signal })` does. An abort during the reset, the `USE` or the statement destroys that connection with its socket and never releases it, and the pool opens a new one in its place. A statement the server already got may still finish. No other node is tried after an abort, stale Redis data is not served, and passive health is not told. A signal that is already aborted rejects at once, before the service-name lookup, Redis and any node. A value that is not an `AbortSignal` rejects with a `TypeError`. The aborted call is recorded as a failed query with the reason as its error. No listener stays on the signal once the call settled. `multiStatementQuery()` reads no signal.
- **`cluster.execute(sql, values, options)` and the query option `execute: true`** (#91): one statement with its values bound by the server, through mysql2's `execute()`. The values never become part of the text, so they are safe under any `sql_mode`. The same choice of node, retry rule, error, signal, metrics and passive health as `query()`. mysql2 prepares a statement once per connection and keeps it, so the second call of the same text on a connection is one command. The values must be an array, or none (`null` or `undefined`): anything else, or an array that holds `undefined`, a hole or a function, rejects with a `TypeError` before any node is asked. No Redis: an `execute` call neither reads nor writes it, whatever the `redis` option says. The `timeout` of the query covers the prepare too, which mysql2 does not time: on expiry the connection is destroyed. A statement runs in the database it was prepared in, so the pool closes the statements of a connection before a `USE` of another database (a `USE` back to the database they were prepared in keeps them) and before it lends the connection with `getConnection()`. `query()` without the option still writes its values into the text.
- **A probe of an idle connection before it is lent** (#93), for `query()`, `execute()`, `multiStatementQuery()` and `getConnection()`: a connection idle longer than the new pool setting `probeIdle` (1000 ms by default) gets a `COM_PING` first, within `probeTimeout` (1000 ms by default). An answered ping of the timer that closes idle connections counts as use. A ping of that timer still out is waited for within `probeTimeout`, not doubled, whether or not the connection was idle longer than `probeIdle`: no answer in that time is a failed probe. A probe that fails or gets no answer destroys the connection with its socket, passive health hears of a lost connection, and the next connection of the node is taken, at most `connectionLimit + 1` tries; a new connection needs no probe. The statement counts as not sent, so with every connection failing `cluster.query()` tries the next node. The probes of a node run one after another, and the `timeout` of the query does not cover them or the login of a new connection: a node whose idle connections all go unanswered costs about `connectionLimit × probeTimeout` plus one mysql2 `connectTimeout` (20 s with a limit of 10 and the defaults) before the next node is tried. On a node with a `healthCheck` block the borrow stops sooner, with `sent: false`, at the first failed probe after health gave the node up: a failed probe tells passive health of a lost connection, which starts a check, and that check takes the node down when it fails, within the block's `timeout` (5 s by default, so after about 6 to 7 probes). A node on the legacy check, the default without a block, has no passive health and keeps about the whole worst case. A connection used within `probeIdle` and a new one are lent as they are. The health check of a node without a `healthCheck` block is never probed. A path that forgot an idle connection now costs a ping, not a query.
- **The pool setting `maxPreparedStatements`** (#91), 100 by default: how many statements of `execute()` mysql2 keeps prepared per connection; past it the one used longest ago is closed. The server counts every statement of every client against `max_prepared_stmt_count` (16382 by default), so keep `processes × connectionLimit × maxPreparedStatements` per node below it.
- **A warning when a host loses its id 0** (#29). A host with id 0 next to hosts with other ids still gets a generated id, as before. The warn log names the host, its port and the id the node got.

### Fixed

- **A lost or dropped connection no longer keeps the process alive until its timeout** (#120). The pool handed its `timeout` to mysql2, which clears the timer of that option only when the command ends, not when the connection is lost or destroyed. So a command still out on such a connection kept a timer that held the process open until it fired, up to `queryTimeout` (120 s by default), and an app that then ran `disconnect()` waited that long to exit. The pool now bounds each of its commands with a timer of its own, unref'd and cleared at the reply, at the drop of the connection and at a throw of mysql2, and hands mysql2 no `timeout`. A timeout still fails with the error mysql2 gives (`Query inactivity timeout`, `code` and `errorno` `PROTOCOL_SEQUENCE_TIMEOUT`), a bound statement of `execute()` with the package's own error of that code, and the connection is destroyed. `timeout: 0`, or none, is still no limit.
- **A connection the pool gives up on is closed with its socket.** mysql2's `destroy()` only ends the writing side, so on a cut path the socket stayed open until TCP gave up and kept the process alive after `disconnect()`. A broken connection, one past its age, and one whose ping, reset or statement timed out are now destroyed with their socket.
- **The health checks run again after `disconnect()` and `connect()`** (#57). The check timer of a pool, and the one of cluster hashing, stayed off for good. A check still out from before the reconnect changes nothing when it ends. Two `connect()` calls without a `disconnect()` no longer run two check loops, and no longer leave a second idle timer running that kept the process from exiting (#82).
- **The service name of a query is a bound value** (#46). The lookup of a service id put the `serviceName` option between quotes into the SQL text.
- **The shipped declarations compile in more TypeScript setups** (#28, #36). `@types/ioredis` is a dependency now, not a devDependency, so an app with `skipLibCheck` off no longer fails with TS7016 inside `SettingsInterfaces.d.ts`. The mysql2 types come from the package root, not from `mysql2/typings/mysql`, which an app on `node16` or `bundler` resolution could not resolve.
- **A `?` inside a `"..."` string or a `#` comment no longer takes a value** (#121). `query()` wrote array values into the text with mysql2's `format()`, which is sql-escaper's. mysql2 3.24 allows sql-escaper 1.5.x, which replaced such a `?` as well: every value after it moved one place, and the last `?` stayed in the SQL. The package now depends on `sql-escaper ^1.6.0` and imports `format()` and `escape()` from it, called with mysql2's arguments: `query()` writes the text mysql2's `format()` writes with the same copy, and leaves such a `?` alone also when an app pins an older sql-escaper itself. npm usually resolves the fixed copy for mysql2 too: in a consumer whose lockfile held 1.5.2 through mysql2, installing the package moved that copy to the newest 1.x (1.9.1 when checked). An app that depends on a sql-escaper below 1.6 itself keeps that copy for mysql2, so mysql2's own `format()` and `escape()`, called by the app directly, still behave as 1.5.x there. `docs/subsystems/cluster.md` and the README now say what values do in the text: `??` is an identifier, a plain object after `SET` becomes `` `key` = value `` pairs, an object with `toSqlString()` is written raw, and only `execute()` keeps values out of the text.

