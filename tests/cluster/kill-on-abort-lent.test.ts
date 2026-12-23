import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';
import Metrics from '../../src/metrics/Metrics';
import { SESSION_PROBE } from '../../src/pool/SessionState';

// The killOnAbort option of withConnection() (#219), against the real mysql2 and mysql2's own
// server class on the loopback interface. When the signal aborts while a statement of fn, or
// the session probe before a conn.query() with values in its text, is out on the lent
// connection, the pool destroys that connection, sends KILL QUERY with its thread id on a
// connection of its own to the same node, and rejects the call once the kill is over
const COM_CHANGE_USER = 0x11;
const COM_RESET_CONNECTION = 0x1f;
const LONG = 600000;
const AUTOCOMMIT = 2;
// the statement of fn that never gets an answer
const APP_SQL = 'SELECT 1 FROM t';
// a statement of fn that gets its answer at once
const QUICK = 'DO 1';
// how long the node takes to answer a KILL
const KILL_TAKES = 300;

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
afterEach(() => jest.restoreAllMocks());

const column = (name: string) => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: '',
    characterSet: 33, columnLength: 384, columnType: 253, flags: 0, decimals: 0
});
const status = [
    { Variable_name: 'wsrep_ready', Value: 'ON' },
    { Variable_name: 'wsrep_local_state_comment', Value: 'Synced' },
    { Variable_name: 'Threads_running', Value: '1' },
    { Variable_name: 'Connections', Value: '1' },
    { Variable_name: 'wsrep_local_recv_queue_avg', Value: '0' }
];

// What the node does with a KILL QUERY
type Kill = 'answers' | 'has no such thread' | 'never answers';

interface INode {
    port: number,
    // what it does with a KILL from now on
    kill: (next: Kill) => void,
    // a new connection is refused from now on. The open ones stay
    stop: () => void,
    // the thread id of the connection that got the statement of fn or the session probe, which
    // never get an answer, once one did
    silentThread: () => number | undefined,
    // every KILL QUERY the node got, with the thread id of the connection it came on
    kills: () => { sql: string, from: number }[],
    // what happened, in order: the node adds 'kill answered', abortedCall() the rest
    events: () => string[]
}

const listen = async (): Promise<INode> => {
    const server: any = (mysql as any).createServer();
    const opened: any[] = [];
    const kills: { sql: string, from: number }[] = [];
    const events: string[] = [];
    let silentThread: number | undefined;
    let kill: Kill = 'answers';
    let listening = true;
    const ok = (connection: any) => {
        connection.sequenceId = 1;
        connection.writeOk({ affectedRows: 0, serverStatus: AUTOCOMMIT });
    };
    closers.push(() => {
        if (listening) server.close();
        opened.forEach(connection => connection.stream.destroy());
    });
    server.on('connection', (connection: any) => {
        opened.push(connection);
        const thread = opened.length;
        connection.on('error', () => undefined);
        connection.serverHandshake({
            protocolVersion: 10,
            serverVersion: '8.0.36',
            connectionId: thread,
            statusFlags: AUTOCOMMIT,
            characterSet: 8,
            capabilityFlags: 0x00ffffff,
            authCallback: (_params: object, done: (err: null) => void) => done(null)
        });
        connection.on('packet', (_packet: object, known: boolean, code: number) => {
            if (known || (code !== COM_CHANGE_USER && code !== COM_RESET_CONNECTION)) return;
            ok(connection);
        });
        connection.on('query', (sql: string) => {
            if (sql.startsWith('SHOW GLOBAL STATUS')) {
                connection.sequenceId = 1;
                return connection.writeTextResult(status,
                    [column('Variable_name'), column('Value')]);
            }
            // runs until it is killed
            if (sql === APP_SQL || sql === SESSION_PROBE) {
                silentThread = thread;
                return;
            }
            if (sql.startsWith('KILL QUERY')) {
                kills.push({ sql, from: thread });
                if (kill === 'never answers') return;
                if (kill === 'has no such thread') {
                    connection.sequenceId = 1;
                    return connection.writeError({ message: 'Unknown thread id', code: 1094 });
                }
                return setTimeout(() => {
                    events.push('kill answered');
                    ok(connection);
                }, KILL_TAKES);
            }
            ok(connection);
        });
        connection.on('quit', () => connection.close());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        port: (server._server.address() as AddressInfo).port,
        kill: next => { kill = next; },
        stop: () => {
            if (listening) server.close();
            listening = false;
        },
        silentThread: () => silentThread,
        kills: () => kills,
        events: () => events
    };
};

// Poll until `done` says yes, about 5 s at most
const until = async (done: () => boolean, what: string): Promise<void> => {
    for (let turn = 0; turn < 500 && !done(); turn++) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (!done()) throw new Error('gave up waiting for ' + what);
};

const clusters: any[] = [];
afterEach(() => clusters.splice(0).forEach(cluster => cluster.disconnect()));

// One node. The health check asks on a connection of its own, and runs once, at connect()
const connectCluster = async (node: INode): Promise<any> => {
    const cluster: any = createPoolCluster({
        clusterName: 'test',
        hosts: [{ host: '127.0.0.1', port: node.port, id: 1 }],
        defaultPoolSettings: {
            user: 'u', password: 'p', database: 'd', flags: [],
            healthCheck: { interval: LONG, passive: false }, idleCheckInterval: LONG
        },
        useClusterHashing: false,
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    } as any);
    clusters.push(cluster);
    await cluster.connect();
    await cluster.ready;
    return cluster;
};

// fn sends the statement that never gets an answer
const sendsSilent = (conn: any) => conn.query(APP_SQL);

// A withConnection() call that the test aborts once `aborts` says yes, by default once the
// statement of fn is out. It tells what the call and the statement of fn settled with and how
// long after the abort, and the outcome the pool filled for the attempt. It adds 'statement
// rejected' and 'call settled' to the events of the node
const abortedCall = async (node: INode, cluster: any, options: object,
    aborts = () => node.silentThread() !== undefined, fn: (conn: any) => Promise<unknown> =
    sendsSilent) => {
    const controller = new AbortController();
    const attempt = jest.spyOn(cluster.pools[0], 'withConnection');
    let settledAt = 0;
    let statement: { error?: unknown } = {};
    const settled = cluster.withConnection((conn: any) => fn(conn).catch((error: unknown) => {
        statement = { error };
        node.events().push('statement rejected');
        throw error;
    }), { signal: controller.signal, timeout: 3000, ...options })
        .then(() => 'resolved', (error: unknown) => error).finally(() => {
            settledAt = Date.now();
            node.events().push('call settled');
        });
    await until(aborts, 'the moment to abort');
    const reason = new Error('given up');
    const abortedAt = Date.now();
    controller.abort(reason);
    const error = await settled;
    return {
        error, reason, statement, waited: settledAt - abortedAt,
        outcome: attempt.mock.calls[0][2] as any
    };
};

describe('killOnAbort of withConnection()', () => {
    it('sends KILL QUERY with the thread id of the lent connection, on another connection, ' +
        'and rejects with the reason once it was answered', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const records = jest.spyOn(Metrics, 'recordOperation');
        const info = jest.spyOn(cluster._context.logger, 'info');

        const { error, reason, statement, outcome } =
            await abortedCall(node, cluster, { killOnAbort: true });

        expect(error).toBe(reason);
        const thread = node.silentThread();
        expect(node.kills()).toEqual([{ sql: `KILL QUERY ${thread}`, from: expect.any(Number) }]);
        expect(node.kills()[0].from).not.toBe(thread);
        // the statement out rejects at once, only the call waits for the kill. An order, not a
        // duration, so a loaded machine does not fail it
        expect(statement.error).toBe(reason);
        expect(node.events()).toEqual(['statement rejected', 'kill answered', 'call settled']);
        expect(outcome).toMatchObject({ aborted: true, sent: true, kill: 'killed' });
        expect(info).toHaveBeenCalledWith(
            expect.stringContaining('KILL QUERY'), expect.objectContaining({ thread,
                result: 'killed' }));
        const attempts = records.mock.calls.filter(([, told]) => told.error === reason);
        expect(attempts.map(([, told]) => told.step)).toEqual(['kill']);
    });

    it('sends KILL QUERY for the session probe of a conn.query() with values in its text',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);

            const { error, reason, outcome } = await abortedCall(node, cluster,
                { killOnAbort: true }, undefined, conn => conn.query('SELECT ? AS v', [1]));

            expect(error).toBe(reason);
            expect(node.kills().map(kill => kill.sql))
                .toEqual([`KILL QUERY ${node.silentThread()}`]);
            expect(outcome).toMatchObject({ sent: false, kill: 'killed' });
        });

    it.each([
        ['the option is left out', {}],
        ['the option is false', { killOnAbort: false }],
        ['the option is null', { killOnAbort: null }]
    ])('sends no KILL and rejects at once when %s', async (_name, options) => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, waited, outcome } = await abortedCall(node, cluster, options);

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        // well before the timeout of the call, 3000
        expect(waited).toBeLessThan(1500);
        expect('kill' in outcome).toBe(false);
    });

    it('sends no KILL for an abort while fn has nothing out, between two statements',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            let between = false;
            let open: () => void = () => undefined;
            const gate = new Promise<void>(resolve => { open = resolve; });
            let next: unknown;

            const { error, reason, waited, outcome } = await abortedCall(node, cluster,
                { killOnAbort: true }, () => between, async conn => {
                    await conn.query(QUICK);
                    between = true;
                    await gate;
                    next = await conn.query(QUICK).catch((e: unknown) => e);
                });
            open();

            expect(error).toBe(reason);
            expect(node.kills()).toEqual([]);
            // well before the timeout of the call, 3000
            expect(waited).toBeLessThan(1500);
            expect('kill' in outcome).toBe(false);
            await until(() => next !== undefined, 'the next statement of fn');
            expect(next).toBe(reason);
        });

    it('tells "gone" when the node has no such thread any more', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('has no such thread');
        const info = jest.spyOn(cluster._context.logger, 'info');

        const { error, reason, outcome } = await abortedCall(node, cluster, { killOnAbort: true });

        expect(error).toBe(reason);
        expect(node.kills()).toHaveLength(1);
        expect(outcome.kill).toBe('gone');
        expect(info).toHaveBeenCalledWith(
            expect.stringContaining(': gone'), expect.objectContaining({ result: 'gone' }));
    });

    it('tells "timed out" and rejects at the timeout of the call when the KILL gets no answer',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            node.kill('never answers');

            const { error, reason, waited, outcome } =
                await abortedCall(node, cluster, { killOnAbort: true, timeout: 400 });

            expect(error).toBe(reason);
            expect(outcome.kill).toBe('timed out');
            expect(waited).toBeGreaterThanOrEqual(380);
            // well before the 10 s of a kill without the timeout of the call
            expect(waited).toBeLessThan(5000);
        });

    // The bound the kill gets, not a wait of 10 s: the row above shows that a bound ends a kill
    // with no answer
    // A pool called directly skips the check of the cluster: the pool caps the bound itself
    it('caps a killTimeout above 10 s that reached the pool without the check of the cluster',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const pool = cluster.pools[0];
            const lend = pool.withConnection.bind(pool);
            jest.spyOn(pool, 'withConnection').mockImplementation(
                (fn: any, options: any, outcome: any, format: any) =>
                    lend(fn, { ...options, killTimeout: 60000 }, outcome, format));
            const killQuery = jest.spyOn(pool, '_killQuery')
                .mockResolvedValue('timed out' as never);

            await abortedCall(node, cluster, { killOnAbort: true, timeout: 0 });

            expect(killQuery).toHaveBeenCalledWith(node.silentThread(), 10000);
        });

    it('gives the kill 10 s at most, also for a call with a longer timeout', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);

        const { error, reason, outcome } =
            await abortedCall(node, cluster, { killOnAbort: true, timeout: 60000 });

        expect(error).toBe(reason);
        expect(killQuery).toHaveBeenCalledTimes(1);
        expect(killQuery).toHaveBeenCalledWith(node.silentThread(), 10000);
        expect(outcome.kill).toBe('timed out');
    });

    it('tells "failed" when no connection to the node opens for the KILL', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, outcome } = await abortedCall(node, cluster, { killOnAbort: true },
            () => {
                if (node.silentThread() === undefined) return false;
                node.stop();
                return true;
            });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(outcome.kill).toBe('failed');
    });

    it('ends a kill that is out at a disconnect() of the cluster: failed, at once', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('never answers');
        let waited = 0;

        const { error, reason, outcome } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 5000 }, () => {
                if (node.silentThread() === undefined) return false;
                // once the KILL is out, the app disconnects
                until(() => node.kills().length === 1, 'the KILL').then(() => {
                    const at = Date.now();
                    cluster.disconnect();
                    waited = -at;
                });
                return true;
            });
        waited += Date.now();

        expect(error).toBe(reason);
        expect(outcome.kill).toBe('failed');
        // well before the timeout of the call, 5000
        expect(waited).toBeLessThan(2500);
    });

    // mysql2 lets a statement that is out run on after the end of its pool: an abort then
    // finds the pool disconnected, and sends no kill
    it('sends no KILL for an abort after a disconnect(): failed, at once', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, outcome, waited } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 5000 }, () => {
                if (node.silentThread() === undefined) return false;
                cluster.disconnect();
                return true;
            });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(outcome.kill).toBe('failed');
        // well before the timeout of the call, 5000
        expect(waited).toBeLessThan(2500);
    });

    it.each([['a string', 'yes'], ['a number', 1], ['an object', {}]])(
        'refuses %s before any node', async (_name, killOnAbort) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const fn = jest.fn(sendsSilent);

            const error = await cluster.withConnection(fn, { killOnAbort, timeout: 500 })
                .catch((e: any) => e);

            expect([error instanceof TypeError, error.message, error.sent])
                .toEqual([true, 'withConnection: options.killOnAbort must be a boolean', false]);
            expect(fn).not.toHaveBeenCalled();
            expect(node.silentThread()).toBeUndefined();
        });
});

// The killTimeout option of withConnection(): the ms the KILL QUERY of killOnAbort may take, in
// place of the bound that comes from the timeout of the call
describe('killTimeout of withConnection()', () => {
    it.each([
        [{ timeout: 0, killTimeout: 1500 }, 1500],
        [{ timeout: 400, killTimeout: 10000 }, 10000],
        [{ timeout: 60000, killTimeout: 1 }, 1],
        [{ timeout: 400 }, 400],
        [{ timeout: 60000, killTimeout: null }, 10000]
    ])('gives the kill the bound of %j: %d', async (options, bound) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);

        const { error, reason, outcome } =
            await abortedCall(node, cluster, { killOnAbort: true, ...options });

        expect(error).toBe(reason);
        expect(killQuery).toHaveBeenCalledTimes(1);
        expect(killQuery).toHaveBeenCalledWith(node.silentThread(), bound);
        expect(outcome.kill).toBe('timed out');
    });

    it('rejects at the killTimeout when the KILL gets no answer: timed out', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('never answers');

        const { error, reason, waited, outcome } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 60000, killTimeout: 300 });

        expect(error).toBe(reason);
        expect(outcome.kill).toBe('timed out');
        expect(waited).toBeGreaterThanOrEqual(280);
        // well before the 10 s the timeout of the call gives the kill
        expect(waited).toBeLessThan(5000);
    });

    it('is ignored without killOnAbort: no KILL, the call rejects at once', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, waited, outcome } =
            await abortedCall(node, cluster, { killTimeout: 5000 });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        // well before the timeout of the call, 3000
        expect(waited).toBeLessThan(1500);
        expect('kill' in outcome).toBe(false);
    });

    it.each([
        ['0', 0], ['a negative number', -1], ['a number above 10000', 10001], ['NaN', NaN],
        ['Infinity', Infinity], ['a fraction', 1.5], ['a string', '500'], ['a boolean', true]
    ])('refuses %s before any node, also without killOnAbort', async (_name, killTimeout) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const fn = jest.fn(sendsSilent);

        const error = await cluster.withConnection(fn, { killTimeout, timeout: 500 })
            .catch((e: any) => e);

        expect([error instanceof TypeError, error.message, error.sent]).toEqual([true,
            'withConnection: options.killTimeout must be an integer from 1 to 10000', false]);
        expect(fn).not.toHaveBeenCalled();
        expect(node.silentThread()).toBeUndefined();
    });
});
