import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';
import { Settings } from '../../src/utils/Settings';
import { cacheKey } from '../../src/utils/CacheKey';

// The timezone setting (#196). The first part is the settings schema. The second is the
// cluster of createPoolCluster with the real mysql2 against mysql2's own server class on the
// loopback interface: the options every connection gets, the text query() sends with a Date
// in its values, and the Date a DATETIME column reads back as. The third is the Redis cache,
// with a client of the app that keeps its entries in a Map. A row with one offset cannot tell
// the setting from mysql2's 'local' in a process at that offset, such as 'Z' in UTC: the
// three offsets below are apart, so at any offset of the process two of them can
jest.setTimeout(20000);

const LONG = 600000;
// a Date with no milliseconds, at a moment no offset below shares with another
const D = new Date('2026-01-01T00:00:00Z');
// what the node sends in its DATETIME column
const NODE_DATETIME = '2026-01-01 00:00:00';

const base = (defaults: object = {}, host: object = {}): any => ({
    clusterName: 'tz',
    hosts: [{ host: '127.0.0.1', ...host }],
    defaultPoolSettings: { user: 'u', password: 'p', database: 'd', ...defaults }
});

describe('the timezone setting', () => {
    it.each([
        ['local', 'local'], ['Z', 'Z'], ['+02:00', '+02:00'], ['-05:30', '-05:30'],
        ['+23:59', '+23:59'], ['-00:00', '-00:00'],
        // a + in a connection URL becomes a space: the hosts get the +, as mysql2 keeps it
        [' 02:00', '+02:00']
    ])('takes %j and gives %j to every host', (zone, given) => {
        const settings = base({ timezone: zone });
        settings.hosts.push({ host: '127.0.0.2' });

        const hosts = Settings.mixSettings(settings).hosts;

        expect(hosts.map(host => host.timezone)).toEqual([given, given]);
    });

    it('left out, no host has one', () => {
        expect('timezone' in Settings.mixSettings(base()).hosts[0]).toBe(false);
    });

    it('set to undefined is the same as left out', () => {
        expect(Settings.mixSettings(base({ timezone: undefined })).hosts[0].timezone)
            .toBeUndefined();
    });

    // the ones mysql2 takes with a warning only, and then sends and reads Dates in UTC, and
    // those past the hours and minutes of a clock, with which a DATETIME reads back invalid
    it.each([
        'UTC', 'z', 'Asia/Jerusalem', '+2:00', '02:00', '+0200', '+02:00 ', 'local ', '',
        '+24:00', '+05:60', '+99:99'
    ])('refuses %j', zone => {
        expect(() => Settings.mixSettings(base({ timezone: zone }))).toThrow(
            "Invalid timezone: expected 'local', 'Z', '+HH:MM' or '-HH:MM', HH 00 to 23 and " +
            'MM 00 to 59\n  → at defaultPoolSettings.timezone'
        );
    });

    it.each([5, null])('refuses %j, not a string', zone => {
        expect(() => Settings.mixSettings(base({ timezone: zone })))
            .toThrow(/expected string[^\n]*\n {2}→ at defaultPoolSettings\.timezone/);
    });

    // query() writes its text once, before it picks a node
    it.each([
        ['a host alone', {}, { timezone: 'Z' }],
        ['a host with the default one', { timezone: 'Z' }, { timezone: 'Z' }]
    ])('refuses one on %s', (_case, defaults, host) => {
        expect(() => Settings.mixSettings(base(defaults, host))).toThrow(
            'timezone is one per cluster: set it in defaultPoolSettings\n  → at hosts[0].timezone'
        );
    });

    it('a host with timezone: undefined does not set one, and keeps the one of the cluster', () => {
        const hosts = Settings.mixSettings(base({ timezone: 'Z' }, { timezone: undefined })).hosts;

        expect(hosts[0].timezone).toBe('Z');
    });

    it('an invalid one fails createPoolCluster', () => {
        expect(() => createPoolCluster(base({ timezone: 'UTC' })))
            .toThrow('Invalid timezone');
    });
});

const closers: (() => void)[] = [];
afterAll(() => closers.forEach(close => close()));

// mysql2's server class does not count the packets of a client command and says so on stderr.
// Only that line is dropped. Each test sets it again: the spies of a test are restored after it
const consoleError = console.error;
beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        if (!String(args[0]).includes('got packets out of order')) consoleError(...args);
    });
});
afterEach(() => jest.restoreAllMocks());

// what the pool sends to read the session of a connection before values in the text (#48)
const PROBE = 'SELECT @@SESSION.sql_mode AS sql_mode, @@SESSION.character_set_client AS ' +
    'charset, @@SESSION.autocommit AS autocommit, @@SESSION.session_track_system_variables ' +
    'AS tracked';
// its row from a session in the default sql_mode and the charset of mysql2's login
const PROBE_ROW = { sql_mode: '', charset: 'utf8mb4', autocommit: '1' };
const column = (name: string, columnType = 253) => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: '',
    characterSet: columnType === 253 ? 33 : 63, columnLength: 384, columnType,
    flags: columnType === 253 ? 0 : 128, decimals: 0
});
const DATETIME = 12;
const COM_CHANGE_USER = 0x11;
const COM_RESET_CONNECTION = 0x1f;
// what the health check of a pool wants to see from a node
const STATUS = [
    { Variable_name: 'wsrep_ready', Value: 'ON' },
    { Variable_name: 'wsrep_local_state_comment', Value: 'Synced' },
    { Variable_name: 'Threads_running', Value: '1' },
    { Variable_name: 'Connections', Value: '1' },
    { Variable_name: 'wsrep_local_recv_queue_avg', Value: '0' }
];

// A node that takes every login. It answers SHOW with the status rows, SELECT d with one
// DATETIME, and any other statement, a change of user and a reset with an OK. It writes down
// every statement of the app: not SHOW, nor the probe that reads the session (#48)
const listen = (): Promise<{ port: number, got: string[] }> => {
    const server: any = (mysql as any).createServer();
    const connections: any[] = [];
    const got: string[] = [];
    closers.push(() => {
        connections.forEach(connection => connection.stream.destroy());
        server.close();
    });
    server.on('connection', (connection: any) => {
        connections.push(connection);
        connection.on('error', () => undefined);
        connection.serverHandshake({
            protocolVersion: 10,
            serverVersion: '8.0.36',
            connectionId: connections.length,
            statusFlags: 2,
            characterSet: 8,
            capabilityFlags: 0x00ffffff,
            authCallback: (_params: object, done: (err: null) => void) => done(null)
        });
        const ok = () => {
            connection.sequenceId = 1;
            connection.writeOk({ affectedRows: 0, serverStatus: 2 });
        };
        // the check connection changes the user before its status query, and a connection of
        // getConnection() is reset when it goes back
        connection.on('packet', (_packet: any, known: boolean, code: number) => {
            if (!known && (code === COM_CHANGE_USER || code === COM_RESET_CONNECTION)) ok();
        });
        connection.on('query', (sql: string) => {
            connection.sequenceId = 1;
            if (sql.startsWith('SHOW')) {
                connection.writeTextResult(STATUS, [column('Variable_name'), column('Value')]);
                return;
            }
            if (sql === PROBE) {
                connection.writeTextResult([PROBE_ROW], Object.keys(PROBE_ROW).map(name =>
                    column(name)));
                return;
            }
            got.push(sql);
            if (sql === 'SELECT d') {
                connection.writeTextResult([{ d: NODE_DATETIME }], [column('d', DATETIME)]);
            } else {
                ok();
            }
        });
        connection.on('quit', () => connection.close());
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            resolve({ port: (server._server.address() as AddressInfo).port, got });
        });
    });
};

// The text of D in the timezone of the process, as mysql2's 'local' writes it
const pad = (n: number) => String(n).padStart(2, '0');
const LOCAL_TEXT = `${D.getFullYear()}-${pad(D.getMonth() + 1)}-${pad(D.getDate())} ` +
    `${pad(D.getHours())}:${pad(D.getMinutes())}:${pad(D.getSeconds())}.000`;
// The moment NODE_DATETIME is in the timezone of the process
const LOCAL_READ = new Date(2026, 0, 1, 0, 0, 0).toISOString();

// [the setting, what the text gets for D, what NODE_DATETIME reads back as]
const CASES: [string | undefined, string, string][] = [
    ['+02:00', '2026-01-01 02:00:00.000', '2025-12-31T22:00:00.000Z'],
    ['Z', '2026-01-01 00:00:00.000', '2026-01-01T00:00:00.000Z'],
    ['-05:30', '2025-12-31 18:30:00.000', '2026-01-01T05:30:00.000Z'],
    // mysql2's 'local', as before the setting
    [undefined, LOCAL_TEXT, LOCAL_READ]
];

describe.each(CASES)('a cluster with timezone %j', (zone, text, read) => {
    let cluster: any;
    let node: { port: number, got: string[] };
    let poolOptions: any[];
    let connectionOptions: any[];

    beforeEach(async () => {
        node = await listen();
        const createPool = jest.spyOn(mysql, 'createPool');
        const createConnection = jest.spyOn(mysql, 'createConnection');
        // no flags: the pool logs in once to read the version. A healthCheck block: the
        // checks have a connection of their own
        const defaults = {
            ...(zone === undefined ? {} : { timezone: zone }),
            healthCheck: { interval: LONG, passive: false }
        };
        cluster = createPoolCluster({
            ...base(defaults, { port: node.port }),
            useClusterHashing: false,
            logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        });
        await cluster.connect();
        const [result] = await cluster.ready;
        expect(result.ok).toBe(true);
        poolOptions = createPool.mock.calls.map(call => call[0]);
        connectionOptions = createConnection.mock.calls.map(call => call[0]);
    });

    afterEach(async () => {
        await cluster?.disconnect();
    });

    it('every connection gets it: the pool, the version login and the check', () => {
        expect(poolOptions).toHaveLength(1);
        // the login that reads the version, then the check connection
        expect(connectionOptions).toHaveLength(2);
        for (const options of [...poolOptions, ...connectionOptions]) {
            if (zone === undefined) expect('timezone' in options).toBe(false);
            else expect(options.timezone).toBe(zone);
        }
    });

    it('a connection of getConnection() has it', async () => {
        const { connection } = await cluster.getConnection();
        try {
            expect(connection.config.timezone).toBe(zone ?? 'local');
        } finally {
            connection.release();
        }
    });

    it('query() writes a Date of the values in it, in every kind of values', async () => {
        await cluster.query('INSERT INTO t VALUES (?)', [D]);
        await cluster.query('INSERT INTO t VALUES (:d)', { d: D });
        await cluster.query('UPDATE t SET ?', [{ d: D }]);
        await cluster.query('SELECT 1 FROM t WHERE d IN (?)', [[D, D]]);

        expect(node.got).toEqual([
            `INSERT INTO t VALUES ('${text}')`,
            `INSERT INTO t VALUES ('${text}')`,
            `UPDATE t SET \`d\` = '${text}'`,
            `SELECT 1 FROM t WHERE d IN ('${text}', '${text}')`
        ]);
    });

    it('a DATETIME the node sends reads back in it', async () => {
        const rows = await cluster.query('SELECT d');

        expect(rows[0].d).toBeInstanceOf(Date);
        expect(rows[0].d.toISOString()).toBe(read);
    });
});

// A Redis client of the app: createPoolCluster looks at the name of its constructor. It is
// ready at once and keeps what it is given in a Map
class Redis {
    entries = new Map<string, string>();
    on(event: string, listener: () => void) {
        if (event === 'ready') listener();
    }
    async get(key: string): Promise<string | null> {
        return this.entries.get(key) ?? null;
    }
    async set(key: string, value: string): Promise<string> {
        this.entries.set(key, value);
        return 'OK';
    }
    disconnect() {
        return undefined;
    }
}

// The rows of a query are cached with each DATETIME as the Date the timezone of the cluster read
// (#196): a cluster in another timezone, with the same name and so the same keys before, does
// not get them. Each cluster has the same name, and one client of the app holds every entry
describe('the Redis cache of a cluster with a timezone', () => {
    const redis = new Redis();
    const made: any[] = [];
    afterAll(async () => {
        for (const cluster of made) await cluster.disconnect();
    });

    const connected = async (zone: string | undefined) => {
        const node = await listen();
        // redisFactor: an entry stays fresh for 1000 times the time its query took, so it is
        // still fresh for every call of the row
        const cluster: any = createPoolCluster({
            ...base({
                ...(zone === undefined ? {} : { timezone: zone }),
                healthCheck: { interval: LONG, passive: false },
                redisFactor: 1000
            }, { port: node.port }),
            useClusterHashing: false,
            redis: { enabled: true },
            redisInstant: redis,
            logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        });
        made.push(cluster);
        await cluster.connect();
        await cluster.ready;
        return { cluster, node };
    };
    // run with the pool replaced by one no check finds valid, so query() serves stale data.
    // The real one comes back after, for disconnect()
    const withNoValidPool = async <T>(cluster: any, run: () => Promise<T>): Promise<T> => {
        const real = cluster.pools.splice(0, cluster.pools.length,
            { id: 1, status: { isValid: false, loadScore: 0 }, query: jest.fn() });
        try {
            return await run();
        } finally {
            cluster.pools.splice(0, cluster.pools.length, ...real);
        }
    };
    // the instant of the DATETIME: a Date from the node, its JSON string from Redis
    const cached = async (cluster: any) => {
        const rows = await cluster.query('SELECT d', undefined, { redis: true });
        return rows[0].d instanceof Date ? rows[0].d.toISOString() : rows[0].d;
    };

    it('serves a cluster in that timezone, fresh and stale, and no cluster in another', async () => {
        const plus2 = await connected('+02:00');
        expect(await cached(plus2.cluster)).toBe('2025-12-31T22:00:00.000Z');
        expect(await cached(plus2.cluster)).toBe('2025-12-31T22:00:00.000Z');
        // the second came from Redis
        expect(plus2.node.got).toEqual(['SELECT d']);
        expect(redis.entries.size).toBe(1);

        // a cluster without one, as the app was before it set one, asks its node
        const local = await connected(undefined);
        expect(await cached(local.cluster)).toBe(LOCAL_READ);
        expect(local.node.got).toEqual(['SELECT d']);
        // a cluster in another timezone too
        const minus5 = await connected('-05:30');
        expect(await cached(minus5.cluster)).toBe('2026-01-01T05:30:00.000Z');
        expect(minus5.node.got).toEqual(['SELECT d']);
        expect(redis.entries.size).toBe(3);

        // with no valid pool, each gets the stale data of its own timezone
        for (const [cluster, read] of [
            [plus2.cluster, '2025-12-31T22:00:00.000Z'], [local.cluster, LOCAL_READ],
            [minus5.cluster, '2026-01-01T05:30:00.000Z']
        ]) {
            expect(await withNoValidPool(cluster, () => cached(cluster))).toBe(read);
        }
    });

    it('keys a cluster without one by the text alone, as before', () => {
        expect(cacheKey('SELECT d')).toBe('SELECT d');
        expect(cacheKey('SELECT d', undefined)).toBe('SELECT d');
        expect(new Set(['Z', '+02:00', '-05:30', 'local'].map(zone => cacheKey('SELECT d', zone))).size)
            .toBe(4);
        expect(cacheKey('SELECT d', 'Z')).not.toBe('SELECT d');
    });

    it('keys a timezone with a database apart from each of them alone (#206)', () => {
        const keys = [[], ['Z'], [undefined, 'a'], ['Z', 'a'], ['Z', 'b']]
            .map(([zone, database]) => cacheKey('SELECT d', zone, database));

        expect(new Set(keys).size).toBe(5);
        expect(cacheKey('SELECT d', undefined, '')).toBe('SELECT d');
    });
});
