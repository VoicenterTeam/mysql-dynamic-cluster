import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';

// disconnect() while a reset is out on a connection of the pool, and an error no command
// waits for, with the cluster of createPoolCluster and the real mysql2 against mysql2's own
// server class on the loopback interface (#193). When a reset is answered, mysql2 forgets
// the prepared statements of the connection and closes each one. A close has no callback:
// on a connection that end() closed already, each one is an 'error' event, and mysql2 gives
// a connection of its pool one listener for a single 'error' only. So the second statement
// threw inside the socket's data handler, an uncaughtException. The fake server writes down
// every command of the app: a text statement as it is, 'prepare <sql>', 'execute',
// 'reset', 'close <statement id>' and 'quit'
const COM_CHANGE_USER = 0x11;
const COM_STMT_CLOSE = 0x19;
const COM_RESET_CONNECTION = 0x1f;
const AUTOCOMMIT = 2;
const LONG = 600000;
// resetTimeout of the pools here
const RESET = 1000;
// how long the node takes to answer a reset, in the mode 'is slow to answer the reset'
const SLOW = 100;
// A timer or a socket can fire a few ms early by the clock of the test, so a lower bound
// leaves 10 ms. An upper bound is the least time of the slower path it rules out
const AT_LEAST = (ms: number) => ms - 10;

// loopback only: a hang here is a bug, not a slow network
jest.setTimeout(20000);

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

const column = (name: string) => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: '',
    characterSet: 33, columnLength: 384, columnType: 253, flags: 0, decimals: 0
});
// what the health check of a pool wants to see from a node
const status = [
    { Variable_name: 'wsrep_ready', Value: 'ON' },
    { Variable_name: 'wsrep_local_state_comment', Value: 'Synced' },
    { Variable_name: 'Threads_running', Value: '1' },
    { Variable_name: 'Connections', Value: '1' },
    { Variable_name: 'wsrep_local_recv_queue_avg', Value: '0' }
];

// two texts with bound values: mysql2 keeps a prepared statement for each on the connection
const FIRST = 'UPDATE t SET a = ?';
const SECOND = 'UPDATE t SET b = ?';
// answered with a deadlock: the connection is dirty and is reset at its release
const FAIL = 'UPDATE t SET c = 1';
// answered with OK
const OTHER = 'UPDATE t SET d = 1';

// The reply to a prepare: the id of the statement, no columns and no parameters. mysql2 sends
// the values it was given, whatever count of parameters the reply says. In the shape
// writePacket() of mysql2's server class takes
const prepareOk = (statementId: number) => {
    // the header of 4 bytes, then 0, the id, and zeros for columns, parameters and warnings
    const buffer = Buffer.alloc(16);
    buffer.writeUInt32LE(statementId, 5);
    return {
        buffer,
        length: () => buffer.length,
        writeHeader: (sequenceId: number) => {
            buffer.writeUIntLE(buffer.length - 4, 0, 3);
            buffer[3] = sequenceId;
        }
    };
};

// What a node does with a reset from the moment a test says so. Until then it answers at once
type Mode = 'answers' | 'is slow to answer the reset' | 'ignores the reset';

interface INode {
    port: number,
    become: (next: Mode) => void,
    // what the connections of the pool got, in order. The check connection is left out
    app: () => string[]
}

const listen = async (): Promise<INode> => {
    const server: any = (mysql as any).createServer();
    const sockets: any[] = [];
    const got: { id: number, what: string }[] = [];
    const checks = new Set<number>();
    let statements = 0;
    let mode: Mode = 'answers';
    closers.push(() => {
        sockets.forEach(connection => connection.stream.destroy());
        server.close();
    });
    server.on('connection', (connection: any) => {
        const id = sockets.push(connection);
        const ok = () => {
            connection.sequenceId = 1;
            connection.writeOk({ serverStatus: AUTOCOMMIT });
        };
        connection.on('error', () => undefined);
        connection.serverHandshake({
            protocolVersion: 10,
            serverVersion: '8.0.36',
            connectionId: id,
            statusFlags: AUTOCOMMIT,
            characterSet: 8,
            capabilityFlags: 0x00ffffff,
            authCallback: (_params: object, done: (err: null) => void) => done(null)
        });
        connection.on('packet', (packet: any, known: boolean, code: number) => {
            if (known) return;
            // the check connection changes the user before its status query
            if (code === COM_CHANGE_USER) return ok();
            if (code === COM_STMT_CLOSE) {
                // the command, then the id of the statement. No reply: the client goes on
                packet.readInt8();
                return got.push({ id, what: 'close ' + packet.readInt32() });
            }
            if (code !== COM_RESET_CONNECTION) return;
            got.push({ id, what: 'reset' });
            if (mode === 'ignores the reset') return;
            if (mode === 'is slow to answer the reset') return setTimeout(ok, SLOW);
            ok();
        });
        const answer = (sql: string) => {
            got.push({ id, what: sql });
            connection.sequenceId = 1;
            if (sql.startsWith('SHOW GLOBAL STATUS')) {
                checks.add(id);
                const columns = [column('Variable_name'), column('Value')];
                return connection.writeTextResult(status, columns);
            }
            if (sql === FAIL) return connection.writeError({ code: 1213, message: 'Deadlock' });
            ok();
        };
        connection.on('query', answer);
        connection.on('stmt_prepare', (sql: string) => {
            if (sql.startsWith('SET ')) return answer(sql);
            got.push({ id, what: 'prepare ' + sql });
            connection.sequenceId = 1;
            connection.writePacket(prepareOk(++statements));
        });
        connection.on('stmt_execute', () => {
            got.push({ id, what: 'execute' });
            ok();
        });
        connection.on('quit', () => {
            got.push({ id, what: 'quit' });
            connection.close();
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        port: (server._server.address() as AddressInfo).port,
        become: (next: Mode) => { mode = next; },
        app: () => got.filter(entry => !checks.has(entry.id)).map(entry => entry.what)
    };
};

const clusters: any[] = [];
afterEach(() => clusters.splice(0).forEach(cluster => cluster.disconnect()));
afterEach(() => jest.restoreAllMocks());

// One node with the id 1 on the database d, its pool with one connection: the next call gets
// the connection the call before it had. The health check asks on a connection of its own,
// and no check runs after the one of connect()
const clusterOf = async (node: INode) => {
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const cluster: any = createPoolCluster({
        clusterName: 'test',
        hosts: [{ host: '127.0.0.1', port: node.port, id: 1 }],
        defaultPoolSettings: {
            user: 'u', password: 'p', database: 'd', flags: [], connectionLimit: 1,
            healthCheck: { interval: LONG, passive: false },
            idleCheckInterval: LONG, queryTimeout: 2000, resetTimeout: RESET
        },
        useClusterHashing: false,
        logs: { level: 'debug' },
        logger
    } as any);
    clusters.push(cluster);
    await cluster.connect();
    await cluster.ready;
    return { cluster, logger };
};

const until = async (done: () => boolean) => {
    for (let waited = 0; waited < 5000 && !done(); waited += 5) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};

// Two statements kept on the connection, then a call that fails and leaves it dirty. When
// that call has its answer, the reset of its release is out: disconnect() is called right
// then. Resolves with the ms disconnect() took
const disconnectDuringReset = async (cluster: any): Promise<number> => {
    await cluster.execute(FIRST, [1], { redis: false });
    await cluster.execute(SECOND, [2], { redis: false });
    return cluster.query(FAIL, undefined, { redis: false }).then(
        () => { throw new Error('the call should have failed'); },
        async () => {
            const started = Date.now();
            await cluster.disconnect();
            return Date.now() - started;
        }
    );
};

describe('disconnect() while the reset of a release is out (#193)', () => {
    const prepared = ['prepare ' + FIRST, 'execute', 'prepare ' + SECOND, 'execute', FAIL];

    it('ends the pool once the reset is answered: its statements are closed, then the logout',
        async () => {
            const node = await listen();
            const { cluster, logger } = await clusterOf(node);
            node.become('is slow to answer the reset');

            const took = await disconnectDuringReset(cluster);
            await until(() => node.app().includes('quit'));

            expect(took).toBeGreaterThanOrEqual(AT_LEAST(SLOW));
            // not held until resetTimeout
            expect(took).toBeLessThan(AT_LEAST(RESET));
            // mysql2 closes the statements it forgot at the reply, on a connection still open
            const app = node.app();
            expect(app.slice(0, 6)).toEqual([...prepared, 'reset']);
            expect(app.slice(6, 8).sort()).toEqual(['close 1', 'close 2']);
            expect(app.slice(8)).toEqual(['quit']);
            // the failed call is the only error line: end() logged no failed logout
            expect(logger.error.mock.calls.map(([message]: [string]) => message))
                .toEqual([expect.stringContaining('Deadlock')]);
        });

    it('that is never answered: the pool ends once the reset ran out of resetTimeout',
        async () => {
            const node = await listen();
            const { cluster } = await clusterOf(node);
            node.become('ignores the reset');

            const took = await disconnectDuringReset(cluster);

            expect(took).toBeGreaterThanOrEqual(AT_LEAST(RESET));
            // not held for a second resetTimeout
            expect(took).toBeLessThan(AT_LEAST(2 * RESET));
            // the reset destroyed the connection with its socket: no close, no logout
            expect(node.app()).toEqual([...prepared, 'reset']);
        });

    it('a query meanwhile fails as one to an ended pool, and is not sent', async () => {
        const node = await listen();
        const { cluster } = await clusterOf(node);
        node.become('is slow to answer the reset');

        let during: Promise<any> | undefined;
        const disconnecting = cluster.query(FAIL, undefined, { redis: false }).catch(() => {
            const closing = cluster.disconnect();
            during = cluster.query(OTHER, undefined, { redis: false }).catch((e: any) => e);
            return closing;
        });
        await disconnecting;

        expect((await during)?.message).toBe('Pool is closed.');
        await until(() => node.app().includes('quit'));
        expect(node.app()).toEqual([FAIL, 'reset', 'quit']);
    });

    it('a call that waits for the connection does not get it after the reset', async () => {
        const node = await listen();
        const { cluster } = await clusterOf(node);
        node.become('is slow to answer the reset');

        // the pool has one connection: the second call waits in the queue of mysql2
        const first = cluster.query(FAIL, undefined, { redis: false });
        const waiting = cluster.query(OTHER, undefined, { redis: false }).catch((e: any) => e);
        await first.catch(() => cluster.disconnect());

        // end() fails it, as it did when end() came before the reset ended
        expect((await waiting)?.message).toBe('Pool is closed.');
        await until(() => node.app().includes('quit'));
        expect(node.app()).toEqual([FAIL, 'reset', 'quit']);
    });

    it('with no reset out: ends the pool at once', async () => {
        const node = await listen();
        const { cluster } = await clusterOf(node);
        await cluster.execute(FIRST, [1], { redis: false });

        const started = Date.now();
        await cluster.disconnect();
        const took = Date.now() - started;
        await until(() => node.app().includes('quit'));

        // the slower path is a wait for resetTimeout
        expect(took).toBeLessThan(AT_LEAST(RESET));
        expect(node.app()).toEqual(['prepare ' + FIRST, 'execute', 'quit']);
    });
});

describe('an error no command waits for, on a connection of the pool (#193)', () => {
    it('is logged at debug, and a second one throws nothing either', async () => {
        const node = await listen();
        const { cluster, logger } = await clusterOf(node);
        // a connection the app holds across disconnect(), with two statements of its own
        const { connection } = await cluster.getConnection();
        for (const [sql, value] of [[FIRST, 1], [SECOND, 2]] as const) {
            await new Promise((resolve, reject) => connection.execute(sql, [value],
                (error: any, result: any) => error ? reject(error) : resolve(result)));
        }
        await cluster.disconnect();

        // mysql2 closes the statement it forgets and then closes it again. On a closed
        // connection each close is an 'error' event: two in a row
        expect(() => connection.unprepare(FIRST)).not.toThrow();

        const lines = logger.debug.mock.calls.filter(([message]: [string]) =>
            message.includes('no command was waiting for'));
        expect(lines).toHaveLength(2);
        expect(lines[0][1]).toEqual(expect.objectContaining({
            pool: expect.any(String), nodeId: 1,
            error: "Can't add new command when connection is in closed state"
        }));
    });
});
