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
    events: () => string[],
    // how many logins the node answered
    logins: () => number
}

const listen = async (): Promise<INode> => {
    const server: any = (mysql as any).createServer();
    const opened: any[] = [];
    const kills: { sql: string, from: number }[] = [];
    const events: string[] = [];
    let silentThread: number | undefined;
    let kill: Kill = 'answers';
    let listening = true;
    let logins = 0;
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
            authCallback: (_params: object, done: (err: null) => void) => {
                logins++;
                done(null);
            }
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
        events: () => events,
        logins: () => logins
    };
};

// Poll until `done` says yes, about 5 s at most
// done() is asked once per turn and not again once it said yes: some rows pass one that starts
// work, which must not start twice and run on past the end of the row
const until = async (done: () => boolean, what: string): Promise<void> => {
    for (let turn = 0; turn <= 500; turn++) {
        if (done()) return;
        if (turn < 500) await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('gave up waiting for ' + what);
};

// Two turns of the event loop. Node reports a rejection left unhandled before they end: Jest
// then fails the test that runs, and a listener of the test hears it where Jest does not
const twoTurns = () => new Promise(resolve => setImmediate(resolve))
    .then(() => new Promise(resolve => setImmediate(resolve)));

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
            'withConnection: options.killTimeout must be an integer from 1 to 10000 or a function',
            false]);
        expect(fn).not.toHaveBeenCalled();
        expect(node.silentThread()).toBeUndefined();
    });
});

// The onKill option of withConnection(): how the KILL QUERY of killOnAbort ended and on which
// node, told once before the call rejects with the reason of the signal
describe('onKill of withConnection()', () => {
    // the warn lines about onKill
    const warnings = (warn: jest.SpyInstance) => warn.mock.calls
        .map(([message]: unknown[]) => String(message))
        .filter((message: string) => message.includes('onKill'));
    const THREW = 'onKill of withConnection threw or rejected, the call still rejects with the ' +
        'reason of the signal: ';

    it('is called once with killed and the node, before the call rejects', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const onKill = jest.fn(() => { node.events().push('onKill'); });

        const { error, reason } = await abortedCall(node, cluster, { killOnAbort: true, onKill });

        expect(error).toBe(reason);
        expect(onKill.mock.calls).toEqual([['killed', 1]]);
        // the rejection handler of the app runs after onKill
        expect(node.events())
            .toEqual(['statement rejected', 'kill answered', 'onKill', 'call settled']);
        // the reason as it is: nothing written on it
        expect(Object.keys(reason)).toEqual([]);
    });

    // what the node is made to do before the call, and what the test does at the abort
    const ends: [string, string, (node: INode) => void, (node: INode, cluster: any) => void,
        object][] = [
        ['gone', 'the node has no such thread any more',
            node => node.kill('has no such thread'), () => undefined, {}],
        ['timed out', 'the KILL gets no answer within killTimeout',
            node => node.kill('never answers'), () => undefined, { killTimeout: 300 }],
        ['failed', 'no connection to the node opens for the KILL',
            () => undefined, node => node.stop(), {}],
        ['failed', 'the cluster was disconnected before the abort',
            () => undefined, (_node, cluster) => cluster.disconnect(), {}]
    ];
    it.each(ends)('is called once with %s when %s', async (result, _name, setUp, atAbort,
        options) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        setUp(node);
        const onKill = jest.fn(() => { node.events().push('onKill'); });

        const { error, reason, outcome } = await abortedCall(node, cluster,
            { killOnAbort: true, onKill, ...options }, () => {
                if (node.silentThread() === undefined) return false;
                atAbort(node, cluster);
                return true;
            });

        expect(error).toBe(reason);
        expect(outcome.kill).toBe(result);
        expect(onKill.mock.calls).toEqual([[result, 1]]);
        expect(node.events().slice(-2)).toEqual(['onKill', 'call settled']);
    });

    it.each([
        ['killOnAbort is left out', {}],
        ['killOnAbort is false', { killOnAbort: false }]
    ])('is not called when %s', async (_name, options) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const onKill = jest.fn();

        const { error, reason } = await abortedCall(node, cluster, { ...options, onKill });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(onKill).not.toHaveBeenCalled();
    });

    it('is not called for an abort while fn has nothing out, between two statements',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const onKill = jest.fn();
            let between = false;

            const { error, reason } = await abortedCall(node, cluster,
                { killOnAbort: true, onKill }, () => between, async conn => {
                    await conn.query(QUICK);
                    between = true;
                    await new Promise(resolve => setTimeout(resolve, 200));
                });

            expect(error).toBe(reason);
            expect(node.kills()).toEqual([]);
            expect(onKill).not.toHaveBeenCalled();
        });

    it('is not called for a call that resolves', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const onKill = jest.fn();

        await cluster.withConnection((conn: any) => conn.query(QUICK),
            { signal: new AbortController().signal, killOnAbort: true, onKill });

        expect(onKill).not.toHaveBeenCalled();
    });

    it.each([
        ['throws', () => { throw new Error('onKill broke'); }],
        ['returns a rejected promise', async () => { throw new Error('onKill broke'); }]
    ])('that %s: the call still rejects with the reason, and one warn line names it',
        async (_name, body) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const warn = jest.spyOn(cluster._context.logger, 'warn');
            const onKill = jest.fn(body);

            const { error, reason } =
                await abortedCall(node, cluster, { killOnAbort: true, onKill });
            // a rejection is handled on a later turn
            await until(() => warnings(warn).length > 0, 'the warn line');

            expect(error).toBe(reason);
            expect(Object.keys(reason)).toEqual([]);
            expect(onKill).toHaveBeenCalledTimes(1);
            expect(warnings(warn)).toHaveLength(1);
            expect(warnings(warn)[0]).toContain(THREW + 'onKill broke');
        });

    it.each([
        ['an async function that throws', async () => { throw new Error('onKill broke'); }],
        ['a function that returns a rejected promise',
            () => Promise.reject(new Error('onKill broke'))]
    ])('that is %s leaves no unhandled rejection, and one warn line names it',
        async (_name, body) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const warn = jest.spyOn(cluster._context.logger, 'warn');
            const unhandled = jest.fn();
            process.on('unhandledRejection', unhandled);
            try {
                const { error, reason } = await abortedCall(node, cluster,
                    { killOnAbort: true, onKill: jest.fn(body) });
                await twoTurns();

                expect(error).toBe(reason);
                expect(unhandled).not.toHaveBeenCalled();
                expect(warnings(warn)).toEqual([THREW + 'onKill broke']);
            } finally {
                process.off('unhandledRejection', unhandled);
            }
        });

    // what cannot be made text is named so: the warn line is still text
    it.each([
        ['throws a Symbol', () => { throw Symbol('onKill broke'); }, 'Symbol(onKill broke)'],
        ['throws an object whose message getter throws', () => {
            throw { get message(): string { throw new Error('no message'); } };
        }, 'a value that is not text'],
        ['throws an object whose toString throws', () => {
            throw { toString: () => { throw new Error('no text'); } };
        }, 'a value that is not text']
    ])('that %s: the call still rejects with the reason, and one warn line names it',
        async (_name, body, told) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const warn = jest.spyOn(cluster._context.logger, 'warn');
            const onKill = jest.fn(body);

            const { error, reason } =
                await abortedCall(node, cluster, { killOnAbort: true, onKill });

            expect(error).toBe(reason);
            expect(Object.keys(reason)).toEqual([]);
            expect(onKill).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls.map(([message]: unknown[]) => message)
                .filter(message => String(message).includes('onKill')))
                .toEqual([THREW + told]);
        });

    it.each([['a string', 'yes'], ['a number', 1], ['true', true], ['an object', {}]])(
        'refuses %s before any node', async (_name, onKill) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const fn = jest.fn(sendsSilent);

            const error = await cluster.withConnection(fn, { onKill, timeout: 500 })
                .catch((e: any) => e);

            expect([error instanceof TypeError, error.message, error.sent])
                .toEqual([true, 'withConnection: options.onKill must be a function', false]);
            expect(fn).not.toHaveBeenCalled();
            expect(node.silentThread()).toBeUndefined();
        });

    it('takes null as no onKill', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, outcome } =
            await abortedCall(node, cluster, { killOnAbort: true, onKill: null });

        expect(error).toBe(reason);
        expect(outcome.kill).toBe('killed');
    });
});

// killTimeout of withConnection() as a function: called once as the kill is about to be sent,
// for the time the call has left then
describe('killTimeout of withConnection() as a function', () => {
    it.each([
        [{ timeout: 60000 }, 1234],
        // its own value, not the timeout of the call
        [{ timeout: 400 }, 2000],
        [{ timeout: 0 }, 1]
    ])('is called once at the kill, with no argument, and gives the bound: %j, %d',
        async (options, bound) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
                .mockResolvedValue('timed out' as never);
            const killTimeout = jest.fn(() => bound);
            let callsAtAbort = -1;

            const { error, reason, outcome } = await abortedCall(node, cluster,
                { killOnAbort: true, killTimeout, ...options }, () => {
                    if (node.silentThread() === undefined) return false;
                    callsAtAbort = killTimeout.mock.calls.length;
                    return true;
                });

            expect(error).toBe(reason);
            expect(callsAtAbort).toBe(0);
            expect(killTimeout.mock.calls).toEqual([[]]);
            expect(killQuery).toHaveBeenCalledWith(node.silentThread(), bound);
            expect(outcome.kill).toBe('timed out');
        });

    it.each([
        ['killOnAbort is left out', {}],
        ['killOnAbort is false', { killOnAbort: false }]
    ])('is not called when %s', async (_name, options) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killTimeout = jest.fn(() => 1000);

        const { error, reason } = await abortedCall(node, cluster, { ...options, killTimeout });

        expect(error).toBe(reason);
        expect(killTimeout).not.toHaveBeenCalled();
    });

    it('is not called for an abort while fn has nothing out, between two statements',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const killTimeout = jest.fn(() => 1000);
            let between = false;

            const { error, reason } = await abortedCall(node, cluster,
                { killOnAbort: true, killTimeout }, () => between, async conn => {
                    await conn.query(QUICK);
                    between = true;
                    await new Promise(resolve => setTimeout(resolve, 200));
                });

            expect(error).toBe(reason);
            expect(killTimeout).not.toHaveBeenCalled();
        });

    it('is taken at the start and not called for a call that resolves', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killTimeout = jest.fn(() => 1000);

        await cluster.withConnection((conn: any) => conn.query(QUICK),
            { signal: new AbortController().signal, killOnAbort: true, killTimeout });

        expect(killTimeout).not.toHaveBeenCalled();
    });

    // the kill then gets the bound of the timeout of the call, at most 10 s
    it.each([
        ['throws', () => { throw new Error('no time left'); }, 'threw: no time left'],
        ['returns 0', () => 0, 'returned 0,'],
        ['returns 20000', () => 20000, 'returned 20000,'],
        ['returns 1.5', () => 1.5, 'returned 1.5,'],
        ['returns NaN', () => NaN, 'returned NaN,'],
        ['returns a string', () => '500', 'returned "500",'],
        // what cannot be made text is named so: the warn line is still text
        ['throws a Symbol', () => { throw Symbol('no time left'); }, 'threw: Symbol(no time left)'],
        ['throws an object whose message getter throws', () => {
            throw { get message(): string { throw new Error('no message'); } };
        }, 'threw a value that is not text'],
        ['returns an object whose toString throws',
            () => ({ toString: () => { throw new Error('no text'); } }),
            'returned a value that is not text'],
        ['returns a Symbol', () => Symbol('ms'), 'returned Symbol(ms),']
    ])('that %s gives the kill the bound of the timeout, with one warn line',
        async (_name, killTimeout, told) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
                .mockResolvedValue('timed out' as never);
            const warn = jest.spyOn(cluster._context.logger, 'warn');

            const { error, reason } = await abortedCall(node, cluster,
                { killOnAbort: true, timeout: 400, killTimeout });

            expect(error).toBe(reason);
            expect(killQuery).toHaveBeenCalledWith(node.silentThread(), 400);
            const warned = warn.mock.calls.map(([message]: unknown[]) => message)
                .filter(message => String(message).includes('killTimeout'));
            expect(warned).toHaveLength(1);
            expect(typeof warned[0]).toBe('string');
            expect(warned[0]).toContain(told);
        });

    it.each([
        ['an async function that throws', async () => { throw new Error('no time left'); }],
        ['a function that returns a rejected promise',
            () => Promise.reject(new Error('no time left'))]
    ])('that is %s gives the kill the bound of the timeout, with one warn line, and leaves no ' +
        'unhandled rejection', async (_name, killTimeout) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);
        const warn = jest.spyOn(cluster._context.logger, 'warn');
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const { error, reason } = await abortedCall(node, cluster,
                { killOnAbort: true, timeout: 400, killTimeout });
            await twoTurns();

            expect(error).toBe(reason);
            expect(killQuery).toHaveBeenCalledWith(node.silentThread(), 400);
            expect(unhandled).not.toHaveBeenCalled();
            const warned = warn.mock.calls.map(([message]: unknown[]) => String(message))
                .filter((message: string) => message.includes('killTimeout'));
            expect(warned).toHaveLength(1);
            expect(warned[0]).toContain('returned [object Promise], not an integer');
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('never gives the kill more than 10 s: a function that returns 60000', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);

        await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 60000, killTimeout: () => 60000 });

        expect(killQuery).toHaveBeenCalledWith(node.silentThread(), 10000);
    });
});

// onKill once per call and before the call settles, whatever aborted the signal
describe('onKill of withConnection(), once per call', () => {
    it('is called once for two statements of fn out at the abort: one kill', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const onKill = jest.fn(() => { node.events().push('onKill'); });

        const { error, reason } = await abortedCall(node, cluster,
            { killOnAbort: true, onKill }, undefined,
            conn => Promise.all([conn.query(APP_SQL), conn.query(APP_SQL)]));

        expect(error).toBe(reason);
        expect(node.kills()).toHaveLength(1);
        expect(onKill.mock.calls).toEqual([['killed', 1]]);
        expect(node.events())
            .toEqual(['statement rejected', 'kill answered', 'onKill', 'call settled']);
    });

    it('is called before the call rejects when the signal aborts by itself, ' +
        'AbortSignal.timeout()', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const onKill = jest.fn(() => { node.events().push('onKill'); });

        const error = await cluster.withConnection(sendsSilent, {
            signal: AbortSignal.timeout(1000), timeout: 3000, killOnAbort: true, onKill
        }).then(() => 'resolved', (e: unknown) => {
            node.events().push('call settled');
            return e;
        });

        expect(error).toMatchObject({ name: 'TimeoutError' });
        expect(onKill.mock.calls).toEqual([['killed', 1]]);
        expect(node.events()).toEqual(['kill answered', 'onKill', 'call settled']);
    });
});

// The "now" of a killTimeout function is the start of the kill: it is called inside the abort()
// of the app, before the connection of the kill is made
describe('killTimeout of withConnection() as a function, at the start of the kill', () => {
    // a bound no other connection is opened with
    const BOUND = 4321;

    it('is called in the abort, before the kill opens its connection', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const opens = jest.spyOn(mysql, 'createConnection');
        const killOpens = () => opens.mock.calls
            .filter(([options]) => (options as any).connectTimeout === BOUND).length;
        // the logins the node answered before the abort
        let logins = -1;
        let seen: unknown;
        const killTimeout = jest.fn(() => {
            seen = { killOpens: killOpens(), killLoginSeen: node.logins() > logins };
            return BOUND;
        });
        const controller = new AbortController();
        const settled = cluster.withConnection(sendsSilent, {
            signal: controller.signal, timeout: 3000, killOnAbort: true, killTimeout
        }).catch((e: unknown) => e);
        await until(() => node.silentThread() !== undefined, 'the statement');
        logins = node.logins();
        const reason = new Error('given up');

        controller.abort(reason);
        const calledInAbort = killTimeout.mock.calls.length;

        expect(await settled).toBe(reason);
        expect(calledInAbort).toBe(1);
        expect(seen).toEqual({ killOpens: 0, killLoginSeen: false });
        // the kill did go, on a connection of its own, whose login the node then saw
        expect(killOpens()).toBe(1);
        expect(node.kills()).toHaveLength(1);
        expect(node.logins()).toBe(logins + 1);
    });
});
