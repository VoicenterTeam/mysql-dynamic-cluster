/**
 * Created by Bohdan on Sep, 2021
 */

import mysql, { PoolConnection } from "mysql2";
import Logger from "../utils/Logger";
import { ILogger } from "../types/LoggerInterfaces";
import { IClusterContext } from "../types/ClusterContextInterfaces";
import { PoolStatus } from './PoolStatus'
import Metrics from "../metrics/Metrics";
import {
    IAbortOutcome, IAttemptTiming, ICheckOutcome, IQueryOptions, IQueryOutcome, QueryResult,
    QueryValues, ILentConnection, ILentOutcome, IWithConnectionOptions, KillResult
} from "../types/PoolInterfaces";
import Events from "../utils/Events";
import { IHealthCheck, IMixedPoolSettings } from "../types/PoolSettingsInterfaces";
import { QueryTimer } from "../utils/QueryTimer";
import { IOperationMetricOptions } from "../types/MetricsInterfaces";
import Redis from "../Redis/Redis";
import { cacheKey } from "../utils/CacheKey";
import { IRedisData } from "../types/RedisInterfaces";
import { IdleConnectionReaper, IIdlePing } from './IdleConnectionReaper';
import { CheckConnection } from './CheckConnection';
import { drop, flagsForServer, IServerGreeting, IServerProbe, probeServer } from './ServerFlags';
import { Reply, SESSION_PROBE, SessionState } from './SessionState';
import { Borrow } from './Borrow';
import { abortReason, isBroken, NOT_READY, timeoutError, whenAborted } from '../utils/Abort';
import { LONGEST_TIMER } from '../configs/schema';

// At most one warn line per pool in this time about the idle connections its ping closed
const PING_WARN_EVERY_MS = 10 * 60_000;

// What the cluster and the health check hand Pool.query() beside the options of the app. In
// no type of the package's public interface
export interface IPoolCall {
    // the values the server binds, with the option `execute`. Not read without it
    values?: QueryValues,
    // the cluster wrote values into sql. The pool refuses to send such a statement on a
    // connection with NO_BACKSLASH_ESCAPES, MDC_UNSAFE_SQL_MODE, or whose session reads its
    // text in another charset than the one mysql2 sends, when either is one of the multi-byte
    // charsets of SessionState.unsafeCharset(), MDC_UNSAFE_CHARSET (#48). Both `sent: false`
    valuesInText?: boolean,
    // false for the health check of a node without a block only: it draws the connection
    // with no probe, and a node that goes down does not fail its request that waits for a
    // connection, see Borrow
    probe?: boolean,
    // filled by the pool for the onTiming and onStep options of the cluster: the step the call
    // ended in and the time it waited for a connection
    timing?: IAttemptTiming
}

// The bound of the KILL QUERY of killOnAbort, in ms (#219): the killTimeout of the call, else
// its timeout, at most this, and this for a call with neither. Also the largest killTimeout.
// A node that does not answer a login and a KILL in it is taken as gone
export const KILL_BOUND = 10000;
// what MySQL answers a KILL of a thread it does not have
const ER_NO_SUCH_THREAD = 1094;
// What mysql2 fails the commands with that waited behind its read-back of the charset, after
// a login, a reset or a SET NAMES, when that read failed. mysql2 throws it in _nextCommand()
// once the read-back ended, and _notifyError() hands the one error to every command still in
// its queue, then closes the connection. None of them was written: that holds only while
// pipelining is off, as mysql2 then writes a command once the one before it ended. With
// pipelining on, written commands would be in that queue too. The settings schema cannot turn
// pipelining on
const CHARSET_UNKNOWN = 'CLIENT_CHARSET_UNKNOWN';

// AKA galera node
export class Pool {
    private readonly _status: PoolStatus;
    public get status(): PoolStatus {
        return this._status;
    }

    public readonly id: number;
    public readonly name: string;
    // the pool name of its metrics (#160): name, or the id when the cluster keeps server
    // attributes off
    public readonly metricName: string;
    // false: the metrics of this pool carry no server.address and server.port. Not set: true
    public readonly serverAttributes?: boolean;
    public readonly host: string;
    public readonly port: number;
    // max connection count in pool
    public readonly connectionLimit: number;

    private readonly _user: string;
    private readonly _password: string;
    private readonly _database: string;
    // the one a query that names none asks for, '' for none
    public get database(): string {
        return this._database;
    }
    private readonly _queryTimeout: number;
    private readonly _slowQueryTime: number;
    private readonly _redisFactor: number;
    private readonly _redisExpire: number;
    private readonly _flags?: string | string[];
    // the flags option of the last connect(), for the connection of a KILL QUERY (#219)
    private _flagsOption: { flags?: string[] } = {};
    // the KILL QUERY of killOnAbort that are out: disconnect() ends each as failed (#219)
    private readonly _kills = new Set<() => void>();
    // mysql2's timezone of every connection to this node, the one of the cluster. Left out
    // of the options when not set, so mysql2 keeps its 'local'
    private readonly _timezone?: string;
    // mysql2's ssl, serverPublicKey and allowPublicKeyRetrieval of every connection to this
    // node. ssl and serverPublicKey are left out when not set, ssl also when false
    private readonly _security: Pick<mysql.ConnectionOptions,
        'ssl' | 'serverPublicKey' | 'allowPublicKeyRetrieval'>;
    // the statements of execute() mysql2 keeps per connection, see SessionState.executed()
    private readonly _maxPreparedStatements: number;

    private _pool: mysql.Pool;
    // counts connect() and disconnect() calls: a connect() that comes back from asking the server
    // opens a pool only when no other call came in between
    private _connectAttempt = 0;
    // from a disconnect() until the next connect(): another disconnect() has nothing to close
    private _disconnected = false;
    // The mysql2 pool a disconnect() ended. A connect() keeps it until it makes its own, so a
    // disconnect() while that connect() still asks the server for its version must not end
    // it again (#172)
    private _ended?: mysql.Pool;
    // The mysql2 pool a disconnect() waits to end while a reset is out on one of its
    // connections, see SessionState.resetsDone() (#193). Meanwhile it takes no connection and
    // gets none back, as a closed pool of mysql2. Gone once end() was called
    private _closing?: mysql.Pool;
    // what the last disconnect() resolves with: once it called end() of the mysql2 pool
    private _closed: Promise<void> = Promise.resolve();
    // the login that asks the server for its version, while it runs
    private _probe?: IServerProbe;
    private readonly _reaper: IdleConnectionReaper;
    // the idle connections the ping closed since its last warn line, and when that was
    private _pingClosed = 0;
    private _pingWarnedAt?: number;
    // Whether the health check of this node asks on a connection of its own: a node with
    // a healthCheck block. The legacy check asks through the pool
    private readonly _checksApart: boolean;
    // that connection, from connect() to disconnect()
    private _check?: CheckConnection;
    // the database and the dirty mark of each connection of the pool
    private readonly _session: SessionState;
    // where every connection of the pool is taken and given back
    private readonly _borrow: Borrow;
    // the logger and the metrics name of the cluster of this pool (#86)
    private readonly _context: IClusterContext;
    private readonly _logger: ILogger;

    /**
     * Connections that can still be handed out: limit minus connections in use.
     * Read from mysql2's own lists, so destroyed connections are counted right
     */
    public get availableConnectionCount(): number {
        const pool = this._pool as any;
        if (!this.connectionLimit) return Infinity; // mysql2: 0 means no limit
        if (!pool?._allConnections) return this.connectionLimit;
        return this.connectionLimit - pool._allConnections.length + pool._freeConnections.length;
    }

    /**
     * @param settings pool settings
     * @param clusterName cluster name used for prefix
     * @param context the logger and the metrics name of the cluster. Left out: the module
     * logger, and the name of Metrics.init
     */
    constructor(
        settings: IMixedPoolSettings,
        clusterName: string,
        context: IClusterContext = { logger: Logger }
    ) {
        this._context = context;
        this._logger = context.logger;
        this.id = settings.id;
        this.host = settings.host;
        this.port = settings.port;
        this.name = settings.name ? settings.name : `${this.host}:${this.port}`
        // the host:port of a host without a name is a server attribute (#160)
        this.serverAttributes = context.serverAttributes;
        this.metricName = context.serverAttributes === false && !settings.name
            ? String(this.id) : this.name
        this._logger.debug(`Configure pool named ${this.name} ${this.host}:${this.port}`);

        this._user = settings.user;
        this._password = settings.password;
        this._database = settings.database;
        this._queryTimeout = settings.queryTimeout;
        this._slowQueryTime = settings.slowQueryTime;
        this._redisFactor = settings.redisFactor;
        this._redisExpire = settings.redisExpire;
        this._flags = settings.flags;
        this._timezone = settings.timezone;
        // a Pool built without the settings schema lets mysql2 ask for the key too
        const { ssl, serverPublicKey, allowPublicKeyRetrieval = true } = settings;
        this._security = {
            // false, a host that turned the ssl of the defaults off, is left out as well
            ...(ssl !== undefined && ssl !== false ? { ssl } : {}),
            ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
            allowPublicKeyRetrieval
        };

        this.connectionLimit = settings.connectionLimit;
        // a Pool built without the settings schema still keeps its statements, probes its
        // idle connections and resets a connection after many statements
        this._maxPreparedStatements = settings.maxPreparedStatements ?? 100;
        this._session = new SessionState(
            this.name, this._database, settings.resetTimeout ?? 1000, this._maxPreparedStatements,
            settings.resetAfterStatements ?? 1000, this._logger
        );

        this._reaper = new IdleConnectionReaper(
            settings.minConnections,
            settings.idleTimeout,
            settings.idleCheckInterval,
            this._idlePing(settings.healthCheck as IHealthCheck, settings.idleCheckInterval)
        );

        this._checksApart = !!settings.healthCheck;
        this._status = new PoolStatus(this, settings, false, () => this._nodeWentDown(), context);
        this._borrow = new Borrow({
            id: this.id,
            name: this.name,
            connectionLimit: this.connectionLimit,
            status: this._status,
            mysqlPool: () => this._pool,
            closing: () => this._closing !== undefined && this._closing === this._pool,
            notConnected: () => this._notConnected()
        }, this._session, this._reaper, settings.probeIdle ?? 1000, settings.probeTimeout ?? 1000,
            this._logger);

        this._logger.info("configuration pool finished in host: " + this.host);
    }

    /**
     * Create pool connection
     */
    public async connect(outcome: ICheckOutcome = {}) {
        this._disconnected = false;
        // after a disconnect(), not valid from here until a check of this connect() passes
        this.status.connecting();
        const attempt = this._newAttempt(outcome);
        // flags of the settings are used as they are. Without them the server decides
        const flags = this._flags === undefined ? await this._flagsFromServer() : this._flags;
        if (attempt !== this._connectAttempt) {
            throw new Error("pool in host " + this.host + " was closed or connected again while connecting");
        }

        const flagsMeta = flags === undefined ? undefined : { flags };
        this._logger.debug("Creating pool in host: " + this.host, flagsMeta);
        // left out when unset, so mysql2 keeps its default flags. mysql2 takes a string too
        const flagsOption = flags === undefined ? {} : { flags: flags as string[] };
        this._flagsOption = flagsOption;
        this._pool = mysql.createPool({
            ...this._connectionOptions(),
            connectionLimit: this.connectionLimit,
            maxPreparedStatements: this._maxPreparedStatements,
            ...flagsOption
        })
        // Nothing is opened here: the check below opens the connection, within its own
        // timeout. One that a connect() without a disconnect() left is closed, and a
        // query that is still out on it is told where to ask instead
        const replaced = this._check;
        this._check = this._checksApart
            ? new CheckConnection(
                { ...this._connectionOptions(), ...flagsOption }, this._database, this.name,
                this._logger)
            : undefined;
        replaced?.close(this._check);

        this._reaper.start(this._pool as any);
        this.status.startTimerCheck(); // marks the status active, and undoes the stop of a disconnect()
        this._connectEvents();
        await this.status.checkStatus(outcome);

        if (this.status.isValid) {
            // A disconnect() or a later connect() came during the check: this connect()
            // tells nothing, so no pool_connected comes after a pool_disconnected
            if (attempt !== this._connectAttempt) return;
            this._logger.info('Pool is connected');
            this._emitToApp('pool_connected', this.id);
        } else {
            throw new Error("pool in host " + this.host + " is not valid");
        }
    }

    /**
     * What a connection to this node needs. The pool, the login that asks the server for
     * its version and the check connection all use it, so an option added here reaches all
     * @private
     */
    private _connectionOptions() {
        return {
            host: this.host,
            port: this.port,
            user: this._user,
            password: this._password,
            database: this._database,
            ...(this._timezone !== undefined ? { timezone: this._timezone } : {}),
            ...this._security
        };
    }

    /**
     * Log in once to read the server's greeting and pick the flags this node needs.
     * A failed login is not an error here: the pool is created anyway and reports the node itself
     * @private
     */
    private async _flagsFromServer(): Promise<string[] | undefined> {
        const probe = probeServer(this._connectionOptions());
        this._probe = probe;

        let greeting: IServerGreeting | undefined;
        let error: string | undefined;
        try {
            greeting = await probe.greeting;
        } catch (e) {
            // the code names the cause. The message stays out: for a refused login it holds the user name
            error = e?.code || (e?.errno ? "errno " + e.errno : "unknown");
        }
        // disconnect() or a later connect() took over: connect() rejects, nothing to decide or log
        if (this._probe !== probe) return undefined;
        this._probe = undefined;

        const decision = flagsForServer(greeting);
        const meta = {
            pool: this.name,
            serverVersion: greeting?.serverVersion,
            reason: decision.reason,
            ...(decision.flags ? { flags: decision.flags } : {}),
            ...(error ? { error } : {})
        };
        const pool = "Pool " + this.name + ": ";

        if (!greeting) {
            this._logger.warn(pool + "could not read the server version, connecting with " +
                decision.flags, meta);
        } else if (decision.reason === 'version_unreadable') {
            this._logger.warn(pool + "server version is not readable, connecting with " +
                decision.flags, meta);
        } else if (decision.flags) {
            this._logger.info(pool + "server " + greeting.serverVersion + " needs " +
                decision.flags + ", set flags in the settings to override", meta);
        } else {
            this._logger.debug(pool + "server " + greeting.serverVersion +
                " keeps the default flags of mysql2", meta);
        }
        return decision.flags;
    }

    /**
     * The error of a query that reaches the pool before connect() created the mysql2 pool.
     * The cluster sends queries of a pinned service to its node without looking at the status
     * @private
     */
    private _notConnected(): Error {
        const error: any = new Error("pool in host " + this.host + " is not connected yet");
        error.code = 'POOL_NOT_CONNECTED';
        return PoolStatus.ownError(error);
    }

    /**
     * Connect events in pool
     * @private
     */
    private _connectEvents() {
        this._pool.on("connection", (connection) => {
            // mysql2 gives a connection of its pool one listener for a single 'error' only, and
            // an 'error' event with no listener throws: in a handler of the socket, that is an
            // uncaughtException. A command that waits gets its error through its callback, so
            // an event here is one no caller can see, such as the close of a prepared statement
            // that mysql2 sends on a connection end() closed already (#193)
            connection.on('error', (error: any) => {
                this._logger.debug("Pool " + this.name + ": an error no command was waiting " +
                    "for, on a connection", { nodeId: this.id, pool: this.name,
                    code: error?.code, error: error?.message });
            });
            this._logger.debug("Open connection");
            this._emitToApp('connection', connection, this.id);
        })

        this._pool.on("release", (connection) => {
            this._reaper.onRelease(connection);
            this._logger.debug("Connection closed");
            this._emitToApp('release', connection, this.id);
        })

        this._pool.on('acquire', (connection) => {
            this._reaper.onAcquire(connection);
            this._logger.debug("Connection is acquire");
            this._emitToApp('acquire', connection, this.id);
        })
    }

    /**
     * Emit an event of this pool to the listeners of the app. Those of a connection run
     * inside a handler of mysql2, where a throw would lose the connection or leave a query
     * pending for ever. Those of pool_connected and pool_disconnected run inside connect()
     * and disconnect(), which a throw would reject or cut short. So a listener that throws
     * is logged at warn, and the throw goes no further
     * @param args what the listeners get, the id of the pool last
     * @private
     */
    private _emitToApp(
        event: 'connection' | 'acquire' | 'release' | 'pool_connected' | 'pool_disconnected',
        ...args: unknown[]
    ) {
        try {
            Events.emit(event, ...args);
        } catch (thrown) {
            let error: unknown;
            try {
                error = thrown?.message || thrown;
            } catch {
                // a revoked proxy, a message getter that throws
                error = 'unreadable error';
            }
            this._logger.warn("Pool " + this.name + ": a listener of the " + event + " event threw",
                { nodeId: this.id, pool: this.name, error });
        }
    }

    /**
     * Close pool connection. A second call with no connect() in between does nothing: mysql2
     * ends its pool once, and an end() again asks the connections it is closing to log out
     * again, which they answer with an error (#172). The mysql2 pool is ended once no reset is
     * out on one of its connections, within resetTimeout, see SessionState.resetsDone() (#193)
     * @returns resolves once end() of the mysql2 pool was called. A call that ends no pool,
     * such as a second one, returns what the call before it did
     */
    public disconnect(): Promise<void> {
        if (this._disconnected) return this._closed;
        this._disconnected = true;
        this._logger.debug("closing pool in host: " + this.host);
        // a connect() that still asks the server must not open a pool after this
        this._connectAttempt++;
        this._probe?.cancel();
        this._probe = undefined;
        this._check?.close();
        this._check = undefined;
        // a KILL QUERY of killOnAbort that is out ends as failed, so its call settles now
        [...this._kills].forEach(cancel => cancel());
        if (this._pool && this._pool !== this._ended) {
            const pool = this._pool;
            this._ended = pool;
            const end = () => {
                if (this._closing === pool) this._closing = undefined;
                pool.end((error) => {
                    if (error) {
                        this._logger.error(error.message);
                    }
                });
            };
            // with no reset out, at once, as before
            if (this._session.resetting) {
                this._closing = pool;
                this._closed = this._session.resetsDone().then(end);
            } else {
                this._closed = Promise.resolve();
                end();
            }
        }
        this.status.active = false;
        this.status.stopTimerCheck();
        // The requests that wait for a connection of a pool end() waits for fail now, as end()
        // fails them, after the status stopped: passive health hears of none of them. A
        // connection that comes free meanwhile, or one mysql2 opens for the next of them after
        // a connection was destroyed, must not reach them
        const queue = (this._closing as any)?._connectionQueue;
        if (typeof queue?.shift === 'function' && typeof queue.push === 'function') {
            this._failQueue(queue, () => new Error('Pool is closed.'));
        }
        this._reaper.stop();
        this._emitToApp('pool_disconnected', this.id);

        this._logger.info("pool named " + this.name + " closed");
        return this._closed;
    }

    /**
     * Pool query
     * @param sql mysql query string
     * @param queryOptions query options like timeout, database, multipleStatements etc
     * @param outcome gets `sent`: whether the statement went to the server. A failed call
     * also writes it on its error, when the error can take it. Gets `aborted: true` when the
     * signal of the options ended the call, which then rejects with the reason of the signal
     * as it is: nothing is written on it, and passive health is not told
     * @param call the values, valuesInText, probe and timing, see IPoolCall
     */
    public async query<T extends QueryResult>(
        sql: string, queryOptions?: IQueryOptions, outcome: IQueryOutcome = {},
        call: IPoolCall = {}
    ): Promise<T | T[]> {
        const { values, valuesInText = false, probe = true, timing = {} } = call;
        return new Promise((resolve, reject) => {
            outcome.sent = false;
            timing.step = 'queue';
            timing.queuedMs = 0;
            queryOptions = {
                timeout: this._queryTimeout,
                database: this._database,
                redisFactor: this._redisFactor,
                redisExpire: this._redisExpire,
                ...queryOptions
            }
            const signal = queryOptions.signal;
            const poolMetricOption: IOperationMetricOptions = {
                ...this._metricOptions(queryOptions.database),
                sql
            }
            if (queryOptions?.serviceId) {
                poolMetricOption.serviceName = queryOptions?.serviceName
                    ? queryOptions.serviceName
                    : String(queryOptions.serviceId);
            }

            const queryTimer = new QueryTimer();
            queryTimer.start();

            // An abort or packets out of order settle the call before mysql2 calls back, if it
            // ever does. Settle only once
            let settled = false;
            // the connection of the call, from its arrival until the call settled
            let held: mysql.PoolConnection | undefined;
            // the listener of the signal while the statement runs
            let stopAbort: (() => void) | undefined;
            // every way the call settles comes here. The timer of the statement goes with its
            // reply, or with the connection, see SessionState.send()
            const stopListening = () => stopAbort?.();
            const fail = (error: any, conn?: mysql.PoolConnection) => {
                if (settled) return;
                settled = true;
                stopListening();
                queryTimer.end();
                Metrics.recordOperation(queryTimer.get(), {
                    ...poolMetricOption, error, step: timing.step,
                    waitSeconds: timing.queuedMs / 1000
                });
                // Before the caller hears of it, so every call after this one sees the node
                // as it is now. An error that came without a connection was told by the
                // borrow. The check of a node with a healthCheck block is not here: it asks on
                // its own connection. That of a node without one is, and passive health skips it
                if (conn) this._status.realFailure(error, false);
                this._handBack(conn, error);
                Pool._writeSent(error, outcome.sent);
                reject(error);
            }
            // the signal ended the call: its reason as it is, recorded as the error of the
            // attempt. The abort is never told to passive health
            const abort = (reason: unknown) => {
                settled = true;
                outcome.aborted = true;
                queryTimer.end();
                Metrics.recordOperation(queryTimer.get(), {
                    ...poolMetricOption, error: reason || {}, step: timing.step,
                    waitSeconds: timing.queuedMs / 1000
                });
                reject(reason);
            }
            // The signal of the app calls this inside its abort(). Nothing may be thrown there.
            // The reset, the USE or the statement may still run on the connection, so it is
            // destroyed, never handed back: the pool opens a new one in its place
            const onAbort = () => {
                if (settled) return;
                // before the connection is destroyed, so no callback destroy() runs can win
                settled = true;
                outcome.aborted = true;
                stopListening();
                // the server thread of a statement that went out, read before its connection
                // goes: killOnAbort ends it on the server too (#219)
                const thread = queryOptions.killOnAbort && outcome.sent ? held?.threadId : null;
                try {
                    this._borrow.drop(held);
                } catch (thrown) {
                    this._logger.warn("Pool " + this.name + ": could not destroy the " +
                        "connection of an aborted query", { nodeId: this.id, pool: this.name,
                        error: thrown?.message || thrown });
                }
                const reason = abortReason(signal);
                if (typeof thread !== 'number') return abort(reason);
                timing.step = 'kill';
                timing.enter?.('kill');
                const bound = this._killBound(
                    queryOptions.killTimeout, Pool._withinTimer(queryOptions.timeout));
                this._killQuery(thread, bound).then(result => {
                    timing.kill = result;
                    abort(reason);
                });
            };

            // The borrow takes the connection, probes it after idle, resets it when dirty,
            // sends USE for another database and reads the session when the guard below needs
            // its sql_mode or charset.
            // An abort meanwhile is the borrow's as well
            const asked: IAbortOutcome = {};
            const { database, execute } = queryOptions;
            const timeout = Pool._withinTimer(queryOptions.timeout);
            const target = { database, timeout, valuesInText: valuesInText && !execute };
            this._borrow.take({ signal, target, probe }, asked, timing).then(conn => {
                held = conn;
                // the signal aborted after the borrow took its listener off
                if (signal?.aborted) return onAbort();
                stopAbort = whenAborted(signal, onAbort);
                // packets out of order: the borrow has dropped the connection by now
                this._borrow.watch(conn, error => fail(error, conn));
                const bound = queryOptions.execute;
                // values in the text, where the escaping does not hold. The borrow read the
                // session for such a call
                const refusal = !bound && valuesInText && this._valuesRefusal(conn, false);
                if (refusal) return fail(refusal, conn);

                this._logger.debug(`Query in pool by host ${this.host}`);
                // from here on the statement can run on the server, whatever comes back
                const before = timing.step;
                timing.step = 'statement';
                outcome.sent = true;
                const onReply = (error: mysql.QueryError | null, result: T) => {
                    this._session.observe(conn, error, result);
                    // held behind a read-back of the charset that failed: never written
                    if (Pool._heldBehindReadBack(error)) outcome.sent = false;
                    if (error) return fail(error, conn);
                    if (settled) return;
                    settled = true;
                    stopListening();
                    this._borrow.giveBack(conn);

                    queryTimer.end();
                    Metrics.recordOperation(queryTimer.get(), {
                        ...poolMetricOption, step: timing.step, waitSeconds: timing.queuedMs / 1000
                    });
                    if (queryTimer.get() >= this._slowQueryTime) {
                        this._logger.warn(`Query in pool named ${this.name} takes ` +
                            `${queryTimer.get()} sec`);
                    }

                    if (queryOptions.redis) {
                        const redisExpired = new Date().getTime() +
                            queryTimer.get() * 1000 * queryOptions.redisFactor;
                        const redisData: IRedisData = {
                            data: result,
                            expired: redisExpired
                        }
                        // the database the query asked for, as SessionState.prepare() took it
                        const key = cacheKey(
                            sql, this._timezone, queryOptions.database || this._database);
                        Redis.set(key, JSON.stringify(redisData), queryOptions.redisExpire);
                    }

                    resolve(result);
                };
                try {
                    // the only step a bound statement does differently. The timer of the pool
                    // covers its prepare too
                    if (bound) {
                        this._session.executed(conn, sql);
                        const ask = (sent: Reply) => conn.execute({ sql, values }, sent);
                        this._session.send(conn, timeout, ask, onReply, Pool._boundTimedOut);
                    } else {
                        const ask = (sent: Reply) => conn.query({ sql }, sent);
                        this._session.send(conn, timeout, ask, onReply);
                    }
                } catch (thrown) {
                    // mysql2 refused the call before it wrote anything, such as values
                    // with undefined in them: the statement never reached the connection
                    outcome.sent = false;
                    timing.step = before;
                    return fail(thrown, conn);
                }
                // mysql2 has the statement: from here onStep counts it as sent
                timing.enter?.('statement');
            }, error => {
                if (asked.aborted) return abort(error);
                fail(error);
            })
        })
    }

    /**
     * Send KILL QUERY for a thread of this node, on a connection of its own outside the pool and
     * its limit, with the settings and the flags of the pool (#219). The statement of that
     * thread stops, and rolls back, unless it had ended. Never rejects
     * @param thread the thread id of the connection whose statement is to stop
     * @param bound ms for the login and the KILL together
     * @returns killed: the server answered OK. gone: 1094, no such thread, so the statement
     * had ended. timed out: no answer within the bound. failed: the login or the KILL failed
     * @private
     */
    private _killQuery(thread: number, bound: number): Promise<KillResult> {
        return new Promise(resolve => {
            let connection: mysql.Connection | undefined;
            let done = false;
            const finish = (result: KillResult) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                this._kills.delete(cancel);
                try {
                    // A connection that answered goes with COM_QUIT. Any other is closed with its
                    // socket: mysql2's destroy() alone leaves it half-open on a node that does
                    // not answer
                    if (result === 'killed' || result === 'gone') connection?.end(() => undefined);
                    else if (connection) drop(connection);
                } catch {
                    // it is gone already
                }
                this._logger.info("Pool " + this.name + ": KILL QUERY for the statement of an " +
                    "aborted call: " + result,
                    { pool: this.name, nodeId: this.id, thread, result });
                resolve(result);
            };
            const timer = setTimeout(() => finish('timed out'), bound);
            // a kill that is out keeps no process alive: a process that exits may not send it
            timer.unref();
            const cancel = () => finish('failed');
            this._kills.add(cancel);
            // the app disconnected the pool, and a statement that was out ran on: no new login
            if (this._disconnected) return finish('failed');
            try {
                connection = mysql.createConnection({
                    ...this._connectionOptions(), ...this._flagsOption, connectTimeout: bound
                });
                // Nor do its socket and mysql2's timer of the login. mysql2 makes both in its
                // constructor: the net.Socket, which a TLS socket wraps later, and the timer
                const opened = connection as unknown as {
                    stream?: { unref(): void }, connectTimeout?: { unref(): void } | null
                };
                opened.stream?.unref();
                opened.connectTimeout?.unref();
                // a failed login comes here and to the callback below: the first one counts
                connection.on('error', () => finish('failed'));
                connection.query({ sql: 'KILL QUERY ' + Math.trunc(thread) }, error => {
                    if (!error) return finish('killed');
                    finish(error.errno === ER_NO_SUCH_THREAD ? 'gone' : 'failed');
                });
            } catch {
                finish('failed');
            }
        });
    }

    /**
     * The bound of the KILL QUERY of killOnAbort for a call (#219): its killTimeout, else its
     * timeout, else KILL_BOUND, and at most KILL_BOUND, also for a caller of the pool that
     * skips the check of the cluster. A killTimeout function is called here, as the kill is
     * about to be sent. When it throws or returns anything but an integer from 1 to KILL_BOUND,
     * the kill gets the bound of the timeout, with one warn line. Never throws
     * @param killTimeout the option of the call
     * @param timeout the timeout of the call, within the timer, 0 or undefined for none
     * @private
     */
    private _killBound(killTimeout: IQueryOptions['killTimeout'], timeout: number): number {
        const fallback = Math.min(timeout || KILL_BOUND, KILL_BOUND);
        if (typeof killTimeout !== 'function') return Math.min(killTimeout ?? fallback, KILL_BOUND);
        let returned: unknown;
        let threw = false;
        try {
            returned = killTimeout();
            // an async function: the rejection of its promise is not left unhandled
            const then = (returned as any)?.then;
            if (typeof then === 'function') then.call(returned, undefined, () => undefined);
        } catch (thrown) {
            threw = true;
            returned = thrown;
        }
        if (!threw && typeof returned === 'number' && Number.isInteger(returned) && returned >= 1
            && returned <= KILL_BOUND) {
            return returned;
        }
        let told: string;
        try {
            told = threw ? "threw: " + String((returned as any)?.message || returned)
                : "returned " + (typeof returned === 'string' ? JSON.stringify(returned)
                    : String(returned)) + ", not an integer from 1 to " + KILL_BOUND;
        } catch {
            told = (threw ? "threw" : "returned") + " a value that is not text";
        }
        this._logger.warn("Pool " + this.name + ": killTimeout of an aborted call " + told +
            ". The kill gets " + fallback + " ms",
            { pool: this.name, nodeId: this.id, bound: fallback });
        return fallback;
    }

    /**
     * Pool query by mysql transaction
     * @param sqls array of sql queries
     * @param queryOptions query options like timeout, database etc.
     */
    public async multiStatementQuery<T extends QueryResult>(sqls: string[], queryOptions: IQueryOptions): Promise<T[]> {
        return new Promise((resolve, reject) => {
            queryOptions = {
                timeout: this._queryTimeout,
                database: this._database,
                ...queryOptions
            }
            // for every command of the transaction, the USE and the ROLLBACK
            queryOptions.timeout = Pool._withinTimer(queryOptions.timeout);
            // no sql: a transaction has no single operation name
            const poolMetricOption = this._metricOptions(queryOptions.database);

            const queryTimer = new QueryTimer();
            queryTimer.start();
            const results: T[] = [];
            // every command of the transaction within the timeout, see SessionState.send()
            const send = (conn: PoolConnection, sql: string, reply: Reply) => {
                const ask = (sent: Reply) => conn.query({ sql }, sent);
                this._session.send(conn, queryOptions.timeout, ask, reply);
            };

            let settled = false;
            const fail = (error: any, conn?: mysql.PoolConnection, rollback: boolean = false) => {
                if (settled) return;
                settled = true;
                queryTimer.end();
                Metrics.recordOperation(queryTimer.get(), { ...poolMetricOption, error });
                // passive health and the dirty rule, as in query(): an error reply leaves the
                // session dirty, and a 1047 drops the connection at its release
                if (conn) {
                    this._status.realFailure(error, false);
                    this._session.observe(conn, error);
                }
                // a broken connection can't roll back; destroying it makes the server discard the transaction
                if (rollback && !isBroken(error)) {
                    send(conn, 'ROLLBACK', (errorR, resultR) => {
                        if (errorR) {
                            this._logger.error("Rollback failed in pool by host " + this.host +
                                ": " + errorR.message);
                            // the connection may have been lost under the rollback
                            this._status.realFailure(errorR, false);
                            this._borrow.giveBack(conn, true);
                        } else {
                            // clean, unless the transaction turned autocommit off
                            this._session.observe(conn, undefined, resultR);
                            this._borrow.giveBack(conn);
                        }
                        reject(error);
                    });
                    return;
                }
                this._handBack(conn, error);
                reject(error);
            }

            // A reset when the connection is dirty, a USE when it is on another database.
            // The transaction ends with its own COMMIT or ROLLBACK, so a clean reply of it
            // sends the connection back with no reset
            const { database, timeout } = queryOptions;
            this._borrow.take({ target: { database, timeout } }).then(conn => {
                // queries run one after another; commit only after the last one succeeded
                const runQuery = (index: number) => {
                    if (index >= sqls.length) {
                        this._logger.debug("Commit transaction in pool by host " + this.host);
                        send(conn, 'COMMIT', (errorC, resultC) => {
                            if (errorC) return fail(errorC, conn, true);
                            if (settled) return;
                            settled = true;

                            queryTimer.end();
                            Metrics.recordOperation(queryTimer.get(), poolMetricOption);
                            // clean, unless the transaction turned autocommit off
                            this._session.observe(conn, undefined, resultC);
                            this._borrow.giveBack(conn);
                            resolve(results);
                        });
                        return;
                    }

                    send(conn, sqls[index], (errorQ, result: T) => {
                        if (errorQ) return fail(errorQ, conn, true);
                        // every header here says a transaction is open: the database rule only
                        this._session.observeDatabase(conn, result);
                        results.push(result);
                        runQuery(index + 1);
                    });
                }

                this._logger.debug("Start transaction in pool by host " + this.host);
                send(conn, 'START TRANSACTION', errorT => {
                    if (errorT) return fail(errorT, conn);
                    runQuery(0);
                })
            }, error => fail(error))
        })
    }

    /**
     * Metric attributes of a query attempt in this pool
     * @param database database the query runs in
     * @private
     */
    private _metricOptions(database: string): IOperationMetricOptions {
        return {
            poolName: this.metricName,
            host: this.host,
            port: this.port,
            database,
            clusterName: this._context.clusterName,
            serverAttributes: this._context.serverAttributes
        }
    }

    /**
     * The error of a bound statement that ran out of its timeout, see SessionState.send(): the
     * package's own, as when only the pool timed the prepare. The code is the one mysql2 gives
     * a timeout, so the connection counts as broken and is destroyed
     * @private
     */
    private static _boundTimedOut(): Error {
        return PoolStatus.ownError(timeoutError("Query inactivity timeout"));
    }

    /**
     * The timeout of a call, within the longest wait of a timer: a longer one would make the
     * timer of a command fire after 1 ms, and destroy the connection.
     * Undefined and 0, no timeout, stay as they are
     * @param timeout the timeout option of the call
     * @private
     */
    private static _withinTimer(timeout: number): number {
        return timeout > LONGEST_TIMER ? LONGEST_TIMER : timeout;
    }

    /**
     * The error of a query() whose values are in its text, on a connection with
     * NO_BACKSLASH_ESCAPES: the escaping of mysql2 does not protect a value there
     * @private
     */
    private static _unsafeSqlMode(): Error {
        const error: any = new Error("The server has NO_BACKSLASH_ESCAPES on for this " +
            "connection: values written into the SQL text are not safe, so the statement was " +
            "not sent. Use execute() to send the values bound by the server");
        error.code = 'MDC_UNSAFE_SQL_MODE';
        return error;
    }

    /**
     * The error of a query() whose values are in its text, on a connection whose session reads
     * the text in another charset than the one mysql2 sends it in, either of them multi-byte as
     * SessionState.unsafeCharset() says, or whose charset could not be read: the escaping of
     * mysql2 does not protect a value there (#48)
     * @param charset the charset of the session. Undefined: not known
     * @param sent the charset mysql2 sends the text in
     * @private
     */
    private static _unsafeCharset(charset?: string, sent?: string): Error {
        const error: any = new Error((charset === undefined
            ? "The character set of the session of this connection could not be read"
            : "The session of this connection reads SQL text as " + charset + ", and mysql2 " +
            "sends it as " + (sent ?? "another character set")) + ": values written into " +
            "the SQL text are not safe, so the statement was not sent. Use execute() to send " +
            "the values bound by the server");
        error.code = 'MDC_UNSAFE_CHARSET';
        return error;
    }

    /**
     * Why a statement with values written into its text may not go on the connection, or
     * undefined when it may: the sql_mode has NO_BACKSLASH_ESCAPES, or the session and mysql2
     * differ in their charset as SessionState.unsafeCharset() says (#48). The borrow and
     * askSession() of withConnection() read the session first, so only a probe whose row did
     * not tell leaves either unknown
     * @param unknownRefused an unknown sql_mode or charset counts as unsafe: for a statement of
     * withConnection(). query() lets it through, as it did before
     * @private
     */
    private _valuesRefusal(
        conn: mysql.PoolConnection, unknownRefused: boolean
    ): Error | undefined {
        const modeUnknown = !this._session.sqlModeKnown(conn);
        if (this._session.noBackslashEscapes(conn) || (unknownRefused && modeUnknown)) {
            return Pool._unsafeSqlMode();
        }
        const charset = this._session.charset(conn);
        if (this._session.unsafeCharset(conn) || (unknownRefused && charset === undefined)) {
            return Pool._unsafeCharset(charset, this._session.sentCharset(conn));
        }
        return undefined;
    }

    /**
     * Write on the error of a failed query() whether its statement was sent. A frozen error,
     * or one that is no object, goes to the caller without it: the outcome says it too
     * @param error what the query is rejected with
     * @param sent whether the statement went to the server
     * @private
     */
    private static _writeSent(error: any, sent: boolean): void {
        try {
            error.sent = sent;
        } catch {
            // the outcome of the call carries it
        }
    }

    /**
     * Hand connection back to the pool, or destroy it if it's broken so it's never reused.
     * A dirty one is reset first, see Borrow
     * @param conn connection to hand back
     * @param error error from mysql
     * @private
     */
    private _handBack(conn: mysql.PoolConnection, error?: any) {
        if (conn) this._borrow.giveBack(conn, isBroken(error));
    }

    /**
     * Take one connection out of the pool and lend it to the app: probed on the way out when
     * it was idle longer than probeIdle, with no database change, no timeout and no metric.
     * One request to mysql2, which waits when the pool is at its limit. The pool sees neither
     * the database nor the transaction the app leaves on it, so the release() of the app resets
     * it before it goes back, a second release() does nothing, and a query of the pool that
     * gets it sends USE first, see Borrow.lend(). Rejects with the error object of mysql2, or
     * with the error of the last probe when no connection passed.
     * With a signal the wait ends when the signal aborts: the call rejects with the reason of
     * the signal, its request leaves the queue of mysql2, and a connection that still arrives
     * for it is released. No listener stays on the signal once the call settled. See Borrow
     * @param signal ends the wait when it aborts
     * @param outcome filled with `aborted: true` when the call was rejected by the abort
     */
    public async getConnection(
        signal?: AbortSignal, outcome: IAbortOutcome = {}
    ): Promise<PoolConnection> {
        const connection = await this._borrow.take({ signal }, outcome);
        this._borrow.lend(connection);
        return connection;
    }

    /**
     * Fail every request that waits for a connection of this pool. Connections in use and
     * logins that are still running are left alone
     * @param error error the waiting requests are failed with
     * @returns how many requests were failed. 0 before connect() created the mysql2 pool
     */
    public failWaiting(error: Error): number {
        // mysql2 keeps the callbacks of the waiting requests here, called as (error, connection)
        const queue = (this._pool as any)?._connectionQueue;
        if (!queue) return 0;
        // the error is the app's. A health check that waits must not report its code as the
        // server's
        PoolStatus.ownError(error);

        const failed = this._failQueue(queue, () => error);
        this._logger.info("Pool " + this.name + ": failed " + failed + " requests that " +
            "waited for a connection in host " + this.host,
            { nodeId: this.id, pool: this.name, failed });
        return failed;
    }

    /**
     * The node went down: fail every request that waits for one of its connections, as
     * failWaiting() does, each with an MDC_NODE_DOWN error of its own. The status query of the
     * legacy check that waits keeps its place, so the check counts no failure for it.
     * Connections in use and logins that are still running are left alone. PoolStatus calls it.
     * One info line when a request was failed. A queue that is not the one mysql2 3 keeps is
     * left as it is, with one warn line
     * @private
     */
    private _nodeWentDown(): void {
        const queue = (this._pool as any)?._connectionQueue;
        if (!queue) return;
        if (typeof queue.shift !== 'function' || typeof queue.push !== 'function') {
            this._logger.warn("Pool " + this.name + " went down, but the queue of this mysql2 " +
                "cannot be read: the requests that wait for a connection stay in it",
                { nodeId: this.id, pool: this.name });
            return;
        }
        const failed = this._failQueue(
            queue, () => this._nodeDownError(), callback => this._borrow.isCheck(callback)
        );
        if (!failed) return;
        this._logger.info("Pool " + this.name + " went down: failed " + failed + " requests that " +
            "waited for a connection in host " + this.host,
            { nodeId: this.id, pool: this.name, failed });
    }

    /**
     * The error of a request that waited for a connection of this node when it went down: a
     * new object for each request. No statement was sent. The package's own, so passive health
     * and a check never count it
     * @private
     */
    private _nodeDownError(): Error {
        const error = new Error("The node " + this.host + ":" + this.port +
            " went down while the request waited for a connection");
        return this._borrow.markNodeDown(Object.assign(PoolStatus.ownError(error), {
            code: 'MDC_NODE_DOWN', sent: false, nodeId: this.id
        }));
    }

    /**
     * Fail the requests that wait in the queue of mysql2, each with what errorFor() returns.
     * A request that `spared` names keeps its place in the queue
     * @param queue the queue of the mysql2 pool, with the callbacks of the waiting requests,
     * called as (error, connection)
     * @returns how many requests were failed
     * @private
     */
    private _failQueue(
        queue: any, errorFor: () => Error, spared: (callback: unknown) => boolean = () => false
    ): number {
        // taken out first: a callback that asks again waits in the queue, it is not failed here
        const waiting: ((error: Error) => void)[] = [];
        for (let left = queue.length; left > 0; left--) {
            const callback = queue.shift();
            if (spared(callback)) queue.push(callback);
            else waiting.push(callback);
        }
        waiting.forEach(callback => {
            try {
                callback(errorFor());
            } catch (thrown) {
                // the requests behind it are already out of the queue and must still be failed
                this._logger.error("A request that waited in pool by host " + this.host +
                    " threw while it was failed: " + (thrown?.message || thrown));
            }
        });
        return waiting.length;
    }

    /**
     * Connection counts read from mysql2's own lists. All zeros before connect() created the
     * mysql2 pool. A connection that still logs in counts as used
     */
    public stats(): { used: number, idle: number, pending: number } {
        const pool = this._pool as any;
        if (!pool?._allConnections) return { used: 0, idle: 0, pending: 0 };
        return {
            used: pool._allConnections.length - pool._freeConnections.length,
            idle: pool._freeConnections.length,
            pending: pool._connectionQueue.length
        };
    }

    /**
     * What the last health check failed with, as PoolStatus.checkError keeps it: reduced to
     * code, errno and sqlState, a new object on every read, undefined when the last check got
     * its answer. The cluster reads it for nodes(). The results of ready and firstReady take
     * the outcome of their own connect() instead
     */
    public get checkError(): PoolStatus['checkError'] {
        return this._status.checkError;
    }

    /**
     * Whether the node holds its check connection right now: open, or logging in. False
     * for a node without a healthCheck block, and before the first check of a connect()
     */
    public get holdsCheckConnection(): boolean {
        return !!this._check?.held;
    }

    /**
     * Whether the check connection the node holds right now logged in. One that is still
     * logging in is not open. False for a node without a healthCheck block. Only PoolStatus
     * reads it
     * @internal
     */
    public get holdsOpenCheckConnection(): boolean {
        return !!this._check?.open;
    }

    /**
     * One query of a health check on the check connection of this node, which is opened
     * when none is held. Never through the pool, so it waits for no connection of the app
     * and is no query of the app to passive health. It sends a change of user to the database
     * of the node first, which query() does not, and has no timeout: the check has its own
     * timer and calls `asked.drop` when it gives up.
     * The attempt is one record of the operation metric, as a check through query() is.
     * Rejects with the error of mysql2, or with POOL_NOT_CONNECTED outside connect() and
     * disconnect()
     * @param sql the status query
     * @param keeps when given, the query goes out on a new connection beside the one the
     * node holds, which stays until the new one logged in. It says by the error of a new
     * one that did not log in whether the held one stays after that, too
     * @param asked gets `drop`, which drops the connection the query went to and no other:
     * a second connect() may have put a new one in its place by then
     */
    public checkQuery<T>(
        sql: string, keeps?: (error: any) => boolean, asked: { drop?: () => void } = {}
    ): Promise<T> {
        const metricOptions = { ...this._metricOptions(this._database), sql };
        const queryTimer = new QueryTimer();
        queryTimer.start();
        return this._askCheckConnection<T>(sql, this._check, keeps, asked).then(result => {
            queryTimer.end();
            Metrics.recordOperation(queryTimer.get(), metricOptions);
            return result;
        }, error => {
            queryTimer.end();
            Metrics.recordOperation(queryTimer.get(), { ...metricOptions, error });
            throw error;
        });
    }

    /**
     * Send the query on the check connection of this connect(). A second connect() without
     * a disconnect() closes that connection and holds a new one, also while a check logs
     * in or asks on the old one. A query that fails on a connection that was replaced
     * that way is asked again on the one that took its place. Not after a disconnect():
     * a check from before it is dropped, and asks nothing of a later connect()
     * @param check the connection to ask on
     * @param keeps see checkQuery()
     * @param asked see checkQuery()
     * @private
     */
    private _askCheckConnection<T>(
        sql: string, check = this._check, keeps?: (error: any) => boolean,
        asked: { drop?: () => void } = {}
    ): Promise<T> {
        if (!check) return Promise.reject<T>(this._notConnected());
        const answer = keeps ? check.queryOnNew<T>(sql, keeps, asked) : check.query<T>(sql, asked);
        return answer.catch(error => {
            if (!check.replacedBy) throw error;
            return this._askCheckConnection<T>(sql, check.replacedBy, undefined, asked);
        });
    }

    /**
     * Drop the check connection the node holds, so the next check opens a new one. A check
     * that gives up does not call this: it drops the connection it asked on, through the
     * `asked` of checkQuery(). No code of the package calls it. It is kept on purpose as a
     * hook for tests, which use it to leave a node without its check connection (#97)
     * @internal
     */
    public dropCheckConnection(): void {
        this._check?.drop();
    }

    /**
     * Count a connect() call, and tell its caller that no health check of that call is recorded
     * yet. The first check of the call says so when it is recorded. A call that is given up
     * before its check, or whose check is dropped, leaves it at that
     * @param outcome the object the caller of connect() handed in
     * @returns the number of this connect() call
     * @private
     */
    private _newAttempt(outcome: ICheckOutcome): number {
        outcome.recorded = false;
        return ++this._connectAttempt;
    }

    /**
     * The ping the reaper sends on the idle connections of this pool, for a node with a
     * healthCheck block: its check asks on a connection of its own, so nothing else uses a
     * pooled connection while the app is quiet. A node without the block has no ping. Its
     * check draws from the pool.
     * A ping gets the timeout of the block. One that fails takes its connection out of the
     * pool and is one debug line. It is no check: it moves no node and counts toward nothing.
     * The first such connection is also a warn line, and then at most one per
     * PING_WARN_EVERY_MS with the count since (#102): a ping that keeps failing, as when
     * idleCheckInterval is above the idle timeout of the network path, shows at the default
     * level
     * @param block the healthCheck block of the node, with every key, or nothing
     * @param idleCheckInterval the pace of the ping, for the warn line
     * @private
     */
    private _idlePing(block?: IHealthCheck, idleCheckInterval?: number): IIdlePing | undefined {
        if (!block) return undefined;
        return {
            timeout: block.timeout,
            removed: error => {
                // the code names the cause. A connection mysql2 dropped before has none
                this._logger.debug(
                    "Pool " + this.name + ": an idle connection failed its ping and was closed",
                    { pool: this.name, idlePing: 'failed', code: error?.code }
                );
                this._pingClosed++;
                const now = Date.now();
                const warnedAt = this._pingWarnedAt;
                if (warnedAt !== undefined && now - warnedAt < PING_WARN_EVERY_MS) return;
                const closed = this._pingClosed;
                this._pingClosed = 0;
                this._pingWarnedAt = now;
                this._logger.warn("Pool " + this.name + ": the idle ping closed " + closed +
                    (closed === 1 ? " connection that failed it" : " connections that failed it") +
                    (warnedAt === undefined ? "" : " since the last such line") + ". When it " +
                    "keeps doing so, idleCheckInterval (" + idleCheckInterval + " ms) may be " +
                    "above the idle timeout of the network path. At most one such line per " +
                    (PING_WARN_EVERY_MS / 60_000) + " minutes",
                    { pool: this.name, idlePing: 'closed', closed, idleCheckInterval });
            }
        };
    }

    /**
     * One attempt of withConnection() of the cluster: take a connection as query() does, lend
     * it to fn as an ILentConnection, and give it back once fn settled. The borrow gets the
     * connection on `database` and does not read its session: a query() of fn with values in
     * its text sends the probe of SessionState first while its sql_mode or charset is unknown,
     * and the statements fn sends while that is out wait behind it, in call order (#202).
     * Between the statements of fn nothing else is sent, so the user variables and a
     * transaction of fn stay until it settles.
     * Each statement goes through SessionState.send() with `timeout`, and its reply through
     * observe(). Its error carries `nodeId`, and `sent`: true once it was handed to mysql2.
     * Passive health hears of it as of an error of query(). After the first statement the
     * session is dirty, so the release resets it. An error that leaves the connection unusable,
     * a timeout or packets out of order destroy it at once, and a 1047 destroys it at the
     * release. Rejects with the error of the borrow, `sent: false`, with what fn rejected with,
     * as it is, or under retryNotReady with the 1047 of the first statement of fn, or with
     * the error of a first statement that waited behind a read-back of the charset that
     * failed, `sent: false`. An abort while fn runs settles at once with the reason: the
     * connection is destroyed, and the statements out reject with the reason. With killOnAbort
     * and a statement or the probe out then, the attempt rejects with the reason only once the
     * KILL QUERY for its thread is over, step 'kill', and `kill` of the outcome tells how it
     * ended (#219). One operation record per attempt
     * @param options the options of the call, see IWithConnectionOptions
     * @param outcome filled with how far the attempt got, see ILentOutcome
     * @param format writes the values of a query() of fn into its text, as query() of the
     * cluster does, or throws why it does not
     */
    public withConnection<T>(
        fn: (conn: ILentConnection) => Promise<T>, options: IWithConnectionOptions,
        outcome: ILentOutcome,
        format: (sql: string, values?: QueryValues) =>
            { sql: string, valuesInText: boolean } | { refusal: Error }
    ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            outcome.sent = false;
            const timing: IAttemptTiming = { step: 'queue', queuedMs: 0 };
            const settings = { timeout: this._queryTimeout, database: this._database, ...options };
            const { database, signal } = settings;
            const timeout = Pool._withinTimer(settings.timeout);
            const metric: IOperationMetricOptions = this._metricOptions(database);
            if (options.serviceId) {
                metric.serviceName = options.serviceName || String(options.serviceId);
            }
            const queryTimer = new QueryTimer();
            queryTimer.start();
            // the attempt settles once: by fn, the borrow or the abort
            let settled = false;
            // a falsy error is a failure too
            const record = (failed: boolean, error?: unknown) => {
                queryTimer.end();
                Metrics.recordOperation(queryTimer.get(), {
                    ...metric, ...(failed ? { error: error || {} } : {}), step: timing.step,
                    waitSeconds: timing.queuedMs / 1000
                });
            };
            // the reason of the signal as it is, never told to passive health
            const aborted = (reason: unknown) => {
                settled = true;
                outcome.aborted = true;
                record(true, reason);
                reject(reason);
            };

            const lend = (conn: mysql.PoolConnection) => {
                outcome.ran = true;
                // from here on the time of the attempt is the one of fn
                timing.step = 'statement';
                // what a statement gets once the connection takes none, see _lentClosed()
                let closed: (() => unknown) | undefined;
                // the statements out on the connection
                const out = new Set<IOutStatement>();
                // what the statements rejected with: fn rethrowing one is no error of its own
                const made = new Set<unknown>();
                let sentCount = 0;
                let stopAbort: () => void = () => undefined;
                // before the connection goes: what mysql2 calls back with after that is not
                // passed on, and passive health does not hear of a drop of the package
                const failOut = (error: unknown) => out.forEach(statement => statement.fail(error));
                const dropSafely = () => {
                    try {
                        this._borrow.drop(conn);
                    } catch (thrown) {
                        this._logger.warn("Pool " + this.name + ": could not destroy the " +
                            "connection of withConnection()", { nodeId: this.id, pool: this.name,
                            error: thrown?.message || thrown });
                    }
                };

                // The signal of the app calls this inside its abort(): nothing may be thrown.
                // Settled first, so no callback of the destroy wins. No argument to the drop:
                // a reason that is no Error would throw inside the socket
                const onAbort = () => {
                    if (settled) return;
                    settled = true;
                    stopAbort();
                    const reason = abortReason(signal);
                    // the server thread of a statement or the probe that is out, read before
                    // the connection goes: killOnAbort ends it on the server too (#219)
                    const thread = options.killOnAbort && out.size > 0 ? conn.threadId : null;
                    closed = () => reason;
                    failOut(reason);
                    dropSafely();
                    outcome.aborted = true;
                    if (typeof thread !== 'number') {
                        record(true, reason);
                        return reject(reason);
                    }
                    // the statements out rejected at once: only the call waits for the kill
                    timing.step = 'kill';
                    const bound = this._killBound(options.killTimeout, timeout);
                    this._killQuery(thread, bound)
                        .then(result => {
                            outcome.kill = result;
                            record(true, reason);
                            reject(reason);
                        });
                };
                stopAbort = whenAborted(signal, onAbort);
                // packets out of order: the borrow has dropped the connection by now
                this._borrow.watch(conn, error => {
                    closed ??= () => this._lentClosed('the connection was destroyed', false);
                    failOut(Pool._onNode(error, this.id, true));
                });

                // A command on the connection failed on the server or on the way. Passive
                // health hears of it. The first one with nothing of fn sent before it answered
                // 1047, or waited behind a read-back of the charset that failed and so was
                // never written: the attempt moves on, and the connection takes no more. One
                // that left the connection unusable fails the others out and destroys it
                const failedOnNode = (error: mysql.QueryError, first: boolean, sent: boolean) => {
                    Pool._onNode(error, this.id, sent);
                    this._status.realFailure(error, false);
                    const heldBack = Pool._heldBehindReadBack(error);
                    if (first && options.retryNotReady !== false &&
                        (error.errno === NOT_READY || heldBack)) {
                        outcome.notReady = error;
                        // nothing of fn reached the server, as for query()
                        if (heldBack) outcome.sent = false;
                        closed ??= () => this._lentClosed(heldBack
                            ? 'the first statement waited behind a read-back of the charset ' +
                                'that failed, and was never sent'
                            : 'the node answered the first statement with 1047, not ready', false);
                    }
                    if (isBroken(error)) {
                        closed ??= () => this._lentClosed('the connection was destroyed', false);
                        // After CLIENT_CHARSET_UNKNOWN none of the statements out was written,
                        // see CHARSET_UNKNOWN. They get this error, not the one mysql2 hands
                        // to each, so nothing written on that one reaches them
                        failOut(this._lentClosed('the connection was destroyed', !heldBack));
                        dropSafely();
                    }
                };

                // The statements of fn that wait for the probe of askSession(), in call order:
                // the query() that asked first. Undefined while no probe is out
                let held: IHeldStatement[] | undefined;
                // Read the sql_mode and the charset of the session with the probe of
                // SessionState, then let the held statements go. Not a statement of fn: it is
                // not counted as sent, and its error carries sent: false. As the first statement
                // of fn for the 1047 rule. Out on the connection, so an abort, the end of fn and
                // a drop fail it as they fail a statement: the held statements then fail as the
                // connection takes no more (#202)
                const askSession = () => {
                    let done = false;
                    const release = (error?: unknown) => {
                        const waiting = held ?? [];
                        held = undefined;
                        // the query() that asked cannot go without the answer
                        if (error !== undefined) waiting[0]?.fail(error);
                        waiting.forEach(next => next.go());
                    };
                    // Failed by an abort, the end of fn or a drop, all of which set closed
                    // first. The query that asked was never sent, so it gets closed() as the
                    // held statements do, not the error of the statements that were out
                    const ask: IOutStatement = {
                        fail: () => {
                            if (done) return;
                            done = true;
                            out.delete(ask);
                            release();
                        }
                    };
                    out.add(ask);
                    const onReply = (error: mysql.QueryError | null, result: unknown) => {
                        if (done) return;
                        done = true;
                        out.delete(ask);
                        this._session.learn(conn, error, result);
                        if (error) failedOnNode(error, sentCount === 0, false);
                        release(error ?? undefined);
                    };
                    try {
                        const sendAsk = (sent: Reply) => conn.query({ sql: SESSION_PROBE }, sent);
                        this._session.send(conn, timeout, sendAsk, onReply);
                    } catch (thrown) {
                        done = true;
                        out.delete(ask);
                        release(Pool._onNode(thrown, this.id, false));
                    }
                };

                const statement = (sql: string, values: any, bound: boolean): Promise<any> => {
                    let entry: IOutStatement | undefined;
                    const promise = new Promise<any>((resolveStatement, rejectStatement) => {
                        const fail = (error: unknown) => {
                            made.add(error);
                            rejectStatement(error);
                        };
                        // nothing went to mysql2
                        const refuse = (error: unknown) => fail(Pool._onNode(error, this.id, false));
                        if (closed) return fail(closed());
                        let text = sql;
                        let valuesInText = false;
                        if (bound) {
                            // As execute() of the cluster refuses them. mysql2 would send the
                            // prepare for a hole, and fail the statement after it
                            const unbindable = values !== undefined && values !== null &&
                                (!Array.isArray(values) || values.includes(undefined) ||
                                    values.some(value => typeof value === 'function'));
                            if (unbindable) {
                                return refuse(new TypeError("execute: values must be an array, " +
                                    "with no undefined and no function in it"));
                            }
                        } else {
                            let written: ReturnType<typeof format>;
                            try {
                                written = format(sql, values);
                            } catch (thrown) {
                                // What a value of the app threw while it was written: as it
                                // is, as query() of the cluster throws it. Not made by a
                                // statement, so fn rethrowing it is an error of fn's own
                                return rejectStatement(thrown);
                            }
                            if ('refusal' in written) return refuse(written.refusal);
                            text = written.sql;
                            valuesInText = written.valuesInText;
                            // A statement still out can change the sql_mode before this one
                            // runs. So can one held behind the probe of askSession(): the held
                            // statements all go once it is answered, so this one would go out
                            // before they are. Not held back: a later one would overtake it
                            if (valuesInText && out.size > 0) {
                                return refuse(Pool._lentModeMayChange());
                            }
                        }
                        let done = false;
                        const fails = (error: unknown) => {
                            if (done) return;
                            done = true;
                            out.delete(own);
                            fail(error);
                        };
                        const go = () => {
                            if (done) return;
                            // a held statement, once the connection takes no more
                            if (closed) return fails(closed());
                            // Known by now, from a reply of fn or from askSession(). An unknown
                            // one is refused too, should a probe not tell it
                            const refusal = valuesInText && this._valuesRefusal(conn, true);
                            if (refusal) return fails(Pool._onNode(refusal, this.id, false));
                            out.add(own);
                            // from here on the statement can run on the server
                            const order = ++sentCount;
                            outcome.sent = true;
                            const onReply = (error: mysql.QueryError | null, result: unknown) => {
                                if (done) return;
                                done = true;
                                out.delete(own);
                                this._session.observe(conn, error, result);
                                if (!error) return resolveStatement(result);
                                // the first statement and nothing else: nothing of fn ran.
                                // One held behind a read-back of the charset that failed was
                                // never written
                                failedOnNode(error, order === 1 && sentCount === 1,
                                    !Pool._heldBehindReadBack(error));
                                fail(error);
                            };
                            try {
                                if (bound) {
                                    this._session.executed(conn, sql);
                                    const ask = (sent: Reply) => conn.execute({ sql, values }, sent);
                                    this._session.send(conn, timeout, ask, onReply,
                                        Pool._boundTimedOut);
                                } else {
                                    const ask = (sent: Reply) => conn.query({ sql: text }, sent);
                                    this._session.send(conn, timeout, ask, onReply);
                                }
                            } catch (thrown) {
                                // mysql2 refused it before it wrote anything, such as values of
                                // execute with undefined in them
                                done = true;
                                out.delete(own);
                                sentCount--;
                                outcome.sent = sentCount > 0;
                                return refuse(thrown);
                            }
                            if (order === 1) this._session.used(conn);
                        };
                        const own: IHeldStatement = { fail: fails, go };
                        entry = own;
                        // behind a probe that is out: it goes once that is answered
                        if (held) {
                            held.push(own);
                            return;
                        }
                        // The sql_mode or the charset is unknown since the connection was
                        // opened or reset: the borrow no longer reads them, as most fn never
                        // write values into their text (#202)
                        if (valuesInText && this._session.mustAsk(conn)) {
                            held = [own];
                            return askSession();
                        }
                        go();
                    });
                    if (entry) entry.promise = promise;
                    return promise;
                };

                const finish = (failed: boolean, value: unknown) => {
                    if (settled) return;
                    settled = true;
                    stopAbort();
                    closed = () => this._lentClosed('its fn settled', false);
                    if (out.size > 0) {
                        // the statements of fn: those held behind a probe too, not the probe
                        const waiting = [...out, ...(held ?? [])]
                            .filter(statement => statement.promise);
                        // fn did not wait for it: nobody may be left to handle its rejection
                        this._logger.warn("Pool " + this.name + ": the fn of withConnection() " +
                            "settled with " + waiting.length + " statement(s) still out, the " +
                            "connection was destroyed", { nodeId: this.id, pool: this.name });
                        waiting.forEach(statement => statement.promise?.catch(() => undefined));
                        failOut(this._lentClosed('its fn settled while the statement was out, ' +
                            'and the connection was destroyed', true));
                        dropSafely();
                    } else {
                        this._borrow.giveBack(conn);
                    }
                    if (outcome.notReady !== undefined) {
                        record(true, outcome.notReady);
                        return reject(outcome.notReady);
                    }
                    if (!failed) {
                        record(false);
                        return resolve(value as T);
                    }
                    outcome.own = !made.has(value);
                    record(true, value);
                    reject(value);
                };

                const lent: ILentConnection = Object.freeze({
                    nodeId: this.id,
                    query: (sql: string, values?: QueryValues) => statement(sql, values, false),
                    execute: (sql: string, values?: unknown[]) => statement(sql, values, true)
                });
                this._logger.debug(`withConnection in pool by host ${this.host}`);
                let returned: unknown;
                try {
                    returned = fn(lent);
                } catch (thrown) {
                    return finish(true, thrown);
                }
                Promise.resolve(returned).then(
                    value => finish(false, value), error => finish(true, error)
                );
            };

            const borrowed: IAbortOutcome = {};
            // no probe: a query() of fn with values in its text reads the session, see askSession()
            const target = { database, timeout };
            this._borrow.take({ signal, target }, borrowed, timing).then(conn => {
                // the signal aborted as the connection arrived: nobody used it
                if (signal?.aborted) {
                    this._borrow.giveBack(conn);
                    return aborted(abortReason(signal));
                }
                lend(conn);
            }, error => {
                if (borrowed.aborted) return aborted(error);
                // the borrow told passive health
                settled = true;
                record(true, error);
                Pool._writeSent(error, false);
                reject(error);
            });
        });
    }

    /**
     * Whether mysql2 failed a command with CLIENT_CHARSET_UNKNOWN, which it held behind its
     * read-back of the charset and never wrote. A code that throws when read counts as none
     * @param error what mysql2 called back with
     * @private
     */
    private static _heldBehindReadBack(error: unknown): boolean {
        try {
            return typeof error === 'object' && error !== null
                && (error as { code?: unknown }).code === CHARSET_UNKNOWN;
        } catch {
            return false;
        }
    }

    /**
     * The error of a statement of the fn of withConnection() on a connection that takes none
     * any more: fn settled, the node answered its first statement with 1047, or the connection
     * was destroyed. Code MDC_CONNECTION_CLOSED
     * @param why the reason, for the message
     * @param sent the statement was handed to mysql2 before
     * @private
     */
    private _lentClosed(why: string, sent: boolean): Error {
        return Object.assign(
            new Error("The connection of withConnection() takes no more statements: " + why),
            { code: 'MDC_CONNECTION_CLOSED', sent, nodeId: this.id }
        );
    }

    /**
     * The error of a statement of withConnection() with values in its text while another
     * statement of fn is out: that one can change the sql_mode or the charset before mysql2
     * sends this one, so the check of either cannot hold. Code MDC_UNSAFE_SQL_MODE
     * @private
     */
    private static _lentModeMayChange(): Error {
        const error: any = new Error("Another statement of fn is still out on the connection " +
            "and could change the sql_mode or the character set before this one is sent: " +
            "values written into the SQL text are not safe, so the statement was not sent. " +
            "Await the statement before it, or use execute()");
        error.code = 'MDC_UNSAFE_SQL_MODE';
        return error;
    }

    /**
     * Write on the error of a statement of withConnection() its node and whether it was sent.
     * A frozen error, or one that is no object, goes as it is
     * @returns the same error
     * @private
     */
    private static _onNode(error: any, nodeId: number, sent: boolean): any {
        Pool._writeSent(error, sent);
        try {
            error.nodeId = nodeId;
        } catch {
            // see _writeSent()
        }
        return error;
    }
}

// A statement of the fn of withConnection() that is out on the connection: what settles it
// with an error, and its promise. Named below the class, so the lines above keep their numbers
interface IOutStatement {
    fail: (error: unknown) => void,
    promise?: Promise<unknown>
}

// A statement of the fn of withConnection() that waits for the probe of askSession(): go()
// sends it, or fails it when the connection takes no more by then
interface IHeldStatement extends IOutStatement {
    go: () => void
}
