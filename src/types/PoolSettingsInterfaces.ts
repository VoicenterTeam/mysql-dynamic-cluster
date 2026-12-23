import type { ConnectionOptions } from 'mysql2';
import { ILoadFactorParams, IValidatorParams } from "./PoolInterfaces";

export interface ITimerCheckRange {
    start: number,
    end: number
}

// The healthCheck block as an app writes it. Every key may be left out
export interface IHealthCheckSettings {
    // Time in ms between two checks of a node, counted from the end of the check before
    interval?: number,
    // Time in ms one check may take, the wait for a connection included. Left out: `interval`
    timeout?: number,
    // Failed checks in a row before a node goes down. An integer, 1 or more
    fall?: number,
    // Passed checks in a row before a node that is down comes back. An integer, 1 or more
    rise?: number,
    // Time in ms before the next check after one whose login or account the server refused.
    // Left out: the longer of 60000 and `interval`
    authRetryInterval?: number,
    // Passive health: a query or getConnection() of the app whose connection the node
    // refuses takes the node down at once. One that loses its connection, gets none within
    // the connect timeout or finds no route starts a check at once, and that check decides.
    // A check that finds no route itself does not: it counts toward `fall`.
    // Left out: true
    passive?: boolean
}

// The healthCheck block of a node after Settings.mixSettings: every key is there
export interface IHealthCheck {
    interval: number,
    timeout: number,
    fall: number,
    rise: number,
    authRetryInterval: number,
    passive: boolean
}

interface IPoolSettings {
    user?: string,
    password?: string,
    database?: string,
    port?: number,
    connectionLimit?: number,
    queryTimeout?: number,
    // Time in ms a reset of a dirty connection may take. One that fails or takes longer ends
    // with the connection destroyed. 1 or more
    resetTimeout?: number,
    // Statements execute() prepares that mysql2 keeps per connection; the one used longest ago
    // is closed past it. 1 or more
    maxPreparedStatements?: number,
    // Time in ms a connection may be idle before it answers a ping on its way out of the pool.
    // 0 or more
    probeIdle?: number,
    // Time in ms that ping may take. One that fails or takes longer ends with the connection
    // destroyed, and the next one is taken. 1 or more
    probeTimeout?: number,
    // Statements after which a connection is reset when it goes back to the pool. 1 or more
    resetAfterStatements?: number,
    validators?: IValidatorParams[],
    loadFactors?: ILoadFactorParams[],
    // Time in ms. A half left out comes from the defaults
    timerCheckRange?: Partial<ITimerCheckRange>,
    timerCheckMultiplier?: number,
    // A node that has this block is checked by its rules, and ignores the two keys above.
    // On a host after Settings.mixSettings it has every key
    healthCheck?: IHealthCheckSettings,
    slowQueryTime?: number,
    redisFactor?: number,
    minConnections?: number,
    idleTimeout?: number,
    idleCheckInterval?: number,
    // mysql2 connection flags, such as ['-CLIENT_QUERY_ATTRIBUTES']. Passed to mysql2 as they are
    flags?: string | string[],
    // mysql2's TLS options of every connection: an object of TLS options, or 'Amazon RDS'.
    // Left out: no TLS. false: no TLS, also when defaultPoolSettings has ssl
    ssl?: ConnectionOptions['ssl'] | false,
    // The RSA public key of the server, as PEM text, a Buffer or a KeyObject. mysql2 encrypts
    // the password with it for caching_sha2_password and sha256_password without TLS
    serverPublicKey?: ConnectionOptions['serverPublicKey'],
    // Whether mysql2 may ask the server for that key over a connection without TLS. Left
    // out: true, as mysql2 did before 3.26. The key it gets cannot be checked
    allowPublicKeyRetrieval?: boolean
}

export interface IDefaultUserPoolSettings extends IPoolSettings {
    user: string,
    password: string,
    database: string,
    // The timezone of every connection, and of the values query() writes into its text:
    // 'local', 'Z', '+HH:MM' or '-HH:MM'. One per cluster, a host may not set it. Left out:
    // mysql2's 'local'
    timezone?: string
}

export interface IUserPoolSettings extends IPoolSettings {
    id?: number,
    name?: string,
    host: string,
    redisExpire?: number
}

// A host after Settings.mixSettings: its own keys over the default pool settings, with the
// timezone of the cluster
export interface IMixedPoolSettings extends IUserPoolSettings {
    timezone?: string
}

export interface IDefaultPoolSettings extends IPoolSettings {
    port: number,
    queryTimeout: number,
    resetTimeout: number,
    maxPreparedStatements: number,
    probeIdle: number,
    probeTimeout: number,
    resetAfterStatements: number,
    connectionLimit: number,
    validators: IValidatorParams[],
    loadFactors: ILoadFactorParams[],
    timerCheckRange: ITimerCheckRange, // Time in ms
    timerCheckMultiplier: number,
    slowQueryTime: number,
    redisFactor: number,
    minConnections: number,
    idleTimeout: number,
    idleCheckInterval: number,
    allowPublicKeyRetrieval: boolean,
    timezone?: string
}
