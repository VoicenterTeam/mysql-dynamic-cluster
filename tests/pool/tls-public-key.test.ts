import mysql from 'mysql2';
import { generateKeyPairSync } from 'crypto';
import { EventEmitter } from 'events';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';
import { Pool } from '../../src/pool/Pool';
import { Settings } from '../../src/utils/Settings';

// The pool settings ssl, serverPublicKey and allowPublicKeyRetrieval. mysql2 3.26 and later
// no longer ask a server for its RSA public key over a connection without TLS, unless
// allowPublicKeyRetrieval is true. The package sets it true by default, so logins work as on
// mysql2 3.24. The first part is the settings schema, the second the options mysql2 gets for
// every connection the package opens
jest.setTimeout(20000);

const LONG = 600000;
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const DER = publicKey.export({ type: 'spki', format: 'der' });

const base = (defaults: object = {}, ...hosts: object[]): any => ({
    clusterName: 'keys',
    hosts: (hosts.length ? hosts : [{}]).map((host, index) => ({
        host: '127.0.0.' + (index + 1), ...host
    })),
    defaultPoolSettings: { user: 'u', password: 'p', database: 'd', ...defaults }
});
// the hosts of these settings after the schema and the mix
const mixed = (defaults: object = {}, ...hosts: object[]): any[] =>
    Settings.mixSettings(base(defaults, ...hosts)).hosts;

describe('the settings schema', () => {
    it('gives every host allowPublicKeyRetrieval true, and no ssl or serverPublicKey', () => {
        const hosts = mixed({}, {}, {});

        expect(hosts.map(host => host.allowPublicKeyRetrieval)).toEqual([true, true]);
        expect(hosts.some(host => 'ssl' in host || 'serverPublicKey' in host)).toBe(false);
    });

    it('takes allowPublicKeyRetrieval false', () => {
        expect(mixed({ allowPublicKeyRetrieval: false })[0].allowPublicKeyRetrieval).toBe(false);
    });

    it.each([
        ['an object of TLS options', { ca: PEM, rejectUnauthorized: false }],
        ['every TLS option mysql2 reads', {
            pfx: [Buffer.from('x'), { buf: 'y', passphrase: 'z' }], key: [PEM], passphrase: 's',
            cert: Buffer.from(PEM), ca: [PEM, PEM], crl: [Buffer.from('c')], ciphers: 'HIGH',
            ecdhCurve: 'P-256', sigalgs: 'RSA-PSS+SHA256', secureOptions: 0,
            rejectUnauthorized: true, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3',
            verifyIdentity: true
        }],
        ['an empty object: TLS with the CAs of Node', {}],
        ["mysql2's profile", 'Amazon RDS']
    ])('takes ssl as %s', (_what, ssl) => {
        expect(mixed({ ssl })[0].ssl).toEqual(ssl);
    });

    it.each([
        ['PEM text', PEM],
        ['a Buffer', DER],
        ['a KeyObject', publicKey],
        ['{ key, padding }', { key: PEM, padding: 4 }],
        ['{ key } with a KeyObject', { key: publicKey }]
    ])('takes serverPublicKey as %s', (_what, key) => {
        expect(mixed({ serverPublicKey: key })[0].serverPublicKey).toBe(key);
    });

    it('a host overrides each of them, and the other hosts keep the defaults', () => {
        const defaults = { ssl: { ca: 'default' }, serverPublicKey: 'default key' };
        const own = { ssl: { ca: 'own' }, serverPublicKey: PEM, allowPublicKeyRetrieval: false };

        const [first, second] = mixed(defaults, own, {});

        expect(first).toMatchObject(own);
        expect(second).toMatchObject({ ...defaults, allowPublicKeyRetrieval: true });
    });

    // mysql2 reads a falsy ssl as no TLS
    it('a host turns a default ssl off with ssl: false, and the other hosts keep it', () => {
        const [first, second] = mixed({ ssl: { ca: 'default' } }, { ssl: false }, {});

        expect(first.ssl).toBe(false);
        expect(second.ssl).toEqual({ ca: 'default' });
    });

    it('a host with them set to undefined keeps the defaults', () => {
        const defaults = { ssl: { ca: 'default' }, serverPublicKey: PEM };
        const own = {
            ssl: undefined, serverPublicKey: undefined, allowPublicKeyRetrieval: undefined
        };

        expect(mixed(defaults, own)[0])
            .toMatchObject({ ...defaults, allowPublicKeyRetrieval: true });
    });

    // mysql2 writes rejectUnauthorized into the ssl object it gets
    it('gives each host an ssl object of its own', () => {
        const ssl = { ca: PEM };

        const [first, second] = mixed({ ssl }, {}, {});
        // what mysql2 does with the options of the pool of the first host
        new (mysql as any).ConnectionConfig({ ssl: first.ssl });

        expect(first.ssl).not.toBe(ssl);
        expect(first.ssl).not.toBe(second.ssl);
        expect(first.ssl).toEqual({ ca: PEM, rejectUnauthorized: true });
        expect(second.ssl).toEqual({ ca: PEM });
        expect(ssl).toEqual({ ca: PEM });
    });

    it.each([
        ['allowPublicKeyRetrieval as a string', { allowPublicKeyRetrieval: 'true' },
            /expected boolean, received string\n {2}→ at defaultPoolSettings\.allowPublicKey/],
        ['ssl true', { ssl: true }, "Invalid ssl: expected an object of TLS options or the " +
            "name of a profile of mysql2\n  → at defaultPoolSettings.ssl"],
        ['ssl null', { ssl: null }, '→ at defaultPoolSettings.ssl'],
        ['a profile mysql2 does not know', { ssl: 'TLS' }, "Invalid ssl: the one profile " +
            "mysql2 knows is 'Amazon RDS'\n  → at defaultPoolSettings.ssl"],
        ['an option mysql2 does not read', { ssl: { servername: 'db' } },
            'Unrecognized key: "servername"\n  → at defaultPoolSettings.ssl'],
        ['a CA that is a number', { ssl: { ca: 5 } }, 'Invalid input: expected a string, a ' +
            'Buffer, or an array of strings or of Buffers\n  → at defaultPoolSettings.ssl.ca'],
        ['a CA list with a number in it', { ssl: { ca: [PEM, 5] } },
            '→ at defaultPoolSettings.ssl.ca'],
        // mysql2 types a list of strings or a list of Buffers
        ['a CA list of a string and a Buffer', { ssl: { ca: [PEM, Buffer.from(PEM)] } },
            '→ at defaultPoolSettings.ssl.ca'],
        ['rejectUnauthorized as a string', { ssl: { rejectUnauthorized: 'false' } },
            'Invalid input: expected boolean\n  → at defaultPoolSettings.ssl.rejectUnauthorized'],
        ['secureOptions as a string', { ssl: { secureOptions: '1' } },
            'Invalid input: expected number\n  → at defaultPoolSettings.ssl.secureOptions'],
        ['minVersion as a number', { ssl: { minVersion: 1.2 } },
            'Invalid input: expected string\n  → at defaultPoolSettings.ssl.minVersion'],
        ['serverPublicKey as a number', { serverPublicKey: 5 }, 'Invalid serverPublicKey: ' +
            'expected the PEM text of the key as a string or a Buffer, a KeyObject, or ' +
            '{ key, padding }\n  → at defaultPoolSettings.serverPublicKey'],
        ['serverPublicKey as { key } with a number', { serverPublicKey: { key: 5 } },
            '→ at defaultPoolSettings.serverPublicKey'],
        ['serverPublicKey with a key of another name', { serverPublicKey: { pem: PEM } },
            '→ at defaultPoolSettings.serverPublicKey']
    ])('refuses %s, by its path', (_what, defaults, message) => {
        expect(() => mixed(defaults)).toThrow(message);
    });

    it('refuses them on a host too, by the path of the host', () => {
        expect(() => mixed({}, { ssl: true, allowPublicKeyRetrieval: 1 })).toThrow(
            /at hosts\[0\]\.ssl[\s\S]*at hosts\[0\]\.allowPublicKeyRetrieval/);
    });

    it('refuses them in createPoolCluster', () => {
        expect(() => createPoolCluster(base({ ssl: 'TLS' }))).toThrow('Invalid ssl');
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

const column = (name: string) => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: '',
    characterSet: 33, columnLength: 384, columnType: 253, flags: 0, decimals: 0
});
// what the health check of a pool wants to see from a node
const STATUS = [
    { Variable_name: 'wsrep_ready', Value: 'ON' },
    { Variable_name: 'wsrep_local_state_comment', Value: 'Synced' },
    { Variable_name: 'Threads_running', Value: '1' },
    { Variable_name: 'Connections', Value: '1' },
    { Variable_name: 'wsrep_local_recv_queue_avg', Value: '0' }
];
const COM_CHANGE_USER = 0x11;

// A node that takes every login. It answers SHOW with the status rows, a change of user and
// any other statement with an OK, and writes down every statement that is not SHOW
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
        // the check connection changes the user before its status query
        connection.on('packet', (_packet: any, known: boolean, code: number) => {
            if (!known && code === COM_CHANGE_USER) ok();
        });
        connection.on('query', (sql: string) => {
            connection.sequenceId = 1;
            if (sql.startsWith('SHOW')) {
                const columns = [column('Variable_name'), column('Value')];
                return connection.writeTextResult(STATUS, columns);
            }
            got.push(sql);
            ok();
        });
        connection.on('quit', () => connection.close());
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            resolve({ port: (server._server.address() as AddressInfo).port, got });
        });
    });
};

// The real mysql2 against its own server class on loopback: the pool, the login that reads
// the version (no flags), the check connection (a healthCheck block) and the connection of a
// KILL QUERY of killOnAbort (#219). ssl is left out: this server speaks no TLS
describe.each([
    ['the defaults', {}, { allowPublicKeyRetrieval: true }],
    ['allowPublicKeyRetrieval false and a serverPublicKey', {
        allowPublicKeyRetrieval: false, serverPublicKey: PEM
    }, { allowPublicKeyRetrieval: false, serverPublicKey: PEM }],
    ['a KeyObject on the host', { hostKey: publicKey },
        { allowPublicKeyRetrieval: true, serverPublicKey: publicKey }]
])('every connection of a cluster with %s', (_what, given: any, expected: any) => {
    let cluster: any;
    let node: { port: number, got: string[] };
    let options: any[];

    beforeEach(async () => {
        node = await listen();
        const createPool = jest.spyOn(mysql, 'createPool');
        const createConnection = jest.spyOn(mysql, 'createConnection');
        const { hostKey, ...defaults } = given;
        cluster = createPoolCluster({
            ...base({ ...defaults, healthCheck: { interval: LONG, passive: false } }, {
                port: node.port, ...(hostKey ? { serverPublicKey: hostKey } : {})
            }),
            useClusterHashing: false,
            logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        });
        await cluster.connect();
        const [result] = await cluster.ready;
        expect(result.ok).toBe(true);
        const killed = await cluster.pools[0]._killQuery(7, 2000);
        expect(killed).toBe('killed');
        options = [...createPool.mock.calls, ...createConnection.mock.calls].map(call => call[0]);
    });

    afterEach(async () => {
        await cluster?.disconnect();
    });

    it('gets them: the pool, the version login, the check and the kill', () => {
        expect(options).toHaveLength(4);
        expect(node.got).toContain('KILL QUERY 7');
        for (const option of options) {
            expect(option).toMatchObject(expected);
            expect('ssl' in option).toBe(false);
            if (!('serverPublicKey' in expected)) expect('serverPublicKey' in option).toBe(false);
        }
    });

    it('a connection of getConnection() has them', async () => {
        const { connection } = await cluster.getConnection();
        try {
            expect(connection.config.allowPublicKeyRetrieval)
                .toBe(expected.allowPublicKeyRetrieval);
            expect(connection.config.serverPublicKey).toBe(expected.serverPublicKey);
        } finally {
            connection.destroy();
        }
    });
});

// ssl over mysql2's spies: createPool stops connect() there, and the kill connection
// answers its KILL at once
describe('ssl reaches mysql2', () => {
    const ssl = { ca: PEM, rejectUnauthorized: false };

    it.each([
        ['defaultPoolSettings', { ssl }, {}],
        ['a host', {}, { ssl }]
    ])('from %s: createPool and the kill connection get it', async (_where, defaults, host) => {
        const [settings] = mixed({ ...defaults, flags: [] }, host);
        const createPool = jest.spyOn(mysql, 'createPool').mockImplementation(() => {
            throw new Error('createPool reached');
        });
        const createConnection = jest.spyOn(mysql, 'createConnection').mockImplementation(() => {
            const connection: any = new EventEmitter();
            connection.query = (_options: object, done: (error: null) => void) => done(null);
            connection.end = jest.fn();
            connection.destroy = jest.fn();
            return connection;
        });
        const pool = new Pool({ id: 1, ...settings }, 'keys');

        await expect(pool.connect()).rejects.toThrow('createPool reached');
        expect(await (pool as any)._killQuery(7, 2000)).toBe('killed');

        const [poolOptions] = createPool.mock.calls[0] as any[];
        const [killOptions] = createConnection.mock.calls[0] as any[];
        for (const option of [poolOptions, killOptions]) {
            expect(option.ssl).toEqual(ssl);
            expect(option.allowPublicKeyRetrieval).toBe(true);
        }
    });
});

// A host that turned a default ssl off: its connections get no ssl key at all
it('a host with ssl: false under a default ssl: createPool and the kill connection get no ssl',
    async () => {
        const [settings] = mixed({ ssl: { ca: PEM }, flags: [] }, { ssl: false });
        const createPool = jest.spyOn(mysql, 'createPool').mockImplementation(() => {
            throw new Error('createPool reached');
        });
        const createConnection = jest.spyOn(mysql, 'createConnection').mockImplementation(() => {
            const connection: any = new EventEmitter();
            connection.query = (_options: object, done: (error: null) => void) => done(null);
            connection.end = jest.fn();
            connection.destroy = jest.fn();
            return connection;
        });
        const pool = new Pool({ id: 1, ...settings }, 'keys');

        await expect(pool.connect()).rejects.toThrow('createPool reached');
        expect(await (pool as any)._killQuery(7, 2000)).toBe('killed');

        const [poolOptions] = createPool.mock.calls[0] as any[];
        const [killOptions] = createConnection.mock.calls[0] as any[];
        for (const option of [poolOptions, killOptions]) {
            expect('ssl' in option).toBe(false);
            expect(option.allowPublicKeyRetrieval).toBe(true);
        }
    });

// A Pool built without the settings schema, as some apps and tests do, still lets mysql2
// ask for the key, as mysql2 3.24 did
it('a Pool without the schema gives mysql2 allowPublicKeyRetrieval true', async () => {
    const createPool = jest.spyOn(mysql, 'createPool').mockImplementation(() => {
        throw new Error('createPool reached');
    });
    const [settings] = mixed({ flags: [] });
    delete settings.allowPublicKeyRetrieval;
    const pool = new Pool({ id: 1, ...settings }, 'keys');

    await expect(pool.connect()).rejects.toThrow('createPool reached');

    expect((createPool.mock.calls[0] as any[])[0].allowPublicKeyRetrieval).toBe(true);
});
