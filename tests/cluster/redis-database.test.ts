import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';

// The Redis cache and the database of a query (#206): the same text on two databases gives two
// results, so each database has an entry of its own. The cluster of createPoolCluster with the
// real mysql2 against mysql2's own server class on the loopback interface, and a Redis client
// of the app that keeps its entries in a Map
jest.setTimeout(20000);

const LONG = 600000;
const COM_CHANGE_USER = 0x11;
const COM_RESET_CONNECTION = 0x1f;
// answered with the database the session is on
const ASK = 'SELECT name FROM t';

const closers: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    jest.restoreAllMocks();
});

// mysql2's server class does not count the packets of a client command and says so on stderr.
// Only that line is dropped
const consoleError = console.error;
beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        if (!String(args[0]).includes('got packets out of order')) consoleError(...args);
    });
});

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

// A node that keeps the database of each session, from the login and from USE, and answers ASK
// with it. `ran` has the database of each ASK it got
const listen = (): Promise<{ port: number, ran: string[] }> => {
    const server: any = (mysql as any).createServer();
    const connections: any[] = [];
    const ran: string[] = [];
    closers.push(() => {
        connections.forEach(connection => connection.stream.destroy());
        server.close();
    });
    server.on('connection', (connection: any) => {
        connections.push(connection);
        let database = '';
        connection.on('error', () => undefined);
        connection.serverHandshake({
            protocolVersion: 10,
            serverVersion: '8.0.36',
            connectionId: connections.length,
            statusFlags: 2,
            characterSet: 8,
            capabilityFlags: 0x00ffffff,
            authCallback: (params: any, done: (err: null) => void) => {
                database = params.database || '';
                done(null);
            }
        });
        const ok = () => {
            connection.sequenceId = 1;
            connection.writeOk({ affectedRows: 0, serverStatus: 2 });
        };
        connection.on('packet', (_packet: any, known: boolean, code: number) => {
            if (!known && (code === COM_CHANGE_USER || code === COM_RESET_CONNECTION)) ok();
        });
        connection.on('query', (sql: string) => {
            connection.sequenceId = 1;
            if (sql.startsWith('SHOW')) {
                connection.writeTextResult(STATUS, [column('Variable_name'), column('Value')]);
            } else if (sql === ASK) {
                ran.push(database);
                connection.writeTextResult([{ name: 'row of ' + database }], [column('name')]);
            } else {
                if (sql.startsWith('USE ')) database = sql.slice(5, -1);
                ok();
            }
        });
        connection.on('quit', () => connection.close());
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            resolve({ port: (server._server.address() as AddressInfo).port, ran });
        });
    });
};

// A Redis client of the app: createPoolCluster looks at the name of its constructor. It is
// ready at once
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

// A cluster with one host per entry of `databases`, each with that database of its own, none
// for undefined. `fallback` is the one of the default pool settings. Every cluster has the same
// name, so clusters with one client share their entries when their keys are the same
const clusterOf = async (
    databases: (string | undefined)[], fallback?: string, redis = new Redis()
) => {
    const nodes = await Promise.all(databases.map(() => listen()));
    const cluster: any = createPoolCluster({
        clusterName: 'cached',
        hosts: nodes.map((node, index) => ({
            host: '127.0.0.1', port: node.port, id: index + 1,
            ...(databases[index] === undefined ? {} : { database: databases[index] })
        })),
        defaultPoolSettings: {
            user: 'u', password: 'p', ...(fallback === undefined ? {} : { database: fallback }),
            connectionLimit: 1, healthCheck: { interval: LONG, passive: false },
            // an entry stays fresh for this many times the time its query took: for the whole row
            redisFactor: 100000
        },
        useClusterHashing: false,
        redis: { enabled: true },
        redisInstant: redis,
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    } as any);
    closers.push(() => cluster.disconnect());
    await cluster.connect();
    await cluster.ready;
    return { cluster, nodes, redis };
};
const ask = async (cluster: any, database?: string): Promise<string> => {
    const rows = await cluster.query(ASK, undefined, database === undefined ? {} : { database });
    return rows[0].name;
};
// With no pool a check finds valid, query() serves stale data
const noValidPool = (cluster: any) => {
    const real = cluster.pools.splice(0, cluster.pools.length,
        { id: 1, status: { isValid: false, loadScore: 0 }, query: jest.fn() });
    closers.push(() => cluster.pools.splice(0, cluster.pools.length, ...real));
};

describe('the Redis cache and the database of a query', () => {
    it('the same text on two databases: each gets its own rows, and then its own entry',
        async () => {
            const { cluster, nodes: [node] } = await clusterOf([undefined], 'd');

            expect(await ask(cluster, 'a')).toBe('row of a');
            expect(await ask(cluster, 'b')).toBe('row of b');
            expect(await ask(cluster)).toBe('row of d');
            expect([await ask(cluster, 'a'), await ask(cluster, 'b'), await ask(cluster)])
                .toEqual(['row of a', 'row of b', 'row of d']);

            // the second round came from Redis
            expect(node.ran).toEqual(['a', 'b', 'd']);
        });

    // an empty option counts as none, when the result is written too
    it('an empty option, none and the database of the pool share one entry', async () => {
        const { cluster, nodes: [node] } = await clusterOf([undefined], 'd');

        expect([await ask(cluster, ''), await ask(cluster), await ask(cluster, 'd')])
            .toEqual(['row of d', 'row of d', 'row of d']);

        expect(node.ran).toEqual(['d']);
    });

    it('with no valid pool the stale rows are of the same database, or it rejects', async () => {
        const { cluster } = await clusterOf([undefined], 'd');
        await ask(cluster, 'a');
        await ask(cluster);
        noValidPool(cluster);

        expect([await ask(cluster, 'a'), await ask(cluster)]).toEqual(['row of a', 'row of d']);
        await expect(ask(cluster, 'b')).rejects.toMatchObject({ code: 'MDC_NO_NODE_AVAILABLE' });
    });

    it('a cluster of the same name on another database does not get the rows of before',
        async () => {
            const { cluster: before, redis } = await clusterOf([undefined], 'd');
            await ask(before);

            const { cluster: after } = await clusterOf([undefined], 'e', redis);

            expect(await ask(after)).toBe('row of e');
        });

    it('hosts that each set the same database: a query with none is cached', async () => {
        const { cluster, nodes } = await clusterOf(['h', 'h']);

        expect([await ask(cluster), await ask(cluster), await ask(cluster, 'h')])
            .toEqual(['row of h', 'row of h', 'row of h']);

        expect(nodes.flatMap(node => node.ran)).toEqual(['h']);
    });

    // the node with the lower score is asked first
    const askFirst = (cluster: any) => {
        const scores: jest.SpyInstance[] = cluster.pools
            .map((pool: any) => jest.spyOn(pool.status, 'loadScore', 'get'));
        return (index: number) => scores.forEach((score, at) =>
            score.mockReturnValue(at === index ? 0 : 1));
    };

    it('hosts on two databases: a query with none does not serve the rows of one host for ' +
        'another', async () => {
        const { cluster, nodes: [one, two] } = await clusterOf(['h1', 'h2']);
        const first = askFirst(cluster);

        first(0);
        expect(await ask(cluster)).toBe('row of h1');
        first(1);
        expect(await ask(cluster)).toBe('row of h2');
        // then each from the entry of the host that would be asked first
        expect(await ask(cluster)).toBe('row of h2');
        first(0);
        expect(await ask(cluster)).toBe('row of h1');
        expect([await ask(cluster, 'h1'), await ask(cluster, 'h2')])
            .toEqual(['row of h1', 'row of h2']);
        expect([one.ran, two.ran]).toEqual([['h1'], ['h2']]);
    });

    // the first host refuses the query, so it runs on the second, which writes the entry
    it('hosts on two databases: after a retry the entry is of the host that answered', async () => {
        const { cluster, nodes: [one, two] } = await clusterOf(['h1', 'h2']);
        const first = askFirst(cluster);
        const refused = jest.spyOn(cluster.pools[0], 'query').mockRejectedValueOnce(
            Object.assign(new Error('refused'), { errno: 1047, code: 'ER_UNKNOWN_COM_ERROR' }));

        first(0);
        expect(await ask(cluster)).toBe('row of h2');
        expect(refused).toHaveBeenCalledTimes(1);
        expect(await ask(cluster)).toBe('row of h1');
        expect([one.ran, two.ran]).toEqual([['h1'], ['h2']]);
    });

    it('one host with no database and one with: the same', async () => {
        const { cluster, nodes: [one, two] } = await clusterOf(['', 'h2']);
        const first = askFirst(cluster);

        first(0);
        expect(await ask(cluster)).toBe('row of ');
        first(1);
        expect(await ask(cluster)).toBe('row of h2');
        expect([one.ran, two.ran]).toEqual([[''], ['h2']]);
    });

    // no node to ask, so no telling whose rows a query with none would get
    it.each([['', 'h2'], ['h1', 'h2']])('hosts on %j and %j with no valid pool: stale rows for ' +
        'the option, none without it', async (one, two) => {
        const { cluster } = await clusterOf([one, two]);
        askFirst(cluster)(0);
        await ask(cluster);
        await ask(cluster, 'h2');
        noValidPool(cluster);

        expect(await ask(cluster, 'h2')).toBe('row of h2');
        await expect(ask(cluster)).rejects.toMatchObject({ code: 'MDC_NO_NODE_AVAILABLE' });
    });

    it('no database at all: the key is the one of before, the text alone', async () => {
        const { cluster, redis, nodes: [node] } = await clusterOf([undefined]);

        await ask(cluster);
        await ask(cluster);

        expect(node.ran).toEqual(['']);
        // the md5 of the text, under the name of the cluster and the default prefix
        const { createHash } = jest.requireActual('crypto');
        expect([...redis.entries.keys()])
            .toEqual(['cached_mdc:' + createHash('md5').update(ASK).digest('base64')]);
    });
});
