import { KeyObject } from 'crypto';
import { z } from 'zod';
import { LOGLEVEL } from '../types/LoggerInterfaces';
import { IParsedSettings } from '../types/SettingsInterfaces';
import { IValidatorParams } from '../types/PoolInterfaces';
import { IHealthCheck, IHealthCheckSettings } from '../types/PoolSettingsInterfaces';

/**
 * Settings schema. Every object is strict: a key the schema doesn't know is an error, not ignored.
 * Defaults live here and nowhere else. Those of a healthCheck block are in fillHealthCheck()
 */

const validator = z.strictObject({
    key: z.string(),
    operator: z.enum(['>', '<', '=', 'Like']),
    // not z.union: without strict mode its inferred type turns the key optional
    value: z.custom<string | number>(
        value => typeof value === 'string' || typeof value === 'number',
        'expected string or number'
    )
});

const loadFactor = z.strictObject({
    key: z.string(),
    multiplier: z.number()
});

// Either half may be left out: the other one comes from the defaults
const timerCheckRange = z.strictObject({
    start: z.number(),
    end: z.number()
}).partial();

// The longest wait a timer of Node takes, in ms. A longer one would fire after 1 ms
export const LONGEST_TIMER = 2147483647;
// A wait before the next check, in ms. Node turns a wait below 1 ms into 1 ms, and a wait
// of a few ms would ask a node hundreds of times a second, each time with a login
const waitMs = z.number().min(100).max(LONGEST_TIMER);
// The time one check may take, in ms
const limitMs = z.number().min(1).max(LONGEST_TIMER);
// how many checks in a row
const checkCount = z.number().int().min(1);
// The timezones mysql2 takes without a warning (its own test, lib/connection_config.js), with
// the hours and minutes of a clock. mysql2 takes any other one with a warning only, and sends
// and reads Dates in UTC then. It takes '+99:99' without one, and a DATETIME then reads back
// wrong: shifted through query(), an Invalid Date through execute() and for a DATE. A leading
// space stands for +, as a + in a connection URL becomes one
const TIMEZONE = /^(?:local|Z|[ +-](?:[01]\d|2[0-3]):[0-5]\d)$/;

// A check that does not end the union around it, so its error keeps the path of the key
const typed = <T>(test: (value: unknown) => boolean, expected: string) =>
    z.custom<T>().refine(test, { error: 'Invalid input: expected ' + expected });
const isText = (value: unknown) => typeof value === 'string' || Buffer.isBuffer(value);
type Text = string | Buffer;
// PEM text, or a list of it: strings or Buffers, as mysql2 types it
const pem = typed<string | string[] | Buffer | Buffer[]>(
    value => isText(value) || (Array.isArray(value) && (value.every(item => typeof item ===
        'string') || value.every(item => Buffer.isBuffer(item)))),
    'a string, a Buffer, or an array of strings or of Buffers'
);
const tlsText = typed<string>(value => typeof value === 'string', 'string');
// The TLS options mysql2 reads, its SslOptions (lib/tls_secure_context.js and startTLS)
const sslOptions = z.strictObject({
    pfx: typed<Text | (Text | { buf: Text, passphrase?: string })[]>(
        value => isText(value) || (Array.isArray(value) && value.every(item => isText(item) || (
            typeof item === 'object' && item !== null && isText(item.buf)
            && ['undefined', 'string'].includes(typeof item.passphrase)))),
        'a string, a Buffer or an array of them or of { buf, passphrase }'
    ),
    key: pem,
    passphrase: tlsText,
    cert: pem,
    ca: pem,
    crl: pem,
    ciphers: tlsText,
    ecdhCurve: tlsText,
    sigalgs: tlsText,
    secureOptions: typed<number>(value => typeof value === 'number', 'number'),
    rejectUnauthorized: typed<boolean>(value => typeof value === 'boolean', 'boolean'),
    minVersion: tlsText,
    maxVersion: tlsText,
    verifyIdentity: typed<boolean>(value => typeof value === 'boolean', 'boolean')
}).partial();
// The ssl option of mysql2: TLS options, or the name of a profile of mysql2, which knows one.
// false is no TLS, so a host can turn off the ssl of defaultPoolSettings. true is refused:
// mysql2 throws for it when it makes the pool
const ssl = z.union([
    z.string().refine(name => name === 'Amazon RDS', {
        error: "Invalid ssl: the one profile mysql2 knows is 'Amazon RDS'"
    }),
    sslOptions,
    z.literal(false)
], { error: "Invalid ssl: expected an object of TLS options or the name of a profile of mysql2" });
const isKey = (value: unknown) => isText(value) || value instanceof KeyObject;
type Key = Text | KeyObject;
// The serverPublicKey option of mysql2, the RSA public key it encrypts the password with
const serverPublicKey = z.custom<Key | { key: Key, padding?: number }>(
    value => isKey(value) || (typeof value === 'object' && value !== null
        && Object.keys(value).every(key => key === 'key' || key === 'padding')
        && isKey((value as { key?: unknown }).key)
        && ['undefined', 'number'].includes(typeof (value as { padding?: unknown }).padding)),
    "Invalid serverPublicKey: expected the PEM text of the key as a string or a Buffer, a " +
    "KeyObject, or { key, padding }"
);

// Any key may be left out. No defaults in the schema: it must never add the block, since a
// node without one keeps the legacy check
const healthCheck = z.strictObject({
    // time in ms between two checks, counted from the end of the check before
    interval: waitMs,
    // time in ms one check may take. It may be longer than the interval
    timeout: limitMs,
    fall: checkCount,
    rise: checkCount,
    // time in ms before the next check after one the server refused the login of. It may be
    // shorter than the interval. Left out, it is the longer of 60000 and the interval
    authRetryInterval: waitMs,
    // whether the connection failures of the queries of the app move the node too
    passive: z.boolean()
}).partial();

// Pool settings without defaults, shared by defaultPoolSettings and every host
const poolFields = {
    user: z.string(),
    password: z.string(),
    database: z.string(),
    port: z.number(),
    connectionLimit: z.number(),
    // minimum free connections kept alive per pool by the idle reaper
    minConnections: z.number(),
    // time in ms after which an idle connection is destroyed (keeping at least minConnections)
    idleTimeout: z.number(),
    // how often in ms the idle connection reaper runs its cleanup pass
    idleCheckInterval: z.number(),
    validators: z.array(validator),
    loadFactors: z.array(loadFactor),
    // time in ms
    timerCheckRange,
    timerCheckMultiplier: z.number(),
    // a node that has it is checked by its rules, and ignores the two keys above
    healthCheck,
    // time in ms. 0 means none. A negative one fired at once
    queryTimeout: z.number().min(0).max(LONGEST_TIMER),
    // time in ms a reset of a dirty connection may take before the connection is destroyed.
    // A reset always has a limit: the server may never answer it
    resetTimeout: limitMs,
    // statements execute() prepares that mysql2 keeps per connection. The server counts every
    // one of every client against max_prepared_stmt_count
    maxPreparedStatements: z.number().int().min(1),
    // time in ms a connection may be idle before it answers a ping on its way out of the pool
    probeIdle: z.number().min(0),
    // time in ms that ping may take before the connection is destroyed
    probeTimeout: limitMs,
    // the statements after which a connection is reset when it goes back to the pool
    resetAfterStatements: z.number().int().min(1),
    // time in seconds
    slowQueryTime: z.number(),
    redisFactor: z.number(),
    // mysql2 connection flags, passed to createPool as they are
    flags: z.union([z.string(), z.array(z.string())]),
    // mysql2's TLS options of every connection
    ssl,
    // the RSA public key of the server, for a login over a connection without TLS
    serverPublicKey,
    // whether mysql2 may ask the server for that key over a connection without TLS
    allowPublicKeyRetrieval: z.boolean()
};

const defaultPoolSettings = z.strictObject({
    user: poolFields.user.default(''),
    password: poolFields.password.default(''),
    database: poolFields.database.default(''),
    port: poolFields.port.default(3306),
    connectionLimit: poolFields.connectionLimit.default(10),
    minConnections: poolFields.minConnections.default(1),
    idleTimeout: poolFields.idleTimeout.default(30000),
    idleCheckInterval: poolFields.idleCheckInterval.default(10000),
    // built per parse: two parses never share the default objects
    validators: poolFields.validators.default((): IValidatorParams[] => [
        { key: 'wsrep_ready', operator: '=', value: 'ON' },
        { key: 'wsrep_local_state_comment', operator: '=', value: 'Synced' },
        { key: 'Threads_running', operator: '<', value: 50 }
    ]),
    loadFactors: poolFields.loadFactors.default(() => [
        { key: 'Connections', multiplier: 2 },
        { key: 'wsrep_local_recv_queue_avg', multiplier: 10 }
    ]),
    timerCheckRange: z.strictObject({
        start: z.number().default(5000),
        end: z.number().default(15000)
    }).prefault({}),
    timerCheckMultiplier: poolFields.timerCheckMultiplier.default(1.3),
    // no default: left out, every host without one of its own keeps the legacy check
    healthCheck: poolFields.healthCheck.optional(),
    queryTimeout: poolFields.queryTimeout.default(2 * 60 * 1000),
    resetTimeout: poolFields.resetTimeout.default(1000),
    maxPreparedStatements: poolFields.maxPreparedStatements.default(100),
    probeIdle: poolFields.probeIdle.default(1000),
    probeTimeout: poolFields.probeTimeout.default(1000),
    resetAfterStatements: poolFields.resetAfterStatements.default(1000),
    slowQueryTime: poolFields.slowQueryTime.default(1),
    redisFactor: poolFields.redisFactor.default(1),
    // no default: left out, the pool picks them from its server (src/pool/ServerFlags.ts)
    flags: poolFields.flags.optional(),
    // no default: left out, no TLS and no key of the server
    ssl: poolFields.ssl.optional(),
    serverPublicKey: poolFields.serverPublicKey.optional(),
    // true: a login works as on mysql2 3.24, which asked the server for its key. mysql2 3.26
    // no longer does over a connection without TLS, unless this is true
    allowPublicKeyRetrieval: poolFields.allowPublicKeyRetrieval.default(true),
    // The timezone of every connection and of the values query() writes into its text. Not a
    // pool field: query() writes the text once, before it picks a node, so it is one per
    // cluster. No default: left out, mysql2's 'local'
    timezone: z.string().regex(TIMEZONE, {
        error: "Invalid timezone: expected 'local', 'Z', '+HH:MM' or '-HH:MM', HH 00 to 23 " +
            "and MM 00 to 59"
    }).transform(zone => zone.startsWith(' ') ? '+' + zone.slice(1) : zone).optional()
});

// A host overrides any pool setting. What it leaves out comes from defaultPoolSettings
const host = z.strictObject({
    ...poolFields,
    id: z.number(),
    name: z.string(),
    redisExpire: z.number(),
    // one per cluster, see defaultPoolSettings
    timezone: z.never({ error: "timezone is one per cluster: set it in defaultPoolSettings" })
}).partial().extend({
    host: z.string().min(1)
});

// Refuses a negative id and an id two hosts wrote, each by the path of the host (#71). They
// were taken with a warning up to 4.3.2. 0 and a host without an id count as not set: the
// cluster gives such a host an id above every id written, so the ids it gives are not
// negative, and not shared below 2^53. It runs also when another key of a host is wrong, so
// every problem is in one Error: a host may then be anything, and an id anything. An id
// that is no finite number is refused as a number already
const hosts = z.array(host).superRefine((list, ctx) => {
    const firstWith = new Map<number, number>();
    list.forEach((item: unknown, index) => {
        const id = (item as { id?: unknown } | null)?.id;
        if (typeof id !== 'number' || !Number.isFinite(id) || id === 0) return;
        if (id < 0) {
            ctx.addIssue({
                code: 'custom', path: [index, 'id'],
                message: 'Invalid host id: a negative id is refused. Leave id out, or use a ' +
                    'whole number above 0'
            });
        }
        const first = firstWith.get(id);
        if (first === undefined) {
            firstWith.set(id, index);
        } else {
            ctx.addIssue({
                code: 'custom', path: [index, 'id'],
                message: `Invalid host id: hosts[${first}] has the id ${id} too. Each host ` +
                    'needs an id of its own'
            });
        }
    });
}, { when: payload => Array.isArray(payload.value) });

export const settingsSchema = z.strictObject({
    clusterName: z.string().default('demo'),
    hosts: hosts.default([]),
    defaultPoolSettings: defaultPoolSettings.prefault({}),
    // retry count after a query error
    errorRetryCount: z.number().default(2),
    useClusterHashing: z.boolean().default(true),
    clusterHashing: z.strictObject({
        // time in ms
        nextCheckTime: z.number().default(5000),
        // name of the helper database on the cluster nodes
        dbName: z.string().default('mysql_dynamic_cluster')
    }).prefault({}),
    // table that maps a service name to its id
    serviceMetrics: z.strictObject({
        database: z.string().default('swagger_realtime'),
        table: z.string().default('Service')
    }).prefault({}),
    metrics: z.strictObject({
        // false: keep the database, hosts and ports off the metrics of this cluster
        serverAttributes: z.boolean().default(true)
    }).prefault({}),
    redis: z.strictObject({
        enabled: z.boolean().default(false),
        keyPrefix: z.string().default('mdc:'),
        // time in seconds
        expire: z.number().default(1000000),
        expiryMode: z.enum(['EX']).default('EX'),
        algorithm: z.enum(['md5', 'sha256']).default('md5'),
        encoding: z.enum(['base64', 'hex']).default('base64'),
        clearOnStart: z.boolean().default(false)
    }).prefault({}),
    logs: z.strictObject({
        level: z.enum(LOGLEVEL).default(LOGLEVEL.INFO)
    }).prefault({})
});

/**
 * The healthCheck block of a node with every key: what the app wrote, and the default for
 * each key it left out. A key set to undefined counts as left out
 * @param written the block of the default pool settings with the keys of the host on top
 */
export function fillHealthCheck(written: IHealthCheckSettings): IHealthCheck {
    const {
        interval = 5000,
        // one check may take as long as the wait between two
        timeout = interval,
        fall = 2,
        rise = 2,
        // a node that refuses the login is not asked more often than one that answers,
        // unless the app wrote it so
        authRetryInterval = Math.max(60000, interval),
        passive = true
    } = written;
    return { interval, timeout, fall, rise, authRetryInterval, passive };
}

/**
 * Validate settings and fill in the defaults
 * @param settings settings of the app, without redisInstant and logger
 * @throws Error that lists every wrong or unknown key by its path
 */
export function parseSettings(settings: unknown): IParsedSettings {
    const result = settingsSchema.safeParse(settings);
    if (!result.success) {
        const problems = z.prettifyError(result.error);
        throw new Error("Invalid mysql-dynamic-cluster settings:\n" + problems);
    }

    // typed by the hand-written interface, so the shipped declarations never reference zod.
    // This assignment fails the build when the interface has a required key the schema lacks,
    // or types a key differently. It does not notice an optional key the schema lacks, nor a
    // key that only the schema has
    const parsed: IParsedSettings = result.data;
    return parsed;
}
