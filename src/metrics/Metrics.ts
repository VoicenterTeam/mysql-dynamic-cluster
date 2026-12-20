/**
 * Created by Bohdan on Sep, 2021
 */

import {
    metrics,
    Attributes,
    BatchObservableResult,
    Histogram,
    Meter,
    MeterProvider,
    ObservableGauge,
    ObservableUpDownCounter
} from '@opentelemetry/api';
import MetricNames, { MetricAttributes, SCOPE_NAME } from "./MetricNames";
import Logger from "../utils/Logger";
import {
    CacheLookupResult,
    ConnectionState,
    IHealthCheckMetricOptions,
    IOperationMetricOptions,
    IPoolMetricSource,
    IQueryMetricOptions
} from "../types/MetricsInterfaces";

// Bucket boundaries the database client conventions recommend for operation durations, in seconds
const DURATION_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10];

// Operation names that may become an attribute value. Anything else is left out, to keep
// cardinality fixed
const OPERATION_NAMES = new Set([
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CALL', 'SHOW', 'SET',
    'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'USE', 'START', 'BEGIN', 'COMMIT', 'ROLLBACK'
]);

interface IInstruments {
    operationDuration: Histogram,
    queryDuration: Histogram,
    cacheLookupDuration: Histogram
}

// The connection metrics of the pools, and the callback that reports them. Kept together so
// the callback can be taken off the same meter and instruments it was added to
interface IPoolInstruments {
    meter: Meter,
    connectionCount: ObservableUpDownCounter,
    pendingRequests: ObservableUpDownCounter,
    connectionLimit: ObservableUpDownCounter,
    callback: (result: BatchObservableResult) => void
}

// The gauges of the nodes, and the callback that reports them. Apart from the connection
// metrics, so a provider or a pool that fails for one of the two still reports the other
interface INodeInstruments {
    meter: Meter,
    valid: ObservableGauge,
    loadScore: ObservableGauge,
    callback: (result: BatchObservableResult) => void
}

/**
 * Metrics through the OpenTelemetry API. The package never starts an SDK or an exporter:
 * until the host app registers a MeterProvider every call here is a no-op
 */
class Metrics {
    private clusterName: string;
    private _provider: MeterProvider;
    private _instruments: IInstruments;
    private _poolInstruments: IPoolInstruments;
    // not set when the provider could not make it
    private _healthCheckDuration: Histogram;
    // not set when the provider could not make it
    private _connectionWaitTime: Histogram;
    private _nodeInstruments: INodeInstruments;
    // pools of the connected clusters, each with the name of its cluster, or undefined for the
    // name of init(). A map, so a second connect() adds no pool twice
    private readonly _pools: Map<IPoolMetricSource, string | undefined> = new Map();
    private _failureLogged: boolean = false;

    /**
     * Initialize metrics
     * @param clusterName cluster name added to every metric as an attribute, unless the cluster
     * that records it passes its own (#86)
     */
    public init(clusterName: string) {
        this.clusterName = clusterName;
    }

    /**
     * Record one query attempt in a pool, and the time it waited for a connection when the
     * options have it. Both come through here: a new method would be missing where the tests
     * of the query path mock this class
     * @param seconds how long the attempt took
     * @param options pool, database, service, error, step and wait of the attempt
     */
    public recordOperation(seconds: number, options: IOperationMetricOptions) {
        this._safely(() => {
            const attributes = this._baseAttributes(options);
            if (options.serverAttributes !== false) {
                attributes[MetricAttributes.serverAddress] = options.host;
                attributes[MetricAttributes.serverPort] = options.port;
            }
            attributes[MetricAttributes.poolName] = options.poolName;
            if (options.step) attributes[MetricAttributes.attemptStep] = options.step;

            this._getInstruments().operationDuration.record(seconds, attributes);
        });
        if (options.waitSeconds === undefined) return;
        // on its own: an operation that could not be recorded still gets its wait
        this._safely(() => {
            const attributes = this._nodeAttributes(
                options.poolName, options.host, options.port, options.clusterName,
                options.serverAttributes
            );
            this._getInstruments();
            if (this._connectionWaitTime) {
                this._connectionWaitTime.record(options.waitSeconds, attributes);
            }
        });
    }

    /**
     * Record one cluster query, after cache and retries
     * @param seconds how long the query took
     * @param options result source, database, service and error of the query
     */
    public recordQuery(seconds: number, options: IQueryMetricOptions) {
        this._safely(() => {
            const attributes = this._baseAttributes(options);
            if (options.source) attributes[MetricAttributes.resultSource] = options.source;

            this._getInstruments().queryDuration.record(seconds, attributes);
        });
    }

    /**
     * Record one Redis cache lookup
     * @param seconds how long the lookup took
     * @param result was the key found and still fresh
     * @param clusterName the name of the cluster that looked up. Left out: the name of init()
     */
    public recordCacheLookup(seconds: number, result: CacheLookupResult, clusterName?: string) {
        this._safely(() => {
            const attributes: Attributes = { [MetricAttributes.cacheResult]: result };
            this._addClusterName(attributes, clusterName);

            this._getInstruments().cacheLookupDuration.record(seconds, attributes);
        });
    }

    /**
     * Record one finished health check of a node
     * @param seconds how long the check took, the wait for a connection included
     * @param options pool, result and error of the check
     */
    public recordHealthCheck(seconds: number, options: IHealthCheckMetricOptions) {
        this._safely(() => {
            const attributes = this._nodeAttributes(
                options.poolName, options.host, options.port, options.clusterName,
                options.serverAttributes
            );
            attributes[MetricAttributes.healthCheckResult] = options.result;
            if (options.result === 'error') {
                const { code, errno } = options.checkError || {};
                // the reduced error has a code only when mysql2, the socket or the server made
                // it. Of the failures the package made, the timeout of the check has a name
                attributes[MetricAttributes.errorType] = code || options.errorType || '_OTHER';
                const status = Metrics._serverErrno(errno);
                if (status) attributes[MetricAttributes.dbStatusCode] = status;
            }

            this._getInstruments();
            if (this._healthCheckDuration) this._healthCheckDuration.record(seconds, attributes);
        });
    }

    /**
     * Report the connection metrics of these pools at every collection, until they are
     * unregistered. A pool that is registered already is not added again
     * @param pools pools of a cluster that connects
     * @param clusterName the name of that cluster. Left out: the name of init(), read at each
     * collection
     */
    public registerPools(pools: IPoolMetricSource[], clusterName?: string) {
        this._safely(() => {
            Metrics._mustBeList(pools, 'registerPools');
            pools.forEach(pool => this._pools.set(pool, clusterName));
            // the instruments are created here when the app registered its provider by now
            this._getInstruments();
        });
    }

    /**
     * Stop reporting the connection metrics of these pools
     * @param pools pools of a cluster that disconnects
     */
    public unregisterPools(pools: IPoolMetricSource[]) {
        this._safely(() => {
            Metrics._mustBeList(pools, 'unregisterPools');
            pools.forEach(pool => this._pools.delete(pool));
        });
    }

    /**
     * Operation name of a single statement: its first keyword, when it is a known one.
     * Left out for anything else, including text with more than one statement.
     * A plain scan, one pass over the text: a regex here backtracked on runs of whitespace
     * or comments
     * @param sql sql string
     */
    public static operationName(sql?: string): string | undefined {
        if (!sql) return undefined;

        const start = Metrics._skipLeading(sql);
        let end = start;
        while (end < sql.length && Metrics._isLetter(sql.charCodeAt(end))) end++;
        if (end === start) return undefined;

        const name = sql.slice(start, end).toUpperCase();
        if (!OPERATION_NAMES.has(name)) return undefined;
        // a second statement after the first one: no single operation describes the call
        if (Metrics._hasSecondStatement(sql, end)) return undefined;

        return name;
    }

    /**
     * Index of the first character after leading whitespace, comments and brackets.
     * The length of the text when a comment never ends
     * @private
     */
    private static _skipLeading(sql: string): number {
        let i = 0;
        while (i < sql.length) {
            const char = sql[i];
            if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '(') {
                i++;
            } else if (char === '/' && sql[i + 1] === '*') {
                const close = sql.indexOf('*/', i + 2);
                i = close === -1 ? sql.length : close + 2;
            } else if (char === '#' || (char === '-' && sql[i + 1] === '-')) {
                const lineEnd = sql.indexOf('\n', i);
                i = lineEnd === -1 ? sql.length : lineEnd + 1;
            } else {
                break;
            }
        }
        return i;
    }

    /**
     * Is there anything but whitespace after a `;` that stands outside quotes
     * @private
     */
    private static _hasSecondStatement(sql: string, from: number): boolean {
        let quote = '';
        let ended = false;
        for (let i = from; i < sql.length; i++) {
            const char = sql[i];
            if (quote) {
                if (char === '\\') i++;
                else if (char === quote) quote = '';
            } else if (ended) {
                if (char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r') return true;
            } else if (char === "'" || char === '"' || char === '`') {
                quote = char;
            } else if (char === ';') {
                ended = true;
            }
        }
        return false;
    }

    private static _isLetter(code: number): boolean {
        return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    }

    /**
     * Run a record and swallow whatever it throws. The record goes into the MeterProvider the
     * host app registered, and a failure there must never fail a query or run it twice
     * @private
     */
    private _safely(record: () => void) {
        try {
            record();
        } catch (e) {
            // metrics are best effort. The first failure is logged once, so a broken SDK
            // is not silent
            if (this._failureLogged) return;
            this._failureLogged = true;
            try {
                const reason = e && e.message;
                Logger.warn("Recording a metric failed, further failures are not logged: " + reason);
            } catch (logError) {
                // the logger is not ready
            }
        }
    }

    /**
     * Attributes shared by the query metrics
     * @private
     */
    private _baseAttributes(options: IQueryMetricOptions): Attributes {
        const { database, serviceName, sql, error } = options;
        const attributes: Attributes = { [MetricAttributes.dbSystem]: 'mysql' };

        this._addClusterName(attributes, options.clusterName);
        if (database && options.serverAttributes !== false) {
            attributes[MetricAttributes.dbNamespace] = database;
        }
        if (serviceName) attributes[MetricAttributes.serviceName] = serviceName;

        const operation = Metrics.operationName(sql);
        if (operation) attributes[MetricAttributes.dbOperation] = operation;

        if (error) {
            // read one at a time: a getter or a Proxy that throws counts as no value, so the
            // point is still written
            const read = (name: 'code' | 'errno'): unknown => {
                try {
                    return error[name];
                } catch {
                    return undefined;
                }
            };
            // mysql2 error code like ER_ACCESS_DENIED_ERROR or ECONNREFUSED
            const code = read('code');
            attributes[MetricAttributes.errorType] =
                typeof code === 'string' && code ? code : '_OTHER';
            const status = Metrics._serverErrno(read('errno'));
            if (status) attributes[MetricAttributes.dbStatusCode] = status;
        }

        return attributes;
    }

    /**
     * The value of db.response.status_code: the error number the server answered with, as
     * text. OpenTelemetry gives it to the database. The negative errno of a socket, such as
     * -111 for a refused connection, is no answer of the server, and neither is a number that
     * is not a whole one above 0 (#106)
     * @param errno the errno of the error, as read
     */
    private static _serverErrno(errno: unknown): string | undefined {
        return typeof errno === 'number' && Number.isInteger(errno) && errno > 0
            ? String(errno)
            : undefined;
    }

    /**
     * Instruments of the current global MeterProvider. They are created again when the app
     * registers its provider after the first record, otherwise they would stay no-op forever
     * @private
     */
    private _getInstruments(): IInstruments {
        const provider = metrics.getMeterProvider();
        if (this._instruments && provider === this._provider) return this._instruments;

        const meter = provider.getMeter(SCOPE_NAME, Metrics._packageVersion());
        const histogram = (metric: { name: string, description: string }) => {
            return meter.createHistogram(metric.name, {
                description: metric.description,
                unit: 's',
                advice: { explicitBucketBoundaries: DURATION_BUCKETS }
            });
        };

        this._provider = provider;
        this._instruments = {
            operationDuration: histogram(MetricNames.operationDuration),
            queryDuration: histogram(MetricNames.queryDuration),
            cacheLookupDuration: histogram(MetricNames.cacheLookupDuration)
        };
        // after the histograms, and on its own: a provider that fails here still gets the
        // durations
        this._safely(() => this._movePoolInstruments(meter));
        // each of the two on its own as well: what fails here costs no metric made above
        this._healthCheckDuration = undefined;
        this._safely(() => {
            this._healthCheckDuration = histogram(MetricNames.healthCheckDuration);
        });
        this._connectionWaitTime = undefined;
        this._safely(() => {
            this._connectionWaitTime = histogram(MetricNames.connectionWaitTime);
        });
        this._safely(() => this._moveNodeInstruments(meter));

        return this._instruments;
    }

    /**
     * Create the connection metrics on the meter of the new provider and report the pools
     * there. The callback is taken off the provider before first, so the pools are not read
     * for a provider the app replaced
     * @private
     */
    private _movePoolInstruments(meter: Meter) {
        const old = this._poolInstruments;
        this._poolInstruments = undefined;
        if (old) {
            this._safely(() => {
                old.meter.removeBatchObservableCallback(old.callback, Metrics._observables(old));
            });
        }

        const upDownCounter = (metric: { name: string, description: string }, unit: string) => {
            return meter.createObservableUpDownCounter(metric.name, {
                description: metric.description,
                unit
            });
        };
        const instruments: IPoolInstruments = {
            meter,
            connectionCount: upDownCounter(MetricNames.connectionCount, '{connection}'),
            pendingRequests: upDownCounter(MetricNames.connectionPendingRequests, '{request}'),
            connectionLimit: upDownCounter(MetricNames.connectionLimit, '{connection}'),
            callback: (result) => this._observePools(result, instruments)
        };
        // one callback for the three: a pool is read once per collection, so its counts fit
        // together
        meter.addBatchObservableCallback(instruments.callback, Metrics._observables(instruments));
        this._poolInstruments = instruments;
    }

    private static _observables(instruments: IPoolInstruments): ObservableUpDownCounter[] {
        const { connectionCount, pendingRequests, connectionLimit } = instruments;
        return [connectionCount, pendingRequests, connectionLimit];
    }

    /**
     * Create the node gauges on the meter of the new provider and report the pools there,
     * as _movePoolInstruments does for the connection metrics
     * @private
     */
    private _moveNodeInstruments(meter: Meter) {
        const old = this._nodeInstruments;
        this._nodeInstruments = undefined;
        if (old) {
            this._safely(() => {
                old.meter.removeBatchObservableCallback(old.callback, [old.valid, old.loadScore]);
            });
        }

        // no unit: a state and a score, not an amount of anything
        const gauge = (metric: { name: string, description: string }) => {
            return meter.createObservableGauge(metric.name, { description: metric.description });
        };
        const instruments: INodeInstruments = {
            meter,
            valid: gauge(MetricNames.nodeValid),
            loadScore: gauge(MetricNames.nodeLoadScore),
            callback: (result) => this._observeNodes(result, instruments)
        };
        meter.addBatchObservableCallback(
            instruments.callback, [instruments.valid, instruments.loadScore]
        );
        this._nodeInstruments = instruments;
    }

    /**
     * Report the state of every registered pool as its status holds it. The SDK calls it at
     * each collection. A pool that cannot be read is left out, and the others are still
     * reported
     * @private
     */
    private _observeNodes(result: BatchObservableResult, instruments: INodeInstruments) {
        this._pools.forEach((clusterName, pool) => this._safely(() => {
            const attributes = this._nodeAttributes(
                pool.metricName ?? pool.name, pool.host, pool.port, clusterName,
                pool.serverAttributes
            );
            // read before the first observe, so a pool that throws reports nothing at all
            const { isValid, loadScore } = pool.status;
            result.observe(instruments.valid, isValid ? 1 : 0, attributes);
            result.observe(instruments.loadScore, loadScore, attributes);
        }));
    }

    /**
     * Attributes that name a node, on the health-check metric and the node gauges
     * @private
     */
    private _nodeAttributes(
        poolName: string, host: string, port: number, clusterName: string | undefined,
        serverAttributes?: boolean
    ): Attributes {
        const attributes: Attributes = {
            [MetricAttributes.dbSystem]: 'mysql',
            [MetricAttributes.poolName]: poolName
        };
        if (serverAttributes !== false) {
            attributes[MetricAttributes.serverAddress] = host;
            attributes[MetricAttributes.serverPort] = port;
        }
        this._addClusterName(attributes, clusterName);

        return attributes;
    }

    /**
     * Add the cluster name: the one of the cluster that records, else the one of init(). Left
     * out when the one it takes is not set or empty
     * @private
     */
    private _addClusterName(attributes: Attributes, clusterName: string | undefined) {
        const name = clusterName ?? this.clusterName;
        if (name) attributes[MetricAttributes.clusterName] = name;
    }

    /**
     * Throw when the pools handed to a method are not a list. The caller runs inside
     * _safely, so the cluster that passed them is not failed, and the log names the argument
     * @private
     */
    private static _mustBeList(pools: unknown, method: string) {
        if (!Array.isArray(pools)) throw new TypeError(method + ": pools must be an array");
    }

    /**
     * Report every registered pool. The SDK calls it at each collection. A pool that cannot be
     * read is left out, and the others are still reported: what is thrown here would cost the
     * collection every pool
     * @private
     */
    private _observePools(result: BatchObservableResult, instruments: IPoolInstruments) {
        this._pools.forEach((clusterName, pool) => this._safely(() => {
            const attributes: Attributes = {
                [MetricAttributes.dbSystem]: 'mysql',
                [MetricAttributes.poolName]: pool.metricName ?? pool.name
            };
            if (pool.serverAttributes !== false) {
                attributes[MetricAttributes.serverAddress] = pool.host;
                attributes[MetricAttributes.serverPort] = pool.port;
            }
            this._addClusterName(attributes, clusterName);
            const state = (value: ConnectionState): Attributes => {
                return { ...attributes, [MetricAttributes.connectionState]: value };
            };

            // read before the first observe, so a pool that throws reports nothing at all
            const { used, idle, pending } = pool.stats();
            result.observe(instruments.connectionCount, idle, state('idle'));
            result.observe(instruments.connectionCount, used, state('used'));
            result.observe(instruments.pendingRequests, pending, attributes);
            // 0 means no limit, which is not a number of connections
            if (pool.connectionLimit) {
                result.observe(instruments.connectionLimit, pool.connectionLimit, attributes);
            }
        }));
    }

    /**
     * Version from the package's own package.json: three levels up from dist, two from the sources
     * @private
     */
    private static _packageVersion(): string | undefined {
        for (const path of ['../../../package.json', '../../package.json']) {
            try {
                const pkg = require(path);
                if (pkg.name === SCOPE_NAME) return pkg.version;
            } catch (e) {
                // not at this depth
            }
        }

        return undefined;
    }
}

export { Metrics as MetricsClass };
export default new Metrics();
