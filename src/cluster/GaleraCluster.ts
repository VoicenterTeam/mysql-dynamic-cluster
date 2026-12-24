/**
 * Created by Bohdan on Sep, 2021
 */

import { IUserSettings } from "../types/SettingsInterfaces";
import {
    IAttemptTiming, IQueryOptions, IQueryOutcome, IQueryTiming, QueryValues, ClusterEvent,
    QueryResult, QueryStep, ILentConnection, ILentOutcome, IWithConnectionOptions, KillResult
} from '../types/PoolInterfaces'
import Logger from "../utils/Logger";
import { ILogger } from "../types/LoggerInterfaces";
import { IClusterContext } from "../types/ClusterContextInterfaces";
import { INodeError } from "../types/QueryErrorInterfaces";

import { PoolConnection } from 'mysql2';
// The format() and escape() mysql2 exports are these. Taken from the package's own dependency,
// 1.6 or later, whatever copy mysql2 resolves (#121)
import { escape as escapeValue, format as formatValues } from 'sql-escaper';
import { IPoolCall, KILL_BOUND, Pool } from "../pool/Pool";
import { abortReason } from "../utils/Abort";
import { failureText } from "../utils/FailureText";
import { ClusterHashing } from "./ClusterHashing";
import { mayTryNextNode } from "./QueryRetry";
import Metrics from "../metrics/Metrics";
import Events from "../utils/Events";
import Redis from "../Redis/Redis";
import { cacheKey } from "../utils/CacheKey";
import { IUserPoolSettings } from "../types/PoolSettingsInterfaces";
import { QueryTimer } from "../utils/QueryTimer";
import ServiceNames from "../utils/ServiceNames";
import { IRedisData } from "../types/RedisInterfaces";
import { QueryResultSource } from "../types/MetricsInterfaces";
import config from "../configs";
import {
    IClusterConnection, IGetConnectionOptions, INodeInfo, INodePoolStats, INodeReadyResult
} from "../types/NodeInterfaces";
import { types } from "util";

// each attempt of the node loop of a query, with what its pool filled in
type Attempts = { nodeId: number, timing: IAttemptTiming }[];

export class GaleraCluster {
    public connected: boolean = false;

    private readonly _pools: Pool[] = [];
    /**
     * Get all pools
     * @internal
     */
    public get pools(): Pool[] {
        return this._pools;
    }

    private readonly _useClusterHashing: boolean;
    private readonly _clusterHashing: ClusterHashing;
    private readonly _serviceNames: ServiceNames;
    private readonly _errorRetryCount: number; // retry count after query error
    private readonly _useRedis: boolean;
    // the timezone of the Dates query() writes into its text, the one every connection has
    private readonly _timezone?: string;
    // The database of every host, for the stale rows of a query that names none when no node
    // is valid (#206). When the hosts differ there is no telling which one it would run on.
    // Then this is a NUL, which no database has for a name, so nothing is found
    private readonly _database: string;

    private readonly _clusterName: string;
    private readonly _nullServiceName: string = "mdc"
    // the logger and the metrics name of this cluster, which it hands to its pools, its
    // hashing and its service names (#86). Not set on a cluster its constructor did not build
    private readonly _context?: IClusterContext;
    // the logger of this cluster, or the module logger when it has no context
    private get _logger(): ILogger {
        return this._context?.logger ?? Logger;
    }

    // the connect of the cluster that the first pool to pass started: the hashing, the event
    // and the log line. A later connect() call settles with it
    private _clusterConnect?: Promise<void>;
    // the connect() call that still runs, whose resolve a later call settles with too
    private _connecting?: Promise<void>;
    // a new object at every disconnect(): a connect() called before it no longer changes the
    // cluster
    private _generation?: object;
    // from a disconnect() until the next connect(): another disconnect() has nothing to close
    private _disconnected = false;
    // what that disconnect() resolves with: another one before the next connect() returns it
    private _closed?: Promise<void>;

    // the promise behind `ready`, and its resolver until a connect() call takes it
    private _ready: Promise<INodeReadyResult[]>;
    private _resolveReady?: (results: INodeReadyResult[]) => void;
    /**
     * Resolves once every pool finished the first connect of the current connect() call, with
     * one result per node. It never rejects. Pending until connect() is called. Every later
     * connect() call replaces it with a new promise
     */
    public get ready(): Promise<INodeReadyResult[]> {
        if (!this._ready) this._newReady();
        return this._ready;
    }

    // the promise behind `firstReady`, and its resolver until a connect() call takes it
    private _firstReady: Promise<INodeReadyResult[]>;
    private _resolveFirstReady?: (results: INodeReadyResult[]) => void;
    /**
     * Resolves when the first pool passed the first connect of the current connect() call, with
     * the results that are in by then, in the order of the nodes. When no pool passes it
     * resolves with every result, at the moment `ready` does. It never rejects. Pending until
     * connect() is called. Every later connect() call replaces it with a new promise
     */
    public get firstReady(): Promise<INodeReadyResult[]> {
        if (!this._firstReady) this._newFirstReady();
        return this._firstReady;
    }

    /**
     * @param context the logger and the metrics name of this cluster. Left out: the module
     * logger, and the name of Metrics.init
     */
    constructor(context?: IClusterContext) {
        this._context = context;
        this._logger.debug("Configuring cluster...");

        this._useClusterHashing = config.current.useClusterHashing
        this._clusterName = config.current.clusterName
        this._errorRetryCount = config.current.errorRetryCount
        this._useRedis = config.current.redis.enabled
        this._timezone = config.current.defaultPoolSettings.timezone
        const [database, ...others] = new Set(config.current.hosts.map(host => host.database));
        this._database = others.length > 0 ? '\u0000' : database;
        const poolIds: number[] = this._sortPoolIds(config.current.hosts);
        // the hosts whose id the cluster gave, and those of them that wrote 0
        const given: boolean[] = [];
        const wroteZero: boolean[] = [];

        config.current.hosts.forEach((poolSettings, index) => {
            if (!poolSettings.id) {
                // id 0 counts as not set
                wroteZero[index] = poolSettings.id === 0;
                given[index] = true;
                poolSettings.id = poolIds.length <= 0 ? 0 : poolIds[poolIds.length - 1] + 1;
                poolIds.push(poolSettings.id);
            }
            // a host without `host` never gets here: the settings schema rejects it
            this._pools.push(
                new Pool(poolSettings, this._clusterName, context)
            )
        })
        // One warning per host at most (#71). The app that wrote 0 is told when the node got
        // another id. An id that breaks a rule is kept as it is, and said in the same line.
        // A negative id and one that two hosts wrote never get here: the settings schema
        // refuses them
        config.current.hosts.forEach((poolSettings, index) => {
            const id = poolSettings.id;
            const broken: string[] = [];
            if (!Number.isInteger(id)) broken.push('is not an integer');
            // the hashing database keeps the id of a node in a signed TINYINT
            if (this._useClusterHashing && id > 127) {
                broken.push('is above 127, the highest id cluster hashing takes');
            }
            const host = `Host ${poolSettings.host}:${poolSettings.port}`;
            const which = broken.length ? `, which ${broken.join(' and ')}` : '';
            if (wroteZero[index] && id !== 0) {
                this._logger.warn(`${host} has id 0, which counts as not set: the node got ` +
                    `the id ${id}` + which);
            } else if (broken.length) {
                this._logger.warn(`${host} ${given[index] ? 'got' : 'uses'} the id ${id}${which}`);
            }
        })

        this._serviceNames = new ServiceNames(this, config.current.serviceMetrics, this._logger);
        const hashingSettings = config.current.clusterHashing;
        this._clusterHashing = new ClusterHashing(
            this, this._clusterName, hashingSettings, this._logger
        );

        this._logger.info("Cluster configuration finished");
    }

    /**
     * Sort pool ids for mix userSettings and autogenerated ids
     * @param pools pools passed in userSettings
     * @private
     */
    private _sortPoolIds(pools: IUserPoolSettings[]): number[] {
        const poolIds: number[] = [];
        pools.forEach(pool => {
            if (pool.id) poolIds.push(pool.id);
        })
        poolIds.sort((a, b) => a - b);
        return poolIds;
    }

    /**
     * Connect all cluster pools what created from host information in config
     */
    public async connect(): Promise<void> {
        this._disconnected = false;
        // the connection metrics of the pools are reported from here until disconnect()
        Metrics.registerPools(this._pools, this._context?.clusterName);
        // the first call resolves the promise `ready` already handed out, a later call a new one
        if (!this._resolveReady) this._newReady();
        const resolveReady = this._resolveReady;
        this._resolveReady = undefined;
        // the same for `firstReady`
        if (!this._resolveFirstReady) this._newFirstReady();
        const resolveFirstReady = this._resolveFirstReady;
        this._resolveFirstReady = undefined;
        // what an earlier call left: the connect of the cluster, or the call that still runs
        const clusterConnect = this._clusterConnect;
        const earlier = this._connecting;
        const generation = this._generation;

        const call = new Promise<void>((resolve, reject) => {
            this._logger.debug("Connecting all pools");
            // settles this call with the connect of the cluster that another call started
            const withCluster = (connect: Promise<void>) => connect.then(
                () => resolve(), err => reject(GaleraCluster._reasonText(err))
            );
            // A later call keeps its own promise and settles with the cluster (#61): at once
            // when it is connected, when the connect of the cluster is done while that runs,
            // and when the call that still runs resolves. A rejection of that call leaves this
            // one to its own pools, as before
            if (clusterConnect) withCluster(clusterConnect);
            else earlier?.then(() => resolve(), () => undefined);
            // no node to wait for: a query then fails with MDC_NO_NODE_AVAILABLE, as with no
            // valid node
            if (!this._pools.length) resolve();
            // the results that are in, each at the place of its node
            const settled: INodeReadyResult[] = [];
            const results = this._pools.map((pool, index) => {
                // the pool fills it: how the health check of this connect ended
                const outcome: CheckOutcome = {};
                const connecting = pool.connect(outcome);
                connecting.then(async () => {
                    // disconnect() came after this call: its pass resolves it and leaves the
                    // cluster as disconnect() left it, with no hashing and no event
                    if (generation !== this._generation) return resolve();
                    // another call connected the cluster: this one settles with that connect
                    if (this.connected) {
                        return withCluster(this._clusterConnect ?? Promise.resolve());
                    }

                    this.connected = true;
                    this._clusterConnect = (async () => {
                        if (this._useClusterHashing) await this._enableHashing(generation, pool);
                        // disconnect() came while the hashing ran: no event after its own
                        if (generation !== this._generation) return;

                        Events.emit('connected');
                        this._logger.info('Cluster connected');
                    })();
                    await this._clusterConnect;

                    resolve();
                }).catch(err => {
                    const reason = GaleraCluster._reasonText(err);
                    this._logger.error(reason);
                    reject(reason);
                });
                const result = GaleraCluster._readyResult(pool, connecting, outcome, this._logger);
                result.then(ended => {
                    settled[index] = ended;
                    // only the first pass resolves it. filter leaves out the nodes not in yet
                    const inByNow = () => GaleraCluster._ownResults(settled.filter(() => true));
                    if (ended.ok) resolveFirstReady(inByNow());
                });
                return result;
            })
            const all = Promise.all(results);
            all.then(resolveReady);
            // no pool passed: every result, at the moment of `ready`. After a pass it does nothing
            all.then(everyResult => resolveFirstReady(GaleraCluster._ownResults(everyResult)));
        });
        this._connecting = call;
        const ended = () => {
            if (this._connecting === call) this._connecting = undefined;
        };
        call.then(ended, ended);
        return call;
    }

    /**
     * Make the promise behind `ready` and keep its resolver for the connect() call that takes it
     * @private
     */
    private _newReady(): void {
        this._ready = new Promise(resolve => {
            this._resolveReady = resolve;
        });
    }

    /**
     * Make the promise behind `firstReady` and keep its resolver for the connect() call that
     * takes it
     * @private
     */
    private _newFirstReady(): void {
        this._firstReady = new Promise(resolve => {
            this._resolveFirstReady = resolve;
        });
    }

    /**
     * How the connect of one pool ended. The promise it returns never rejects
     * @param pool the pool
     * @param connecting the connect() of the pool
     * @param outcome the object that connect() fills with how its own health check ended
     * @param logger the logger of the cluster
     * @private
     */
    private static _readyResult(
        pool: Pool, connecting: Promise<void>, outcome: CheckOutcome, logger: ILogger
    ): Promise<INodeReadyResult> {
        const nodeId = pool.id;
        // The outcome is read when the connect settled. A result carries the error of the check
        // of its own connect only, never what the pool holds from another check
        return connecting.then(
            // a pool that passed has one only when its check failed and it was still valid
            () => ({
                nodeId,
                ok: true,
                ...GaleraCluster._withCheckError(outcome.recorded ? outcome.checkError : undefined)
            }),
            reason => ({
                nodeId,
                ok: false,
                error: GaleraCluster._isError(reason)
                    ? reason : new Error(GaleraCluster._reasonText(reason)),
                ...GaleraCluster._failedCheckError(pool, outcome, logger)
            })
        );
    }

    /**
     * The checkError field of the result of a connect that failed.
     * A check that was recorded gives its own error, or nothing when it got its answer and a
     * validator said no. A check that was dropped, or that never ran, gives an empty object:
     * the pool was closed or the connect was given up, so there is nothing of mysql2, the
     * socket or the server to report. That case is logged, since the empty object alone does
     * not tell it from a check that ran into its own timeout
     * @param pool the pool
     * @param outcome what connect() filled in
     * @param logger the logger of the cluster
     * @private
     */
    private static _failedCheckError(
        pool: Pool, outcome: CheckOutcome, logger: ILogger
    ): Pick<INodeInfo, 'checkError'> {
        if (outcome.recorded) return GaleraCluster._withCheckError(outcome.checkError);
        // a pool that tells nothing about its check has nothing to report here
        if (outcome.recorded === undefined) return {};
        logger.debug("The connect of a node ended without a recorded health check, " +
            "its result gets an empty checkError", { nodeId: pool.id, pool: pool.name });
        return { checkError: {} };
    }

    /**
     * The results for `firstReady`: a new array of new objects, each with a checkError object
     * of its own, so a write through a result of `firstReady` does not show in `ready`.
     * The Error of a failed node is the same object in both
     * @private
     */
    private static _ownResults(results: INodeReadyResult[]): INodeReadyResult[] {
        return results.map(result => ({
            ...result,
            ...GaleraCluster._withCheckError(result.checkError && { ...result.checkError })
        }));
    }

    /**
     * The checkError field of a result or of a node. Left out when there is no check error
     * @private
     */
    private static _withCheckError(
        checkError: INodeInfo['checkError']
    ): Pick<INodeInfo, 'checkError'> {
        return checkError ? { checkError } : {};
    }

    /**
     * The text of what a pool connect rejected with: the message when there is one, else the
     * value as text. Nothing here may throw: a pool may reject with undefined, null, an object
     * without a prototype or one whose message cannot be read
     * @private
     */
    private static _reasonText(err: any): string {
        try {
            return err?.message ? String(err.message) : String(err);
        } catch {
            return 'unreadable error';
        }
    }

    /**
     * An Error, also one that was made in another realm such as a vm context. Never throws: a
     * revoked Proxy, or one whose getPrototypeOf trap throws, is no Error
     * @private
     */
    private static _isError(value: unknown): value is Error {
        try {
            return value instanceof Error || types.isNativeError(value);
        } catch {
            return false;
        }
    }

    /**
     * Enable hashing for cluster
     * @param generation the _generation of the connect() call: after a disconnect() no event
     * @param passed the pool whose connect passed, on which the hashing is set up
     */
    private async _enableHashing(generation: object | undefined, passed: Pool) {
        try {
            await this._clusterHashing.connect(passed);
            // disconnect() came meanwhile: no event after its own
            if (generation !== this._generation) return;
            Events.emit('hashing_created');
            this._logger.info("Cluster hashing enabled");
        } catch (e) {
            this._logger.error(e.message);
        }
    }

    /**
     * Disconnect all cluster pools. Resolves once each pool ended its mysql2 pool: a pool with
     * a reset out waits for it, within resetTimeout, see Pool.disconnect() (#193). A second call
     * with no connect() in between only waits for the same pools: no pool is disconnected
     * again, no Redis.disconnect() and no disconnected event, also for a listener that calls
     * it (#180). After a call that a step failed before every pool was told, the next one runs
     * the steps again
     */
    public async disconnect() {
        if (this._disconnected) return this._closed;
        this._disconnected = true;
        // What each pool returns. Read only after the steps below ran, so a call that a
        // listener of pool_disconnected makes in between waits for every pool too
        const closed: Promise<void>[] = [];
        this._closed = Promise.resolve().then(() => Promise.all(closed)).then(() => undefined);
        try {
            this._logger.debug("disconnecting all pools");
            this.connected = false;
            this._generation = {};
            this._clusterConnect = undefined;
            this._connecting = undefined;
            Metrics.unregisterPools(this._pools);
            this._clusterHashing?.stop();
            // the client is one per process: only a cluster that enabled redis closes it
            if (this._useRedis) Redis.disconnect();
            this._pools.forEach((pool) => closed.push(pool.disconnect()));
        } catch (error) {
            // such as disconnect() of a Redis client of the app: a pool may still be open
            this._disconnected = false;
            throw error;
        }
        Events.emit('disconnected');
        await this._closed;
    }

    /**
     * Connect to the event
     * @param event event name
     * @param callback function what will be called after emit
     */
    public on(event: ClusterEvent, callback: (...args: any[]) => void) {
        Events.on(event, callback);
    }

    /**
     * Run one statement with its values bound by the server: query() with the option
     * `execute`. mysql2 prepares the statement once per connection and keeps it, and the values
     * never become part of the text. The same choice of node, retry rule, error, signal,
     * metrics and passive health as query(). No Redis
     * @param sql MySQL query, with a ? for each value
     * @param values the values, as an array
     * @param queryOptions params for configure query
     */
    public async execute<T extends QueryResult>(
        sql: string, values?: unknown[], queryOptions?: IQueryOptions
    ): Promise<T> {
        return this.query<T>(sql, values, { ...queryOptions, execute: true });
    }

    /**
     * Cluster mysql query
     * @param sql MySQL query
     * @param values values what passed in sql string. Written into the text and escaped, unless
     * the option `execute` asks the server to bind them
     * @param queryOptions params for configure query
     */
    public async query<T extends QueryResult>(sql: string, values?: QueryValues, queryOptions?: IQueryOptions): Promise<T> {
        queryOptions = {
            redis: this._useRedis,
            maxRetry: this._errorRetryCount,
            redisRefreshCache: false,
            ...queryOptions
        }
        // a bound statement is neither read from Redis nor written to it, in this version
        if (queryOptions.execute) queryOptions.redis = false;

        let activePools: Pool[]; // available pools for query what passed the validator
        let retryCount; // max retry query count after error
        let serviceId = queryOptions?.serviceId;

        const queryTimer = new QueryTimer();
        queryTimer.start();
        const originalSql = sql;
        // each attempt of the node loop, as its pool filled it. Empty for a call that asked
        // no node
        const attempts: Attempts = [];
        // one metric record per cluster query, whatever way it ends. So onTiming is called
        // here too: once, before the call settles
        const record = (source?: QueryResultSource, error?: any) => {
            queryTimer.end();
            Metrics.recordQuery(queryTimer.get(), {
                source,
                error,
                sql: originalSql,
                database: queryOptions.database,
                serviceName: queryOptions.serviceId
                    ? queryOptions.serviceName ?? String(queryOptions.serviceId)
                    : undefined,
                clusterName: this._context?.clusterName,
                serverAttributes: this._context?.serverAttributes
            });
            if (attempts.length) {
                GaleraCluster._tellTiming(queryOptions.onTiming, attempts, this._logger);
            }
        }
        // What _formatSQL throws, such as the error of a toSqlString() of a value, is a failed
        // query too. A falsy one as well. sql-escaper's refusal of the values for a comment a
        // server can skip is the refusal of #134
        const formatSQL = (): string => {
            try {
                return this._formatSQL(sql, values);
            } catch (formatError) {
                const unsafeComment = GaleraCluster._escaperRefusal(sql, formatError);
                const error = unsafeComment === undefined ? formatError
                    : Object.assign(new Error(unsafeComment),
                        { code: 'MDC_UNSAFE_COMMENT_VALUE', sent: false, cause: formatError });
                record(undefined, error || {});
                throw error;
            }
        };

        // null stands for no signal, as undefined does
        const signal = queryOptions.signal ?? undefined;
        if (signal !== undefined && !GaleraCluster._isAbortSignal(signal)) {
            const error = new TypeError("query: options.signal must be an AbortSignal");
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // as queryTimeout in the settings: a negative one fired at once. 0 means none
        if (queryOptions.timeout < 0) {
            const error = new TypeError("query: options.timeout must not be negative");
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // null stands for no onTiming, as undefined does
        const onTiming = queryOptions.onTiming ?? undefined;
        if (onTiming !== undefined && typeof onTiming !== 'function') {
            const error = new TypeError("query: options.onTiming must be a function");
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // null stands for no onStep too
        const onStep = queryOptions.onStep ?? undefined;
        if (onStep !== undefined && typeof onStep !== 'function') {
            const error = new TypeError("query: options.onStep must be a function");
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // null stands for false, as undefined does (#219)
        const killOnAbort = queryOptions.killOnAbort ?? undefined;
        if (killOnAbort !== undefined && typeof killOnAbort !== 'boolean') {
            const error = new TypeError("query: options.killOnAbort must be a boolean");
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // null stands for none, as undefined does. Checked without killOnAbort too. A function
        // is called by the pool, only when a kill is sent
        const killTimeout = queryOptions.killTimeout ?? undefined;
        if (killTimeout !== undefined && typeof killTimeout !== 'function'
            && !(Number.isInteger(killTimeout) && killTimeout >= 1 && killTimeout <= KILL_BOUND)) {
            const error = new TypeError(`query: options.killTimeout must be an integer from 1 ` +
                `to ${KILL_BOUND} or a function`);
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // mysql2 throws for other values, or fails after the prepare. Before any node.
        // includes() counts the holes of a sparse array as undefined
        const unbindable = queryOptions.execute && values !== undefined && values !== null
            && (!Array.isArray(values) || values.includes(undefined)
                || values.some(value => typeof value === 'function'));
        if (unbindable) {
            const error = new TypeError("execute: values must be an array, with no undefined " +
                "and no function in it");
            Object.assign(error, { sent: false });
            record(undefined, error);
            throw error;
        }
        // The values of an object take the named pass of _formatSQL. A :name of the object
        // inside quotes or backticks would get a quoted value, whose quotes close the literal
        // (#131). Before any node. What the check throws, such as a Proxy of values whose trap
        // throws, is a failed query too, as for formatSQL
        let quoted: { key: string } | undefined;
        try {
            if (!queryOptions.execute && values && typeof values !== 'string'
                && !Array.isArray(values)) {
                quoted = GaleraCluster._namedPlaceholders(sql, values).find(found => found.quoted);
            }
        } catch (checkError) {
            record(undefined, checkError || {});
            throw checkError;
        }
        if (quoted) {
            const error = Object.assign(new Error(`query: the placeholder :${quoted.key} is ` +
                `inside quotes or backticks. Write it bare, as = :${quoted.key}`),
                { code: 'MDC_QUOTED_PLACEHOLDER', sent: false });
            record(undefined, error);
            throw error;
        }
        // The caller gave up: the call rejects with the reason of the signal as it is, never
        // with stale data of Redis. A falsy reason is a failed query to the metric too
        const stopIfAborted = () => {
            if (!signal?.aborted) return;
            const reason = abortReason(signal);
            record(undefined, reason || {});
            throw reason;
        };
        // before the service name, Redis and the nodes: an aborted call asks none of them
        stopIfAborted();

        // The values go into the text once, before the first await: the text checked below,
        // the key of stale data in Redis and the text the node gets are the same, whatever a
        // toSqlString() returns next time or the caller changes in the values meanwhile.
        // Bound values stay apart from the text
        const formatted = queryOptions.execute ? sql : formatSQL();
        // A comment a server can skip, such as /*+ */ or /*!NNNNN */, and values in the text
        // that can end it, open one in it, or stand where sql-escaper and the server read the
        // text differently, see _unsafeComment() (#134)
        const unsafeComment = queryOptions.execute
            ? undefined : GaleraCluster._unsafeComment(sql, formatted);
        if (unsafeComment) {
            const error = Object.assign(new Error(unsafeComment),
                { code: 'MDC_UNSAFE_COMMENT_VALUE', sent: false });
            record(undefined, error);
            throw error;
        }

        try {
            if (!serviceId && queryOptions?.serviceName) {
                serviceId = await this._serviceNames.getID(queryOptions.serviceName);
                queryOptions.serviceId = serviceId;
            }
            if (!serviceId) {
                queryOptions.serviceId = 0;
                queryOptions.serviceName = `${this._clusterName}_${this._nullServiceName}`;
            }

            activePools = await this._getActivePools(serviceId);
            retryCount = this._maxRetryCount(queryOptions.maxRetry, activePools.length);
        } catch (e) {
            // the signal aborted while the nodes were looked for
            stopIfAborted();
            // no pool passed the validator: serve cached data, even expired, as when every pool fails
            if (queryOptions.redis && !queryOptions.redisRefreshCache) {
                const redisResult = await Redis.get(
                    this._cacheKey(formatted, queryOptions, this._database));
                // or while Redis was read
                stopIfAborted();
                if (redisResult) {
                    this._logger.warn("No valid pool. Use old data from Redis");
                    // parsed before the record: a cached value that doesn't parse is a failed query
                    let cached: IRedisData;
                    try {
                        cached = JSON.parse(redisResult);
                    } catch (parseError) {
                        record(undefined, parseError);
                        throw parseError;
                    }
                    record('stale_cache');
                    return cached.data;
                }
            }
            // MDC_NO_NODE_AVAILABLE of _getActivePools(): no node was asked. The lookup of a
            // service name catches its own errors. getConnection() leaves sent off its own
            if (e?.code === 'MDC_NO_NODE_AVAILABLE') Object.assign(e, { sent: false });
            record(undefined, e);
            throw e;
        }
        // the signal aborted during the lookup of the service name or of the nodes: no Redis,
        // no node
        stopIfAborted();

        // bound values stay apart from the text
        if (!queryOptions.execute) {
            sql = formatted;
            this._logger.debug("formatSQL", {sql, values})
        }
        // The one rule for values in the text: the formatting changed it. The pool refuses
        // such a statement under NO_BACKSLASH_ESCAPES. [] and {}, or a :name the object does
        // not have, write nothing
        const valuesInText = sql !== originalSql;
        let redisData: IRedisData = null;
        if (queryOptions.redis && !queryOptions.redisRefreshCache) {
            const redisLatency = new QueryTimer();
            // the name of this cluster on the lookup metric (#86)
            const clusterName = this._context?.clusterName;
            redisLatency.start();

            // of the node that is asked first when Redis has nothing
            const { database } = activePools[0];
            const redisResult = await Redis.get(this._cacheKey(sql, queryOptions, database));

            redisLatency.end();

            if (redisResult) {
                this._logger.debug("Get result of query from redis");
                try {
                    redisData = JSON.parse(redisResult);
                } catch (parseError) {
                    Metrics.recordCacheLookup(redisLatency.get(), 'miss', clusterName);
                    record(undefined, parseError);
                    throw parseError;
                }
                if (redisData.expired > Date.now()) {
                    Metrics.recordCacheLookup(redisLatency.get(), 'hit', clusterName);
                    record('cache');
                    return redisData.data;
                }

                Metrics.recordCacheLookup(redisLatency.get(), 'expired', clusterName);
            } else {
                Metrics.recordCacheLookup(redisLatency.get(), 'miss', clusterName);
            }
        }

        // the error of each node tried, in the order they were tried
        const errors: INodeError[] = [];
        // what a pool rejected with when the signal aborted in its call
        let aborted: { reason: unknown } | undefined;
        // made only for a call with onStep
        const tellStep = onStep && GaleraCluster._stepTeller(onStep, this._logger);

        // the nodes asked: a node left out because it is no longer valid is not a try
        let tried = 0;
        for (let i = 0; i < activePools.length && tried < retryCount; i++) {
            const pool = activePools[i];
            // the list was taken when the call started: a retry asks only a node that is
            // still valid when its turn comes (#151)
            if (tried > 0 && !pool.status.isValid) {
                this._logger.debug(`Query skips pool ${pool.name}: it is no longer valid`);
                continue;
            }
            if (tried > 0) this._logger.debug("Retrying query...");
            tried++;
            // the pool says in it whether the statement went to the node
            const outcome: IQueryOutcome = {};
            // and in this one where the attempt ended and how long it waited for a connection
            const timing: IAttemptTiming = {};
            if (tellStep) timing.enter = step => tellStep(step, pool.id);
            attempts.push({ nodeId: pool.id, timing });
            let res: T;
            try {
                this._logger.debug("Query use host: " + pool.host);
                res = await this._queryRequest(
                    sql, pool, queryOptions, outcome, { values, valuesInText, timing }
                ) as T;
            } catch (e) {
                if (outcome.aborted) {
                    // the reason of the signal is the app's: no node id goes on it
                    aborted = { reason: e };
                    this._logger.debug(`Query in pool ${pool.name} was aborted`);
                } else {
                    errors.push({ nodeId: pool.id, error: GaleraCluster._fromNode(e, pool.id) });
                    this._logger.error(`Query failed in pool ${pool.name}: ` +
                        GaleraCluster._failureText(e));
                }
                // a statement that may have run on this node must not run on another one, and
                // no node gets it once the signal aborted
                if (!mayTryNextNode(e, outcome, queryOptions)) break;
                continue;
            }
            // outside the try: what the bookkeeping throws is no failure of the node
            record('pool');
            return res;
        }

        // the signal aborted in a node, or before the next one was asked: no stale data
        if (aborted) {
            record(undefined, aborted.reason || {});
            throw aborted.reason;
        }
        stopIfAborted();

        if (redisData) {
            this._logger.warn("The query failed. Use old data from Redis");
            record('stale_cache');
            return redisData.data;
        }

        // The error of the node tried last, as mysql2 made it. The nodes tried before it are
        // listed on it, so a caller can see every error without a second error type
        const { error } = errors.pop();
        GaleraCluster._listEarlier(error, errors);
        // a rejection without a value, or with a falsy one, is still a failed query to the metric
        record(undefined, error || {});
        throw error;
    }

    /**
     * Query request to pool
     * @param sql MySQL query string
     * @param pool active pool
     * @param queryOptions options to configure query
     * @param outcome handed to the pool, which says in it whether the statement was sent
     * @param call the values, valuesInText and the timing the pool fills, see Pool.query()
     * @private
     */
    private async _queryRequest<T extends QueryResult>(
        sql: string, pool: Pool, queryOptions: IQueryOptions, outcome: IQueryOutcome,
        call: IPoolCall
    ): Promise<T> {
        const result = await pool.query(sql, queryOptions, outcome, call) as T;

        if (queryOptions?.serviceId && this._clusterHashing.connected) {
            // the statement ran: a failure from here on must not send it to another node
            try {
                await this._clusterHashing?.updateNodeForService(queryOptions?.serviceId, pool.id);
            } catch (error) {
                this._logger.warn("Query passed in pool " + pool.name + ", but the hashing table " +
                    "was not updated: " + (error?.message || error),
                    { nodeId: pool.id, serviceId: queryOptions.serviceId });
            }
        }
        return result;
    }

    /**
     * Call the onTiming of a query that asked a node: the step of the last attempt, its node,
     * and the time every attempt waited for a connection. It never throws: what onTiming
     * throws, and the rejection of a promise it returns, is logged once and changes nothing
     * of the call
     * @param onTiming the option of the query, or nothing
     * @param attempts the attempts of the node loop, in the order they were made
     * @param logger the logger of the cluster
     * @private
     */
    private static _tellTiming(
        onTiming: IQueryOptions['onTiming'], attempts: Attempts, logger: ILogger
    ): void {
        if (!onTiming) return;
        const last = attempts[attempts.length - 1];
        let warned = false;
        const failed = (thrown: unknown) => {
            if (warned) return;
            warned = true;
            GaleraCluster._optionFailed(thrown, last.nodeId, 'onTiming', logger);
        };
        try {
            const queuedMs = attempts.reduce(
                (sum, attempt) => sum + (attempt.timing.queuedMs ?? 0), 0
            );
            const step = last.timing.step ?? 'queue';
            const timing: IQueryTiming = { step, queuedMs, nodeId: last.nodeId };
            if (last.timing.kill !== undefined) timing.kill = last.timing.kill;
            const returned: any = onTiming(timing);
            // an async onTiming: its rejection is logged, never left unhandled
            if (typeof returned?.then === 'function') returned.then(undefined, failed);
        } catch (thrown) {
            failed(thrown);
        }
    }

    /**
     * What the attempts of a query call as they set the step onTiming reports, for its onStep
     * option: onStep is called when the step or the node differs from what it was told last,
     * so its last call gives the step and the node onTiming reports. It never throws: what
     * onStep throws, and the rejection of a promise it returns, is logged once per call and
     * changes nothing of the call
     * @param onStep the option of the query
     * @param logger the logger of the cluster
     * @private
     */
    private static _stepTeller(
        onStep: IQueryOptions['onStep'], logger: ILogger
    ): (step: QueryStep, nodeId: number) => void {
        let toldStep: QueryStep | undefined;
        let toldNode: number | undefined;
        let warned = false;
        const failed = (thrown: unknown, nodeId: number) => {
            if (warned) return;
            warned = true;
            GaleraCluster._optionFailed(thrown, nodeId, 'onStep', logger);
        };
        return (step, nodeId) => {
            if (step === toldStep && nodeId === toldNode) return;
            toldStep = step;
            toldNode = nodeId;
            try {
                const returned: any = onStep(step, nodeId);
                // an async onStep: its rejection is logged, never left unhandled
                if (typeof returned?.then === 'function') {
                    returned.then(undefined, (thrown: unknown) => failed(thrown, nodeId));
                }
            } catch (thrown) {
                failed(thrown, nodeId);
            }
        };
    }

    /**
     * Call the onKill of a withConnection() call whose abort sent a KILL QUERY, once that kill
     * ended. It never throws: what onKill throws, and the rejection of a promise it returns,
     * is logged once and changes nothing of the call
     * @param onKill the option of the call, or nothing
     * @param result how the kill ended
     * @param nodeId the node of the kill
     * @param logger the logger of the cluster
     * @private
     */
    private static _tellKill(
        onKill: IWithConnectionOptions['onKill'], result: KillResult, nodeId: number,
        logger: ILogger
    ): void {
        if (!onKill) return;
        let warned = false;
        const failed = (thrown: unknown) => {
            if (warned) return;
            warned = true;
            GaleraCluster._optionFailed(thrown, nodeId, 'onKill', logger);
        };
        try {
            const returned: any = onKill(result, nodeId);
            // an async onKill: its rejection is logged, never left unhandled
            if (typeof returned?.then === 'function') returned.then(undefined, failed);
        } catch (thrown) {
            failed(thrown);
        }
    }

    /**
     * Call the onMove of a withConnection() call that moves to another node, right before
     * that node is asked. It never throws: what onMove throws, and the rejection of a promise
     * it returns, is logged once and the move goes on
     * @param onMove the option of the call, or nothing
     * @param left the node the attempt failed on, what it failed with, and whether fn ran
     * @param to the node the call moves to
     * @param attempt the number of the attempt about to start on that node
     * @param logger the logger of the cluster
     * @private
     */
    private static _tellMove(
        onMove: IWithConnectionOptions['onMove'],
        left: { nodeId: number, error: unknown, fnRan: boolean }, to: number, attempt: number,
        logger: ILogger
    ): void {
        if (!onMove) return;
        let warned = false;
        const failed = (thrown: unknown) => {
            if (warned) return;
            warned = true;
            GaleraCluster._optionFailed(thrown, to, 'onMove', logger);
        };
        try {
            const returned: any = onMove(left.nodeId, left.error, to,
                { attempt, fnRan: left.fnRan });
            // an async onMove: its rejection is logged, never left unhandled
            if (typeof returned?.then === 'function') returned.then(undefined, failed);
        } catch (thrown) {
            failed(thrown);
        }
    }

    /**
     * Log what onTiming, onStep, onKill or onMove threw, as text. A value that cannot be made
     * text, such as a Symbol or an object without a prototype, is named so: nothing here may
     * throw
     * @param thrown what the option threw, or what the promise it returned rejected with
     * @param nodeId the node of the last attempt, of the step onStep was told, of the kill, or
     * the node onMove was told the call moves to
     * @param option the name of the option
     * @param logger the logger of the cluster
     * @private
     */
    private static _optionFailed(
        thrown: unknown, nodeId: number, option: 'onTiming' | 'onStep' | 'onKill' | 'onMove',
        logger: ILogger
    ): void {
        let text: string;
        try {
            text = String((thrown as any)?.message || thrown);
        } catch {
            text = 'a value that is not text';
        }
        const lent = option === 'onKill' || option === 'onMove';
        const call = lent ? 'withConnection' : 'a query';
        const keeps = option === 'onKill' ? 'the call still rejects with the reason of the signal'
            : option === 'onMove' ? 'the call moves on' : 'the call keeps its result';
        // the logger catches what the logger of the app throws
        logger.warn(option + " of " + call + " threw or rejected, " + keeps + ": " + text,
            { nodeId });
    }

    /**
     * Count max retry after error
     * @param maxRetry max retry count after error
     * @param activePoolsLength length active pools what passed the validator
     * @private
     */
    private _maxRetryCount(maxRetry: number, activePoolsLength: number): number {
        let retryCount = maxRetry && maxRetry > 0 ? maxRetry : this._errorRetryCount;
        if (retryCount > activePoolsLength) {
            this._logger.warn("Active pools less than error retry count");
        }
        // one node at least: a query that tries none has no error of a node to reject with
        retryCount = Math.max(1, Math.min(retryCount, activePoolsLength));
        return retryCount;
    }

    /**
     * The key of the result of a query() in Redis: the one Pool.query() writes it under
     * @param text the text of the query, its values written in
     * @param queryOptions the options of the query, for its database
     * @param database the one to take when it names none
     * @private
     */
    private _cacheKey(text: string, queryOptions: IQueryOptions, database: string): string {
        return cacheKey(text, this._timezone, queryOptions.database || database);
    }

    /**
     * Mix together values and sql string. Every value is escaped, those of an object too.
     * sql-escaper's format() and escape() with the arguments of mysql2's, see the import, and
     * the timezone of the connections, as mysql2 passes its own
     * @param sql MySQL query
     * @param values values to mix with sql
     * @private
     */
    private _formatSQL(sql: string, values: QueryValues): string {
        if (values) {
            if (Array.isArray(values)) {
                return formatValues(sql, values, false, this._timezone);
            } else if (typeof values === 'string') {
                return formatValues(sql, values, false, this._timezone);
            } else {
                // one pass over the sql: a value that holds :name itself is not replaced again.
                // A :name in quotes or backticks stays as it is: query() refused it before
                let text = '';
                let last = 0;
                for (const found of GaleraCluster._namedPlaceholders(sql, values)) {
                    if (found.quoted) continue;
                    // true: a plain object becomes a quoted string, not `key` = value pairs
                    text += sql.slice(last, found.start) +
                        escapeValue(values[found.key], true, this._timezone);
                    last = found.end;
                }
                return text + sql.slice(last);
            }
        }

        return sql;
    }

    /**
     * Each :name of the text whose key the object has as its own, in order. The text is read as
     * sql-escaper 1.10 reads it for a ?, see _contextEnd(): a :name inside a comment is text and
     * is left out, one inside /*! *\/ or /*+ *\/ is code, as sql-escaper treats a ? there, and
     * one inside quotes or backticks comes with quoted: true
     * @param sql MySQL query
     * @param values the named values
     * @private
     */
    private static _namedPlaceholders(sql: string, values: object) {
        const found: { key: string, start: number, end: number, quoted: boolean }[] = [];
        // the placeholders of own keys from start up to end
        const collect = (start: number, end: number, quoted: boolean) => {
            const placeholder = /:(\w+)/g;
            const part = sql.slice(start, end);
            let match: RegExpExecArray;
            while ((match = placeholder.exec(part))) {
                if (!Object.prototype.hasOwnProperty.call(values, match[1])) continue;
                const at = start + match.index;
                found.push({ key: match[1], start: at, end: at + match[0].length, quoted });
            }
        };
        // where the code not looked at yet starts
        let code = 0;
        for (let position = 0; position < sql.length; position++) {
            const end = GaleraCluster._contextEnd(sql, position);
            if (end === -1) continue;
            collect(code, position, false);
            // a comment is text
            if ("'\"`".includes(sql[position])) collect(position, end, true);
            code = end;
            position = end - 1;
        }
        collect(code, sql.length, false);
        return found;
    }

    /**
     * The end of the string, identifier or comment that opens at position, or -1 for code. A
     * port of skipSqlContext of sql-escaper 1.10, without ANSI_QUOTES. Unterminated, a context
     * runs to the end of the text
     * @param sql MySQL query
     * @param position where a context may open
     * @private
     */
    private static _contextEnd(sql: string, position: number): number {
        const length = sql.length;
        // a comment up to and including the line break
        const lineEnd = (start: number) => {
            const lineBreak = sql.indexOf('\n', start);
            return lineBreak === -1 ? length : lineBreak + 1;
        };
        const char = sql[position];
        if (char === "'" || char === '"') {
            // a string, until the same quote. A backslash skips the next character
            for (let cursor = position + 1; cursor < length; cursor++) {
                if (sql[cursor] === '\\') cursor++;
                else if (sql[cursor] === char) return cursor + 1;
            }
            return length;
        }
        if (char === '`') {
            // an identifier, until a backtick that is not doubled
            for (let cursor = position + 1; cursor < length; cursor++) {
                if (sql[cursor] !== '`') continue;
                if (sql[cursor + 1] === '`') {
                    cursor++;
                    continue;
                }
                return cursor + 1;
            }
            return length;
        }
        if (char === '#') return lineEnd(position + 1);
        const next = sql[position + 1];
        if (char === '-' && next === '-') {
            // -- with a space, a control character or the end of the text after it
            const afterDash = sql.charCodeAt(position + 2);
            return Number.isNaN(afterDash) || afterDash <= 32 ? lineEnd(position + 2) : -1;
        }
        if (char === '/' && next === '*') {
            // /*! and /*+ are code, as for a ? in sql-escaper. So is MariaDB's /*M!, mostly
            const marker = sql[position + 2];
            if (marker === '!' || marker === '+') return -1;
            if (marker === 'M' && sql[position + 3] === '!') {
                return GaleraCluster._mariaDbCommentEnd(sql, position);
            }
            const commentEnd = sql.indexOf('*/', position + 2);
            return commentEnd === -1 ? length : commentEnd + 2;
        }
        return -1;
    }

    /**
     * The end of the MariaDB comment /*M! at opener where sql-escaper 1.10 reads it as a plain
     * comment, or -1 where it reads it as code, as MariaDB runs it. A port of its
     * plainMariaDbCommentEnd without the SQL modes: a plain comment only when its first *\/
     * is followed by a *, and no string, identifier or line comment in it holds a *\/, or a /*
     * when the comment has a version of five digits or more
     * @param sql MySQL query
     * @param opener where the /*M! starts
     * @private
     */
    private static _mariaDbCommentEnd(sql: string, opener: number): number {
        let versionStart = opener + 4;
        if (sql[versionStart] === '!') versionStart++;
        let digitsEnd = versionStart;
        while (/\d/.test(sql.charAt(digitsEnd))) digitsEnd++;
        const versioned = digitsEnd - versionStart >= 5;
        for (let position = versionStart; position < sql.length; position++) {
            const pair = sql.slice(position, position + 2);
            if (pair === '*/') return sql[position + 2] === '*' ? position + 2 : -1;
            if (pair === '/*') return -1;
            const contextEnd = GaleraCluster._contextEnd(sql, position);
            if (contextEnd === -1) continue;
            const inside = sql.slice(position + 1, contextEnd);
            if (inside.includes('*/') || (versioned && inside.includes('/*'))) return -1;
            position = contextEnd - 1;
        }
        return -1;
    }

    // Where a comment a server can skip starts (#134): /*+, MariaDB's /*M!, and /*! followed
    // by a version, or by a placeholder that can write one
    private static readonly _skippedComment = /^\/\*(\+|M!|!(\d|\?|:))/;

    // how many times mark stands in text
    private static _marks(text: string, mark: string): number {
        return text.split(mark).length - 1;
    }

    /**
     * Why the values written into the text can change how a server reads a comment it can
     * skip (#134), as the message of the error, or undefined. Such a comment is /*+ *\/,
     * MariaDB's /*M! *\/, also a bare one, which MariaDB runs as code and MySQL skips, or /*!
     * with a version, or with a placeholder that can write one. The text of
     * the app is searched as it is, also inside strings and other comments. The server ends
     * such a comment at the first *\/ after it, or the end of the text, unless a /* stands
     * before that *\/: a skipped comment takes it as a nested one, and ends at a later *\/.
     * - A /* in it, or a string, identifier or comment that sql-escaper reads as opening inside
     *   it, the opener being code, and that ends after the first *\/ or never ends:
     *   sql-escaper and the server read the rest of the text differently, so no value can be
     *   written
     * - A value that adds a /* or a *\/: it can end such a comment, or open one nested in it
     * @param sql MySQL query
     * @param formatted the text with the values written into it. undefined: sql-escaper
     * refused to write them for a comment a server can skip, see _escaperRefusal()
     * @private
     */
    private static _unsafeComment(sql: string, formatted?: string): string | undefined {
        if (formatted === sql) return undefined;
        // a context that never ends runs past the end of sql
        const text = sql + ' ';
        let skipped = false;
        for (let at = sql.indexOf('/*'); at !== -1; at = sql.indexOf('/*', at + 1)) {
            if (!GaleraCluster._skippedComment.test(sql.slice(at, at + 5))) continue;
            skipped = true;
            const close = sql.indexOf('*/', at + 2);
            const end = close === -1 ? sql.length : close + 2;
            // a /* in it, also in a string, up to the * of its end for /*/
            let differs = sql.slice(at + 2, (close === -1 ? sql.length : close) + 1)
                .includes('/*');
            for (let position = at + 2; !differs && position < end; position++) {
                const contextEnd = GaleraCluster._contextEnd(text, position);
                if (contextEnd === -1) continue;
                differs = contextEnd > end;
                position = contextEnd - 1;
            }
            if (differs) {
                return "query: the text inside a /*+ */ or /*!NNNNN */ comment reads " +
                    "differently to the server and to the escaper, so values cannot be " +
                    "written into this statement. Use execute()";
            }
        }
        const marks = GaleraCluster._marks;
        if (formatted === undefined || (skipped && (marks(formatted, '/*') > marks(sql, '/*')
            || marks(formatted, '*/') > marks(sql, '*/')))) {
            return "query: a value holds /* or */ in a statement with a /*+ */ or /*!NNNNN */ " +
                "comment, which the server can read as the end of that comment";
        }
        return undefined;
    }

    // The refusals of sql-escaper's format() for a comment a server can skip: a value that
    // forms /* or */ in it, a placeholder in its version, text in it that servers read
    // differently. sql-escaper throws them as a TypeError with no code
    private static readonly _escaperComment =
        /^argument sql has .*(executable comment|optimizer hint|\/\*\/ at position)/;

    /**
     * The message of MDC_UNSAFE_COMMENT_VALUE for an error of sql-escaper's format() that
     * refuses the values for a comment a server can skip (#134), or undefined for any other
     * error, such as one a toSqlString() of a value threw. The message says that the text
     * reads differently, as _unsafeComment() does, or else that a value holds /* or *\/
     * @param sql MySQL query
     * @param error what format() threw
     * @private
     */
    private static _escaperRefusal(sql: string, error: unknown): string | undefined {
        if (!(error instanceof TypeError) || !GaleraCluster._escaperComment.test(error.message)) {
            return undefined;
        }
        return GaleraCluster._unsafeComment(sql);
    }

    /**
     * Get all active pools what passed the validator
     * @param serviceId serviceId of what need to hashing in the cluster
     * @private
     */
    private async _getActivePools(serviceId?: number) : Promise<Pool[]> {
        let activePools: Pool[];
        let poolIdService: number = -1;

        if (serviceId && this._clusterHashing.connected) {
            poolIdService = this._clusterHashing.getNodeByService(serviceId);
        }

        activePools = this._validPools([poolIdService]);

        if (poolIdService >= 0) {
            const servicePool = this._pools.find(pool => pool.id === poolIdService);
            // only a valid pinned pool goes first. An invalid one is left out: it is never the
            // first attempt (#43)
            if (servicePool?.status.isValid) activePools.unshift(servicePool);
        }

        if (activePools.length < 1) {
            throw GaleraCluster._noNode("There is no pool that satisfies the parameters");
        }

        return activePools;
    }

    /**
     * Valid pools that are not in exclude, lowest load score first.
     * query() and getConnection() both choose their pools here
     * @param exclude ids of the pools to leave out
     * @private
     */
    private _validPools(exclude: number[]): Pool[] {
        return this._pools
            .filter(pool => pool.status.isValid && !exclude.includes(pool.id))
            .sort((a, b) => a.status.loadScore - b.status.loadScore);
    }

    /**
     * Take a connection of one node: the valid node with the lowest load score that is not
     * excluded. One node and one request to its pool, with no retry. The pool probes it when
     * it was idle, and its release() resets it before it goes back. The cluster sets no
     * timeout on it, does not change its database and records no metric for it. A query of
     * the cluster that gets it later sends USE first. See docs/node-api.md
     * @param options exclude: ids of the nodes to leave out. signal: ends the wait for the
     * connection when it aborts, the call then rejects with the reason of the signal as it is
     */
    public async getConnection(options?: IGetConnectionOptions): Promise<IClusterConnection> {
        const exclude = options?.exclude;
        const isIds = Array.isArray(exclude) && exclude.every(id => typeof id === 'number');
        if (exclude !== undefined && !isIds) {
            throw new TypeError("getConnection: options.exclude must be an array of numbers");
        }
        // null stands for no signal, as undefined does
        const signal = options?.signal ?? undefined;
        if (signal !== undefined && !GaleraCluster._isAbortSignal(signal)) {
            throw new TypeError("getConnection: options.signal must be an AbortSignal");
        }
        // before a node is looked for: an aborted call asks none, also when none is left
        if (signal?.aborted) throw abortReason(signal);

        const pool = this._validPools(exclude ?? [])[0];
        if (!pool) throw GaleraCluster._noNode("No valid node is left to take a connection from");

        // the pool sets `aborted` on it when the abort ended the call, not an error of the node
        const outcome: AbortOutcome = {};
        let connection: PoolConnection;
        try {
            connection = await pool.getConnection(signal, outcome);
        } catch (error) {
            // the reason of the signal belongs to the app. It goes back as it is
            if (outcome.aborted) throw error;
            throw GaleraCluster._fromNode(error, pool.id);
        }
        return { connection, nodeId: pool.id };
    }

    /**
     * The error query() and getConnection() reject with when no valid node is left
     * @private
     */
    private static _noNode(message: string): Error {
        return Object.assign(new Error(message), { code: 'MDC_NO_NODE_AVAILABLE' });
    }

    /**
     * Sets `nodeErrors` on the error a failed query() rejects with: the nodes tried before the
     * last one, as `{ nodeId, error }`, always that shape. `errors` gets the same list, as
     * before `nodeErrors` existed, unless the error has an `errors` of its own, of any shape,
     * which it keeps: the AggregateError of a host name whose every address refused, or the
     * fields of an app error handed to failWaiting(). An error the app handed failWaiting() is
     * one object that many queries can meet, so an entry that leads back to the error, itself
     * or through the lists of earlier queries, is left out. The errors keep no cycle and can be
     * turned into JSON. A frozen error, one that is no object, or one whose errors cannot be
     * read, gets no list
     * @param error the error of the node tried last
     * @param earlier the error of each node tried before it, in the order they were tried
     */
    private static _listEarlier(error: any, earlier: INodeError[]): void {
        if (!error || typeof error !== 'object') return;
        try {
            // read in the try: a getter or a Proxy that throws here must not reject the call
            const own = error.errors;
            const list = earlier.filter(entry => !GaleraCluster._leadsTo(entry.error, error));
            error.nodeErrors = list;
            GaleraCluster._lists.add(list);
            if (own === undefined || GaleraCluster._lists.has(own)) error.errors = list;
        } catch {
            // a frozen error, or one whose errors cannot be read, goes to the caller without
            // the list
        }
    }

    // the lists _listEarlier() set, told apart from an errors array of the error's own
    private static _lists = new WeakSet<object>();

    // whether `target` is `from` or can be reached from it through the lists _listEarlier() set,
    // under either name
    private static _leadsTo(from: any, target: any, seen = new Set<any>()): boolean {
        if (from === target) return true;
        if (!from || typeof from !== 'object' || seen.has(from)) return false;
        seen.add(from);
        try {
            return [from.nodeErrors, from.errors]
                .filter(list => GaleraCluster._lists.has(list))
                .some(list => list.some(
                    (entry: INodeError) => GaleraCluster._leadsTo(entry.error, target, seen)
                ));
        } catch {
            // errors that cannot be read lead nowhere
            return false;
        }
    }

    // the text of a failed attempt for its log line, see failureText()
    private static readonly _failureText = failureText;

    /**
     * The error of a node as the caller gets it: the error of mysql2 itself, so its code,
     * errno and message stay as mysql2 made them. Only the id of the node is added
     * @param error what the node's call was rejected with
     * @param nodeId id of the node
     * @returns the same error
     * @private
     */
    private static _fromNode<E>(error: E, nodeId: number): E {
        try {
            (error as any).nodeId = nodeId;
        } catch {
            // a frozen error, or one that is no object, goes to the caller without the node
        }
        return error;
    }

    /**
     * An AbortSignal, told by what the package uses of it and not by its class: a signal of a
     * polyfill, or of another realm such as a vm context, is one too
     * @private
     */
    private static _isAbortSignal(value: unknown): value is AbortSignal {
        const signal = value as AbortSignal;
        return typeof signal?.aborted === 'boolean'
            && typeof signal.addEventListener === 'function'
            && typeof signal.removeEventListener === 'function';
    }

    /**
     * Fail every request that waits for a connection of one node, the queued queries of the
     * cluster itself included. Connections in use and logins that still run are left alone
     * @param nodeId id of the node, as nodes() reports it
     * @param error error the waiting requests are failed with
     * @returns how many requests were failed. 0 for an unknown node or a pool not created yet
     */
    public failWaiting(nodeId: number, error: Error): number {
        // without an error a waiting request would read its missing connection as handed out
        if (!GaleraCluster._isError(error)) {
            throw new TypeError("failWaiting: error must be an Error");
        }
        const pool = this._pools.find(candidate => candidate.id === nodeId);
        return pool ? pool.failWaiting(error) : 0;
    }

    /**
     * Connection counts of the pool of every node
     */
    public getPoolStats(): INodePoolStats[] {
        return this._pools.map(pool => ({
            nodeId: pool.id, ...pool.stats(), limit: pool.connectionLimit
        }));
    }

    /**
     * The nodes of the cluster as they are now. New plain objects on every call
     */
    public nodes(): INodeInfo[] {
        return this._pools.map(pool => ({
            id: pool.id,
            name: pool.name,
            host: pool.host,
            port: pool.port,
            isValid: pool.status.isValid,
            loadScore: pool.status.loadScore,
            ...GaleraCluster._withCheckError(pool.checkError)
        }));
    }

    /**
     * Run fn with one connection of one node, and give the connection back once fn settled.
     * The statements fn sends through it run on that one connection, one session, so a
     * procedure's OUT parameter can be read with a SELECT after its CALL. The node is chosen as
     * for query(), and the node loop is its own: a node is left for the next one only when its
     * borrow failed before anything was sent, other than a refused login, or when the first
     * statement of fn got 1047 under retryNotReady, or under retryNotReady was never written
     * as it waited behind a read-back of the charset that failed. fn then runs again from
     * the start. Never after fn sent anything else, threw, or sent a statement mysql2
     * refused. See docs/node-api.md
     * @param fn gets the connection, see ILentConnection. The call settles with what it
     * settles with
     * @param options signal, retryNotReady, maxRetry, timeout per statement, database, the
     * service, killOnAbort, killTimeout, onKill and onMove, see IWithConnectionOptions
     */
    public async withConnection<T>(
        fn: (conn: ILentConnection) => Promise<T>, options?: IWithConnectionOptions
    ): Promise<T> {
        const queryTimer = new QueryTimer();
        queryTimer.start();
        options = { maxRetry: this._errorRetryCount, ...options };
        // One metric record per call, whatever way it ends. No sql: fn sends what it likes.
        // A falsy error is a failure too
        const record = (failed: boolean, error?: unknown) => {
            queryTimer.end();
            Metrics.recordQuery(queryTimer.get(), {
                ...(failed ? { error: error || {} } : { source: 'pool' as const }),
                database: options.database,
                serviceName: options.serviceId
                    ? options.serviceName ?? String(options.serviceId)
                    : undefined,
                clusterName: this._context?.clusterName,
                serverAttributes: this._context?.serverAttributes
            });
        };
        // a call refused before any node: sent false, as for query()
        const refuse = (error: Error): never => {
            Object.assign(error, { sent: false });
            record(true, error);
            throw error;
        };
        if (typeof fn !== 'function') refuse(new TypeError("withConnection: fn must be a function"));
        // null stands for no signal, as undefined does
        const signal = options.signal ?? undefined;
        if (signal !== undefined && !GaleraCluster._isAbortSignal(signal)) {
            refuse(new TypeError("withConnection: options.signal must be an AbortSignal"));
        }
        options.signal = signal;
        if (options.timeout < 0) {
            refuse(new TypeError("withConnection: options.timeout must not be negative"));
        }
        // null stands for false, as undefined does (#219)
        const killOnAbort = options.killOnAbort ?? undefined;
        if (killOnAbort !== undefined && typeof killOnAbort !== 'boolean') {
            refuse(new TypeError("withConnection: options.killOnAbort must be a boolean"));
        }
        // null stands for none, as undefined does. Checked without killOnAbort too. A function
        // is called by the pool, only when a kill is sent
        const killTimeout = options.killTimeout ?? undefined;
        if (killTimeout !== undefined && typeof killTimeout !== 'function'
            && !(Number.isInteger(killTimeout) && killTimeout >= 1 && killTimeout <= KILL_BOUND)) {
            refuse(new TypeError(`withConnection: options.killTimeout must be an integer from 1 ` +
                `to ${KILL_BOUND} or a function`));
        }
        // null stands for no onKill, as undefined does
        const onKill = options.onKill ?? undefined;
        if (onKill !== undefined && typeof onKill !== 'function') {
            refuse(new TypeError("withConnection: options.onKill must be a function"));
        }
        // null stands for no onMove, as undefined does
        const onMove = options.onMove ?? undefined;
        if (onMove !== undefined && typeof onMove !== 'function') {
            refuse(new TypeError("withConnection: options.onMove must be a function"));
        }
        const stopIfAborted = () => {
            if (!signal?.aborted) return;
            const reason = abortReason(signal);
            record(true, reason);
            throw reason;
        };
        stopIfAborted();

        let serviceId = options.serviceId;
        let pools: Pool[];
        let retryCount: number;
        try {
            if (!serviceId && options.serviceName) {
                serviceId = await this._serviceNames.getID(options.serviceName);
                options.serviceId = serviceId;
            }
            if (!serviceId) {
                options.serviceId = 0;
                options.serviceName = `${this._clusterName}_${this._nullServiceName}`;
            }
            pools = await this._getActivePools(serviceId);
            retryCount = this._maxRetryCount(options.maxRetry, pools.length);
        } catch (e) {
            stopIfAborted();
            if (e?.code === 'MDC_NO_NODE_AVAILABLE') Object.assign(e, { sent: false });
            record(true, e);
            throw e;
        }
        stopIfAborted();

        // the values of a query() of fn, written as query() writes them
        const format = (sql: string, values?: QueryValues) => this._lentText(sql, values);
        // the error of each node tried, in the order they were tried
        const errors: INodeError[] = [];
        let aborted: { reason: unknown } | undefined;
        // the call rejects with what fn threw itself: nothing is written on it
        let own = false;
        let tried = 0;
        // the attempt the loop decided to move on from, for onMove
        let left: { nodeId: number, error: unknown, fnRan: boolean } | undefined;
        for (let i = 0; i < pools.length && tried < retryCount; i++) {
            const pool = pools[i];
            // as in query(): a retry asks only a node that is still valid (#151)
            if (tried > 0 && !pool.status.isValid) {
                this._logger.debug(`withConnection skips pool ${pool.name}: it is no longer valid`);
                continue;
            }
            if (tried > 0) this._logger.debug("Retrying withConnection...");
            // in the turn of the decision, right before this node is asked
            if (left) {
                GaleraCluster._tellMove(onMove, left, pool.id, tried + 1, this._logger);
                // onMove aborted the signal: no node is asked after that, as for an abort
                // between two nodes
                if (signal?.aborted) break;
            }
            tried++;
            const outcome: ILentOutcome = {};
            let result: T;
            try {
                result = await pool.withConnection(fn, options, outcome, format);
            } catch (e) {
                if (outcome.aborted) {
                    aborted = { reason: e };
                    this._logger.debug(`withConnection in pool ${pool.name} was aborted`);
                    // the kill of killOnAbort ended: before the call rejects with the reason
                    if (outcome.kill !== undefined) {
                        GaleraCluster._tellKill(onKill, outcome.kill, pool.id, this._logger);
                    }
                } else if (outcome.own) {
                    own = true;
                    errors.push({ nodeId: pool.id, error: e });
                    this._logger.debug(`The fn of withConnection rejected in pool ${pool.name}`);
                } else {
                    errors.push({ nodeId: pool.id, error: GaleraCluster._fromNode(e, pool.id) });
                    this._logger.error(`withConnection failed in pool ${pool.name}: ` +
                        GaleraCluster._failureText(e));
                }
                // Once fn ran, only the 1047 of its first statement, or that statement held
                // behind a read-back of the charset that failed, can let it run again on the
                // next node. Before, the error of the borrow decides, as for query()
                if (outcome.ran && outcome.notReady === undefined) break;
                const decides = outcome.ran ? outcome.notReady : e;
                if (!mayTryNextNode(decides, outcome, options)) break;
                // what the call rejects with should no other node be asked
                left = { nodeId: pool.id, error: errors[errors.length - 1].error,
                    fnRan: outcome.ran === true };
                continue;
            }
            // fn ran on this node: a failure from here on must not run it again
            if (options.serviceId && this._clusterHashing.connected) {
                try {
                    await this._clusterHashing?.updateNodeForService(options.serviceId, pool.id);
                } catch (error) {
                    this._logger.warn("withConnection passed in pool " + pool.name + ", but the " +
                        "hashing table was not updated: " + (error?.message || error),
                        { nodeId: pool.id, serviceId: options.serviceId });
                }
            }
            record(false);
            return result;
        }

        // the signal aborted in a node, or before the next one was asked
        if (aborted) {
            record(true, aborted.reason);
            throw aborted.reason;
        }
        stopIfAborted();
        // the error of the node tried last, with the nodes tried before it, as for query()
        const { error } = errors.pop();
        if (!own) GaleraCluster._listEarlier(error, errors);
        record(true, error);
        throw error;
    }

    /**
     * The text of a query() of the fn of withConnection(), with its values written as query()
     * writes them, in the timezone of the cluster, and whether the values changed the text,
     * for the refusal under NO_BACKSLASH_ESCAPES. The refusals of a :name in quotes or
     * backticks and of values in a comment a server can skip come back as `refusal`, each
     * with its code. What a value of the app throws while it is written is thrown as it is, as
     * query() throws it
     * @param sql MySQL query
     * @param values the values of the statement
     * @private
     */
    private _lentText(
        sql: string, values?: QueryValues
    ): { sql: string, valuesInText: boolean } | { refusal: Error } {
        if (values && typeof values !== 'string' && !Array.isArray(values)) {
            const quoted = GaleraCluster._namedPlaceholders(sql, values).find(found => found.quoted);
            if (quoted) {
                return { refusal: Object.assign(new Error(`query: the placeholder ` +
                    `:${quoted.key} is inside quotes or backticks. Write it bare, as = ` +
                    `:${quoted.key}`), { code: 'MDC_QUOTED_PLACEHOLDER' }) };
            }
        }
        let formatted: string;
        try {
            formatted = this._formatSQL(sql, values);
        } catch (formatError) {
            const refused = GaleraCluster._escaperRefusal(sql, formatError);
            if (refused === undefined) throw formatError;
            return { refusal: Object.assign(new Error(refused),
                { code: 'MDC_UNSAFE_COMMENT_VALUE', cause: formatError }) };
        }
        const unsafeComment = GaleraCluster._unsafeComment(sql, formatted);
        if (unsafeComment) {
            return { refusal: Object.assign(new Error(unsafeComment),
                { code: 'MDC_UNSAFE_COMMENT_VALUE' }) };
        }
        return { sql: formatted, valuesInText: formatted !== sql };
    }
}

// The object Pool.connect() fills for its caller: how the health check of that connect ended.
// Named here, below the class, so the import lines above keep their line numbers
type CheckOutcome = Parameters<Pool['connect']>[0];
// The object Pool.getConnection() fills for its caller: whether an abort ended the call
type AbortOutcome = Parameters<Pool['getConnection']>[1];
