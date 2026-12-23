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
// how long a slow node takes to answer a reset
const SLOW = 300;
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
// what mysql2 sends after a reset to read the charset of the session back. A server
// answers with the one of the session, here the utf8mb4 of the login
const CHARSET_READ = 'SELECT @@character_set_client';
// answered with OK
const OTHER = 'UPDATE t SET d = 1';

// The reply to a prepare: the id of the statement, no columns, and a parameter for each ? of
// the text, as a server counts them: mysql2 refuses more values than the reply says. In
// the shape writePacket() of mysql2's server class takes. A reply with parameters is
// followed by the EOF that ends their definitions, see prepareEnd()
const prepareOk = (statementId: number, sql: string) => {
    // the header of 4 bytes, then 0, the id, zero columns, the parameters and zero warnings
    const buffer = Buffer.alloc(16);
    buffer.writeUInt32LE(statementId, 5);
    buffer.writeUInt16LE(sql.split('?').length - 1, 11);
    return {
        buffer,
        length: () => buffer.length,
        writeHeader: (sequenceId: number) => {
            buffer.writeUIntLE(buffer.length - 4, 0, 3);
            buffer[3] = sequenceId;
        }
    };
};
// What a server sends after a reply of prepareOk(): the EOF that ends the definitions of the
// parameters, when it has any. mysql2 takes it in place of the definitions
const prepareEnd = (connection: any, sql: string) => {
    if (sql.includes('?')) connection.writeEof();
};

// How the node answers a reset: at once, never, or after some ms with OK or with an error
type ResetReply = 'now' | 'never' | { okAfter: number } | { refuseAfter: number };

interface INode {
    port: number,
    // how the node answers the next resets it gets, one entry each in the order they come.
    // Every reset after them is answered at once
    resets: (plan: ResetReply[]) => void,
    // what the connections of the pool got, in order. The check connection is left out
    app: () => string[],
    logins: () => number
}

const listen = async (): Promise<INode> => {
    const server: any = (mysql as any).createServer();
    const sockets: any[] = [];
    const got: { id: number, what: string }[] = [];
    const checks = new Set<number>();
    const seen = { statements: 0, logins: 0 };
    let plan: ResetReply[] = [];
    closers.push(() => {
        sockets.forEach(connection => connection.stream.destroy());
        server.close();
    });
    server.on('connection', (connection: any) => {
        const id = sockets.push(connection);
        // a reply that comes after the client closed the socket goes nowhere
        const write = (send: () => void) => {
            try {
                connection.sequenceId = 1;
                send();
            } catch {
                // the socket is gone
            }
        };
        const ok = () => write(() => connection.writeOk({ serverStatus: AUTOCOMMIT }));
        const refuse = (code: number, message: string) =>
            write(() => connection.writeError({ code, message }));
        connection.on('error', () => undefined);
        connection.serverHandshake({
            protocolVersion: 10,
            serverVersion: '8.0.36',
            connectionId: id,
            statusFlags: AUTOCOMMIT,
            characterSet: 8,
            capabilityFlags: 0x00ffffff,
            authCallback: (_params: object, done: (err: null) => void) => {
                seen.logins++;
                done(null);
            }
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
            const reply = plan.shift() ?? 'now';
            if (reply === 'never') return;
            if (reply === 'now') return ok();
            if ('okAfter' in reply) return setTimeout(ok, reply.okAfter);
            setTimeout(() => refuse(1047, 'Unknown command'), reply.refuseAfter);
        });
        const answer = (sql: string) => {
            got.push({ id, what: sql });
            if (sql.startsWith('SHOW GLOBAL STATUS')) {
                checks.add(id);
                const columns = [column('Variable_name'), column('Value')];
                return write(() => connection.writeTextResult(status, columns));
            }
            if (sql === FAIL) return refuse(1213, 'Deadlock');
            if (sql === CHARSET_READ) {
                return write(() => connection.writeTextResult([{ c: 'utf8mb4' }], [column('c')]));
            }
            ok();
        };
        connection.on('query', answer);
        connection.on('stmt_prepare', (sql: string) => {
            if (sql.startsWith('SET ')) return answer(sql);
            got.push({ id, what: 'prepare ' + sql });
            write(() => {
                connection.writePacket(prepareOk(++seen.statements, sql));
                prepareEnd(connection, sql);
            });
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
        resets: (next: ResetReply[]) => { plan = [...next]; },
        app: () => got.filter(entry => !checks.has(entry.id)).map(entry => entry.what),
        logins: () => seen.logins
    };
};

const clusters: any[] = [];
afterEach(() => clusters.splice(0).forEach(cluster => cluster.disconnect()));
afterEach(() => jest.restoreAllMocks());

// One node with the id 1 on the database d, its pool with one connection unless the test asks
// for more: the next call gets the connection the call before it had. The health check asks
// on a connection of its own, and no check runs after the one of connect()
const clusterOf = async (node: INode, connectionLimit = 1) => {
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const cluster: any = createPoolCluster({
        clusterName: 'test',
        hosts: [{ host: '127.0.0.1', port: node.port, id: 1 }],
        defaultPoolSettings: {
            user: 'u', password: 'p', database: 'd', flags: [], connectionLimit,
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

const query = (cluster: any, sql: string) => cluster.query(sql, undefined, { redis: false });
const until = async (done: () => boolean) => {
    for (let waited = 0; waited < 5000 && !done(); waited += 5) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};
// the debug lines of the lasting 'error' listener of the pool
const unseenErrors = (logger: any) => logger.debug.mock.calls.filter(([message]: [string]) =>
    message.includes('no command was waiting for'));

// Two statements kept on the connection, then a call that fails and leaves it dirty. When
// that call has its answer, the reset of its release is out: disconnect() is called right
// then. Resolves with the ms disconnect() took
const disconnectDuringReset = async (cluster: any): Promise<number> => {
    await cluster.execute(FIRST, [1], { redis: false });
    await cluster.execute(SECOND, [2], { redis: false });
    return query(cluster, FAIL).then(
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
            node.resets([{ okAfter: SLOW }]);
            // the pool events of the app. Events is one emitter for the process: the clusters
            // of the rows before this one emit nothing any more
            const events: string[] = [];
            cluster.on('release', () => events.push('release'));
            cluster.on('pool_disconnected', () => events.push('pool_disconnected'));

            const took = await disconnectDuringReset(cluster);
            await until(() => node.app().includes('quit'));

            expect(took).toBeGreaterThanOrEqual(AT_LEAST(SLOW));
            // not held until resetTimeout
            expect(took).toBeLessThan(AT_LEAST(RESET));
            // mysql2 closes the statements it forgot at the reply, on a connection still open
            const app = node.app();
            expect(app.slice(0, 7)).toEqual([...prepared, 'reset', CHARSET_READ]);
            expect(app.slice(7, 9).sort()).toEqual(['close 1', 'close 2']);
            expect(app.slice(9)).toEqual(['quit']);
            // the failed call is the only error line: end() logged no failed logout
            expect(logger.error.mock.calls.map(([message]: [string]) => message))
                .toEqual([expect.stringContaining('Deadlock')]);
            expect(unseenErrors(logger)).toEqual([]);
            // the connection the reset left clean is not put back into a pool that is closing,
            // as into one end() closed: no release after pool_disconnected
            expect(events.slice(events.indexOf('pool_disconnected')))
                .toEqual(['pool_disconnected']);
        });

    it('that is never answered: the pool ends once the reset ran out of resetTimeout',
        async () => {
            const node = await listen();
            const { cluster } = await clusterOf(node);
            node.resets(['never']);

            const took = await disconnectDuringReset(cluster);

            expect(took).toBeGreaterThanOrEqual(AT_LEAST(RESET));
            // not held for a second resetTimeout
            expect(took).toBeLessThan(AT_LEAST(2 * RESET));
            // the reset destroyed the connection with its socket: no close, no logout
            expect(node.app()).toEqual([...prepared, 'reset']);
        });

    it('a query meanwhile fails as one to an ended pool, also with a free connection, ' +
        'and is not sent', async () => {
        const node = await listen();
        // two connections: one in its reset, the other free
        const { cluster } = await clusterOf(node, 2);
        await Promise.all([query(cluster, OTHER), query(cluster, OTHER)]);
        const [from, logins] = [node.app().length, node.logins()];
        node.resets([{ okAfter: SLOW }]);

        let during: Promise<any> | undefined;
        await query(cluster, FAIL).catch(() => {
            const closing = cluster.disconnect();
            during = query(cluster, OTHER).catch((e: any) => e);
            return closing;
        });

        expect((await during)?.message).toBe('Pool is closed.');
        await until(() => node.app().filter(what => what === 'quit').length === 2);
        expect(node.app().slice(from)).toEqual([FAIL, 'reset', CHARSET_READ, 'quit', 'quit']);
        expect(node.logins()).toBe(logins);
    });

    it('a call that waits for the connection fails at once, not after the reset', async () => {
        const node = await listen();
        const { cluster } = await clusterOf(node);
        node.resets([{ okAfter: SLOW }]);

        // the pool has one connection: the second call waits in the queue of mysql2
        const first = query(cluster, FAIL);
        let failedAt = 0;
        const waiting = query(cluster, OTHER).catch((e: any) => {
            failedAt = Date.now();
            return e;
        });
        let started = 0;
        await first.catch(() => {
            started = Date.now();
            return cluster.disconnect();
        });

        expect((await waiting)?.message).toBe('Pool is closed.');
        // the slower path: failed by end(), once the reset was answered
        expect(failedAt - started).toBeLessThan(AT_LEAST(SLOW));
        await until(() => node.app().includes('quit'));
        expect(node.app()).toEqual([FAIL, 'reset', CHARSET_READ, 'quit']);
    });

    it('a call that waits gets no new connection when a connection in its reset is destroyed',
        async () => {
            const node = await listen();
            // both connections are in their resets and a third call waits. The node refuses
            // the first reset, so mysql2 would open a new connection for the waiting call
            const { cluster } = await clusterOf(node, 2);
            node.resets([{ refuseAfter: 200 }, 'never']);
            const failing = [query(cluster, FAIL), query(cluster, FAIL)];
            let failedAt = 0;
            const waiting = query(cluster, OTHER).catch((e: any) => {
                failedAt = Date.now();
                return e;
            });
            // Each reset goes out as its call rejects, in the same tick: the first is the one
            // refused after 200 ms, the second the one never answered
            const rejected: number[] = [];
            await Promise.all(failing.map(call => call.catch(() => rejected.push(Date.now()))));
            await until(() => node.app().filter(what => what === 'reset').length === 2);
            const logins = node.logins();

            await cluster.disconnect();
            const endedAt = Date.now();

            expect((await waiting)?.message).toBe('Pool is closed.');
            // the slower path: the refused reset, 200 ms after it went out
            expect(failedAt - rejected[0]).toBeLessThan(AT_LEAST(200));
            // the reset that is never answered holds the end for resetTimeout after it went out
            expect(endedAt - rejected[1]).toBeGreaterThanOrEqual(AT_LEAST(RESET));
            expect(node.app()).not.toContain(OTHER);
            expect(node.logins()).toBe(logins);
        });

    it('a reset that starts meanwhile and outlasts resetTimeout: its closes are logged, ' +
        'not thrown', async () => {
        const node = await listen();
        const { cluster, logger } = await clusterOf(node, 2);
        // a connection the app holds, with two statements of its own
        const { connection } = await cluster.getConnection();
        for (const [sql, value] of [[FIRST, 1], [SECOND, 2]] as const) {
            await new Promise((resolve, reject) => connection.execute(sql, [value],
                (error: any, result: any) => error ? reject(error) : resolve(result)));
        }
        // the reset of the other connection holds the end for resetTimeout. The reset of the
        // app's connection starts 300 ms after disconnect() and is answered 850 ms later,
        // after end()
        node.resets(['never', { okAfter: 850 }]);

        let started = 0;
        const closing = query(cluster, FAIL).catch(() => {
            started = Date.now();
            return cluster.disconnect();
        });
        await new Promise(resolve => setTimeout(resolve, 300));
        connection.release();
        await closing;
        const took = Date.now() - started;
        await until(() => unseenErrors(logger).length === 2);

        expect(took).toBeGreaterThanOrEqual(AT_LEAST(RESET));
        // the slower path: held until the reset that started meanwhile was answered
        expect(took).toBeLessThan(AT_LEAST(300 + 850));
        // the two closes mysql2 sends at the reply, on a connection end() closed
        expect(unseenErrors(logger)).toHaveLength(2);
        expect(unseenErrors(logger)[0][1]).toEqual(expect.objectContaining({
            pool: expect.any(String), nodeId: 1,
            error: "Can't add new command when connection is in closed state"
        }));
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

        expect(unseenErrors(logger)).toHaveLength(2);
        expect(unseenErrors(logger)[0][1]).toEqual(expect.objectContaining({
            pool: expect.any(String), nodeId: 1,
            error: "Can't add new command when connection is in closed state"
        }));
    });
});
