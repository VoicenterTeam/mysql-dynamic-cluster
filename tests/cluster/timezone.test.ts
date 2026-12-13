import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';
import { Settings } from '../../src/utils/Settings';

// The timezone setting (#196). The first part is the settings schema. The second is the
// cluster of createPoolCluster with the real mysql2 against mysql2's own server class on the
// loopback interface: the options every connection gets, the text query() sends with a Date
// in its values, and the Date a DATETIME column reads back as. The offsets are not the one of
// the process, whatever it is, so each row tells the setting from mysql2's 'local'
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
    it.each(['local', 'Z', '+02:00', '-05:30', ' 02:00'])('takes %j and gives it to every host', zone => {
        const settings = base({ timezone: zone });
        settings.hosts.push({ host: '127.0.0.2' });

        const hosts = Settings.mixSettings(settings).hosts;

        expect(hosts.map(host => host.timezone)).toEqual([zone, zone]);
    });

    it('left out, no host has one', () => {
        expect('timezone' in Settings.mixSettings(base()).hosts[0]).toBe(false);
    });

    it('set to undefined is the same as left out', () => {
        expect(Settings.mixSettings(base({ timezone: undefined })).hosts[0].timezone)
            .toBeUndefined();
    });

    // the ones mysql2 takes with a warning only, and then sends and reads Dates in UTC
    it.each(['UTC', 'z', 'Asia/Jerusalem', '+2:00', '02:00', '+0200', '+02:00 ', 'local ', ''])(
        'refuses %j', zone => {
            expect(() => Settings.mixSettings(base({ timezone: zone }))).toThrow(
                "Invalid timezone: expected 'local', 'Z', '+HH:MM' or '-HH:MM'\n" +
                '  → at defaultPoolSettings.timezone'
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
// every statement of the app: not SHOW, nor the DO 0 that reads the sql_mode of a session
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
            if (sql !== 'DO 0') got.push(sql);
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
