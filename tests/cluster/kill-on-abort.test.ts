import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { createPoolCluster } from '../../index';

// The killOnAbort option of query() and execute() (#219), against the real mysql2 and mysql2's
// own server class on the loopback interface. When the signal aborts after the statement went
// out, the pool destroys the connection of the call, sends KILL QUERY with its thread id on a
// connection of its own to the same node, and settles the call once the kill is over
const COM_CHANGE_USER = 0x11;
const COM_RESET_CONNECTION = 0x1f;
const LONG = 600000;
const AUTOCOMMIT = 2;
// a database other than the one of the pools: a query on it sends USE first
const OTHER = 'other';
// the statement of the app
const APP_SQL = 'SELECT 1 FROM t';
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

// What the node does with a KILL QUERY
type Kill = 'answers' | 'has no such thread' | 'never answers';

interface INode {
    port: number,
    // what it does with the USE of a connection and with a KILL from now on
    ignoreUse: () => void,
    kill: (next: Kill) => void,
    // a new connection gets no greeting from now on, so its login never ends. The open ones stay
    hangLogin: () => void,
    // a new connection is refused from now on. The open ones stay
    stop: () => void,
    // the thread id of the connection that got the statement of the app, once one did
    statementThread: () => number | undefined,
    // whether a USE came in
    used: () => boolean,
    // every KILL QUERY the node got, with the thread id of the connection it came on
    kills: () => { sql: string, from: number }[],
    // the thread ids of the connections the client closed
    closed: () => number[],
    // how many logins the node answered
    logins: () => number
}

const listen = async (): Promise<INode> => {
    const server: any = (mysql as any).createServer();
    const opened: any[] = [];
    const kills: { sql: string, from: number }[] = [];
    const closed: number[] = [];
    let statementThread: number | undefined;
    let ignoreUse = false;
    let used = false;
    let kill: Kill = 'answers';
    let listening = true;
    let loginHangs = false;
    let statements = 0;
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
        connection.stream.on('close', () => closed.push(thread));
        if (loginHangs) return;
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
        // the statement of the app never gets an answer: it runs until it is killed
        const statement = () => {
            statementThread = thread;
        };
        connection.on('stmt_prepare', (sql: string) => {
            connection.sequenceId = 1;
            connection.writePacket(prepareOk(++statements, sql));
            prepareEnd(connection, sql);
        });
        connection.on('stmt_execute', statement);
        connection.on('query', (sql: string) => {
            if (sql.startsWith('SHOW GLOBAL STATUS')) {
                connection.sequenceId = 1;
                return connection.writeTextResult(status,
                    [column('Variable_name'), column('Value')]);
            }
            if (sql === APP_SQL) return statement();
            if (sql.startsWith('USE ')) used = true;
            if (sql.startsWith('USE ') && ignoreUse) return;
            if (sql.startsWith('KILL QUERY')) {
                kills.push({ sql, from: thread });
                if (kill === 'never answers') return;
                if (kill === 'has no such thread') {
                    connection.sequenceId = 1;
                    return connection.writeError({ message: 'Unknown thread id', code: 1094 });
                }
                return setTimeout(() => ok(connection), KILL_TAKES);
            }
            ok(connection);
        });
        connection.on('quit', () => connection.close());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        port: (server._server.address() as AddressInfo).port,
        ignoreUse: () => { ignoreUse = true; },
        kill: next => { kill = next; },
        hangLogin: () => { loginHangs = true; },
        stop: () => {
            if (listening) server.close();
            listening = false;
        },
        statementThread: () => statementThread,
        used: () => used,
        closed: () => closed,
        kills: () => kills,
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

// A call of the app that the test aborts once its statement went out. It tells when it
// settled, the steps onStep was called with and what onTiming got
const abortedCall = async (node: INode, cluster: any, options: object,
    call: 'query' | 'execute' = 'query', aborts = () => node.statementThread() !== undefined) => {
    const controller = new AbortController();
    const steps: [string, number][] = [];
    let timing: any;
    let settledAt = 0;
    const settled = cluster[call](APP_SQL, call === 'execute' ? [] : undefined, {
        signal: controller.signal, redis: false, timeout: 3000,
        onStep: (step: string, nodeId: number) => steps.push([step, nodeId]),
        onTiming: (told: any) => { timing = told; },
        ...options
    }).then(() => 'resolved', (error: unknown) => error).finally(() => {
        settledAt = Date.now();
    });
    await until(aborts, 'the moment to abort');
    const reason = new Error('given up');
    const abortedAt = Date.now();
    controller.abort(reason);
    const error = await settled;
    return { error, reason, steps, timing, waited: settledAt - abortedAt };
};

describe('killOnAbort', () => {
    it('sends KILL QUERY with the thread id of the call, on another connection, and settles ' +
        'once it was answered', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, steps, timing, waited } =
            await abortedCall(node, cluster, { killOnAbort: true });

        expect(error).toBe(reason);
        const thread = node.statementThread();
        expect(node.kills()).toEqual([{ sql: `KILL QUERY ${thread}`, from: expect.any(Number) }]);
        expect(node.kills()[0].from).not.toBe(thread);
        expect(waited).toBeGreaterThanOrEqual(KILL_TAKES - 20);
        expect(steps.slice(-2)).toEqual([['statement', 1], ['kill', 1]]);
        expect(timing).toMatchObject({ step: 'kill', kill: 'killed', nodeId: 1 });
    });

    it('closes the connection of the kill once it answered', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        await abortedCall(node, cluster, { killOnAbort: true });

        const killer = node.kills()[0].from;
        await until(() => node.closed().includes(killer), 'the kill connection to close');
    });

    it('ends a kill that is out at a disconnect() of the cluster: failed, at once', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('never answers');
        let waited = 0;

        const { error, reason, timing } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 5000 }, 'query', () => {
                if (node.statementThread() === undefined) return false;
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
        expect(timing).toMatchObject({ step: 'kill', kill: 'failed' });
        expect(waited).toBeLessThan(1000);
    });

    // mysql2 lets a statement that is out run on after the end of its pool: an abort then
    // finds the pool disconnected, and sends no kill
    it('sends no KILL for an abort after a disconnect(): failed, at once', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, timing, waited } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 5000 }, 'query', () => {
                if (node.statementThread() === undefined) return false;
                cluster.disconnect();
                return true;
            });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(timing).toMatchObject({ step: 'kill', kill: 'failed' });
        expect(waited).toBeLessThan(1000);
    });

    it('gives the kill 10 s at most, also for a call with a longer timeout', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('never answers');

        const { timing, waited } =
            await abortedCall(node, cluster, { killOnAbort: true, timeout: 60000 });

        expect(timing).toMatchObject({ step: 'kill', kill: 'timed out' });
        expect(waited).toBeGreaterThanOrEqual(9900);
        expect(waited).toBeLessThan(12000);
    });

    it('does the same for execute()', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, timing } =
            await abortedCall(node, cluster, { killOnAbort: true }, 'execute');

        expect(error).toBe(reason);
        expect(node.kills().map(kill => kill.sql))
            .toEqual([`KILL QUERY ${node.statementThread()}`]);
        expect(timing).toMatchObject({ step: 'kill', kill: 'killed' });
    });

    it.each([
        ['the option is left out', {}],
        ['the option is false', { killOnAbort: false }]
    ])('sends no KILL and settles at once when %s', async (_name, options) => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, timing, waited } = await abortedCall(node, cluster, options);

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(waited).toBeLessThan(KILL_TAKES / 2);
        expect(timing.step).toBe('statement');
        expect('kill' in timing).toBe(false);
    });

    it('sends no KILL for an abort before the statement went out', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.ignoreUse();
        // the USE never gets an answer: the call is in its prepare step when it aborts
        const { error, reason, timing } = await abortedCall(node, cluster,
            { killOnAbort: true, database: OTHER }, 'query', () => node.used());

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(timing.step).toBe('prepare');
    });

    it('tells "gone" when the node has no such thread any more', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('has no such thread');

        const { error, reason, timing } = await abortedCall(node, cluster, { killOnAbort: true });

        expect(error).toBe(reason);
        expect(timing).toMatchObject({ step: 'kill', kill: 'gone' });
    });

    it('tells "timed out" and settles at the timeout of the call when the KILL gets no answer',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            node.kill('never answers');

            const { error, reason, timing, waited } =
                await abortedCall(node, cluster, { killOnAbort: true, timeout: 400 });

            expect(error).toBe(reason);
            expect(timing).toMatchObject({ step: 'kill', kill: 'timed out' });
            expect(waited).toBeGreaterThanOrEqual(380);
            expect(waited).toBeLessThan(2000);
        });

    it('tells "failed" when no connection to the node opens for the KILL', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, timing } = await abortedCall(node, cluster, { killOnAbort: true },
            'query', () => {
                if (node.statementThread() === undefined) return false;
                node.stop();
                return true;
            });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        expect(timing).toMatchObject({ step: 'kill', kill: 'failed' });
    });

    it.each([
        ['query', 'query: options.killOnAbort must be a boolean'],
        ['execute', 'query: options.killOnAbort must be a boolean']
    ])('refuses a value that is not a boolean in %s', async (call, message) => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const error = await cluster[call](APP_SQL, [],
            { killOnAbort: 'yes', redis: false, timeout: 500 }).catch((e: any) => e);

        expect([error instanceof TypeError, error.message]).toEqual([true, message]);
    });
});

// The killTimeout option: the ms the KILL QUERY of killOnAbort may take, in place of the bound
// that comes from the timeout of the call
describe('killTimeout', () => {
    // a bound no other timer of a call has, so the timer of the kill can be told
    const KILL_HOLD = 4321;

    it.each([
        ['query', { timeout: 0, killTimeout: 1500 }, 1500],
        ['query', { timeout: 400, killTimeout: 10000 }, 10000],
        ['execute', { timeout: 60000, killTimeout: 1 }, 1]
    ] as const)('gives the kill of %s the bound it names, %j', async (call, options, bound) => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);

        const { error, reason, timing } =
            await abortedCall(node, cluster, { killOnAbort: true, ...options }, call);

        expect(error).toBe(reason);
        expect(killQuery).toHaveBeenCalledTimes(1);
        expect(killQuery).toHaveBeenCalledWith(node.statementThread(), bound);
        expect(timing).toMatchObject({ step: 'kill', kill: 'timed out' });
    });

    it.each([
        ['left out', { timeout: 400 }, 400],
        ['left out', { timeout: 0 }, 10000],
        ['null', { timeout: 60000, killTimeout: null }, 10000]
    ])('keeps the bound of the timeout of the call when it is %s, %j',
        async (_name, options, bound) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
                .mockResolvedValue('timed out' as never);

            await abortedCall(node, cluster, { killOnAbort: true, ...options });

            expect(killQuery).toHaveBeenCalledWith(node.statementThread(), bound);
        });

    // A pool called directly skips the check of the cluster: the pool caps the bound itself
    it('caps a killTimeout above 10 s that reached the pool without the check of the cluster',
        async () => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const pool = cluster.pools[0];
            const query = pool.query.bind(pool);
            jest.spyOn(pool, 'query').mockImplementation(
                (sql: any, options: any, outcome: any, call: any) =>
                    query(sql, { ...options, killTimeout: 60000 }, outcome, call));
            const killQuery = jest.spyOn(pool, '_killQuery')
                .mockResolvedValue('timed out' as never);

            await abortedCall(node, cluster, { killOnAbort: true, timeout: 0 });

            expect(killQuery).toHaveBeenCalledWith(node.statementThread(), 10000);
        });

    it('ends the call at the killTimeout when the KILL gets no answer: timed out', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.kill('never answers');

        const { error, reason, timing, waited } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 60000, killTimeout: 300 });

        expect(error).toBe(reason);
        expect(timing).toMatchObject({ step: 'kill', kill: 'timed out' });
        expect(waited).toBeGreaterThanOrEqual(280);
        // well before the 10 s the timeout of the call gives the kill
        expect(waited).toBeLessThan(5000);
    });

    it('is ignored without killOnAbort: no KILL, the call settles at once', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const { error, reason, timing, waited } =
            await abortedCall(node, cluster, { killTimeout: 5000 });

        expect(error).toBe(reason);
        expect(node.kills()).toEqual([]);
        // well before the timeout of the call, 3000
        expect(waited).toBeLessThan(1500);
        expect(timing.step).toBe('statement');
        expect('kill' in timing).toBe(false);
    });

    it('is ignored without a signal', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const result = await cluster.query('DO 1', undefined,
            { killOnAbort: true, killTimeout: 300, redis: false });

        expect(result).toMatchObject({ affectedRows: 0 });
        expect(node.kills()).toEqual([]);
    });

    it.each([
        ['0', 0], ['a negative number', -1], ['a number above 10000', 10001], ['NaN', NaN],
        ['Infinity', Infinity], ['a fraction', 1.5], ['a string', '500'], ['a boolean', true]
    ])('refuses %s in query() and execute() before any node, also without killOnAbort',
        async (_name, killTimeout) => {
            const node = await listen();
            const cluster = await connectCluster(node);

            const refusals = await Promise.all(['query', 'execute'].map(call =>
                cluster[call](APP_SQL, [], { killTimeout, redis: false, timeout: 500 })
                    .catch((e: any) => [e instanceof TypeError, e.message, e.sent])));

            const message =
                'query: options.killTimeout must be an integer from 1 to 10000 or a function';
            expect(refusals).toEqual([[true, message, false], [true, message, false]]);
            expect(node.statementThread()).toBeUndefined();
        });

    // A kill that is out keeps no process alive: the handles of its timers and of the socket
    // of its connection do not hold the event loop. Read while it is out, then the app
    // disconnects, which ends it
    const heldWhileOut = async (node: INode, cluster: any, hang: () => void,
        out: (killer: any) => boolean) => {
        const timers = jest.spyOn(globalThis, 'setTimeout');
        const opens = jest.spyOn(mysql, 'createConnection');
        // the connection of the kill: the one opened with its bound
        const killer = (): any => opens.mock.results.find((_result, at) =>
            (opens.mock.calls[at][0] as any).connectTimeout === KILL_HOLD)?.value;
        let held: unknown = 'never read';

        const { timing } = await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 60000, killTimeout: KILL_HOLD }, 'query', () => {
                if (node.statementThread() === undefined) return false;
                hang();
                until(() => killer() !== undefined && out(killer()), 'the kill').then(() => {
                    const timer = timers.mock.results.find((_result, at) =>
                        timers.mock.calls[at][1] === KILL_HOLD)?.value;
                    const connection = killer();
                    held = {
                        timer: timer?.hasRef(),
                        connectTimer: connection.connectTimeout?.hasRef() ?? 'none',
                        socket: connection.stream._handle?.hasRef()
                    };
                }).catch(error => { held = error; }).finally(() => cluster.disconnect());
                return true;
            });

        expect(timing).toMatchObject({ step: 'kill', kill: 'failed' });
        return held;
    };

    it('keeps no process alive while its KILL is out', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const held = await heldWhileOut(node, cluster, () => node.kill('never answers'),
            () => node.kills().length === 1);

        // mysql2 clears its connect timer once the login ended
        expect(held).toEqual({ timer: false, connectTimer: 'none', socket: false });
    });

    it('keeps no process alive while its login is out', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);

        const held = await heldWhileOut(node, cluster, () => node.hangLogin(),
            killer => killer.connectTimeout !== null);

        expect(node.kills()).toEqual([]);
        expect(held).toEqual({ timer: false, connectTimer: false, socket: false });
    });

    // mysql2's destroy() only ends the writing side of the socket: a node that does not
    // answer would keep it half-open. Read as the call settles, before the event loop turns
    // again: a FIN of the node needs a round trip to close the socket on its own
    it.each([
        ['its KILL gets no answer', (node: INode) => node.kill('never answers')],
        ['its login hangs', (node: INode) => node.hangLogin()]
    ])('destroys the socket of a kill that timed out as the call settles, when %s',
        async (_name, hang) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const opens = jest.spyOn(mysql, 'createConnection');

            const { error, reason, timing } = await abortedCall(node, cluster,
                { killOnAbort: true, timeout: 60000, killTimeout: 300 }, 'query', () => {
                    if (node.statementThread() === undefined) return false;
                    hang(node);
                    return true;
                });
            const killer: any = opens.mock.results.find((_result, at) =>
                (opens.mock.calls[at][0] as any).connectTimeout === 300)?.value;
            const destroyed = killer?.stream.destroyed;

            expect(error).toBe(reason);
            expect(timing).toMatchObject({ step: 'kill', kill: 'timed out' });
            expect(destroyed).toBe(true);
        });
});

// killTimeout as a function: called once as the kill is about to be sent, for the time the call
// has left then
describe('killTimeout as a function', () => {
    it.each([
        ['query', { timeout: 60000 }, 1234],
        // its own value, not the timeout of the call
        ['query', { timeout: 400 }, 2000],
        ['execute', { timeout: 0 }, 1]
    ] as const)('is called once at the kill of %s, with no argument, and gives the bound: %j, %d',
        async (call, options, bound) => {
            const node = await listen();
            const cluster = await connectCluster(node);
            const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
                .mockResolvedValue('timed out' as never);
            const killTimeout = jest.fn(() => bound);
            let callsAtAbort = -1;

            const { error, reason, timing } = await abortedCall(node, cluster,
                { killOnAbort: true, killTimeout, ...options }, call, () => {
                    if (node.statementThread() === undefined) return false;
                    callsAtAbort = killTimeout.mock.calls.length;
                    return true;
                });

            expect(error).toBe(reason);
            expect(callsAtAbort).toBe(0);
            expect(killTimeout.mock.calls).toEqual([[]]);
            expect(killQuery).toHaveBeenCalledWith(node.statementThread(), bound);
            expect(timing).toMatchObject({ step: 'kill', kill: 'timed out' });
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

    it('is not called for an abort before the statement went out', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        node.ignoreUse();
        const killTimeout = jest.fn(() => 1000);

        const { error, reason, timing } = await abortedCall(node, cluster,
            { killOnAbort: true, killTimeout, database: OTHER }, 'query', () => node.used());

        expect(error).toBe(reason);
        expect(timing.step).toBe('prepare');
        expect(killTimeout).not.toHaveBeenCalled();
    });

    // the node never answers an execute(): the row of execute above takes a function too
    it('is taken at the start and not called for a call that resolves', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killTimeout = jest.fn(() => 1000);

        const result = await cluster.query('DO 1', [], {
            signal: new AbortController().signal, killOnAbort: true, killTimeout, redis: false
        });

        expect(result).toMatchObject({ affectedRows: 0 });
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
            expect(killQuery).toHaveBeenCalledWith(node.statementThread(), 400);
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
            expect(killQuery).toHaveBeenCalledWith(node.statementThread(), 400);
            expect(unhandled).not.toHaveBeenCalled();
            const warned = warn.mock.calls.map(([message]: unknown[]) => String(message))
                .filter((message: string) => message.includes('killTimeout'));
            expect(warned).toHaveLength(1);
            expect(warned[0]).toContain('returned [object Promise], not an integer');
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('gives the default bound of a call with no timeout, 10 s, when it throws', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);

        await abortedCall(node, cluster, { killOnAbort: true, timeout: 0, killTimeout: () => {
            throw new Error('no time left');
        } });

        expect(killQuery).toHaveBeenCalledWith(node.statementThread(), 10000);
    });

    it('never gives the kill more than 10 s: a function that returns 60000', async () => {
        const node = await listen();
        const cluster = await connectCluster(node);
        const killQuery = jest.spyOn(cluster.pools[0], '_killQuery')
            .mockResolvedValue('timed out' as never);

        await abortedCall(node, cluster,
            { killOnAbort: true, timeout: 60000, killTimeout: () => 60000 });

        expect(killQuery).toHaveBeenCalledWith(node.statementThread(), 10000);
    });
});

// The "now" of a killTimeout function is the start of the kill: it is called inside the abort()
// of the app, before the connection of the kill is made
describe('killTimeout as a function, at the start of the kill', () => {
    // a bound no other connection is opened with
    const BOUND = 4321;

    it.each(['query', 'execute'] as const)('is called in the abort of %s, before the kill ' +
        'opens its connection', async call => {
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
        const settled = cluster[call](APP_SQL, call === 'execute' ? [] : undefined, {
            signal: controller.signal, redis: false, timeout: 3000, killOnAbort: true, killTimeout
        }).catch((e: unknown) => e);
        await until(() => node.statementThread() !== undefined, 'the statement');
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
