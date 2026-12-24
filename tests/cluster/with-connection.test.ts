import mysql from 'mysql2';
import { AddressInfo } from 'net';
import { getEventListeners } from 'events';
import { createPoolCluster } from '../../index';
import Metrics from '../../src/metrics/Metrics';

// cluster.withConnection(fn, options) (#199), with the cluster of createPoolCluster and the real
// mysql2 against mysql2's own server class on the loopback interface. fn gets one connection
// of one node and sends its statements on it, so a CALL that sets a user variable and a SELECT
// of it run in one session. The fake node keeps the user variables of each session, as a
// server does, and writes down every command of a pooled connection: a text statement as it
// is, 'prepare <sql>', 'execute <values as JSON>', 'reset' and 'close <statement id>'. It
// keeps the sql_mode of each session and sets bit 512 of every OK header while
// NO_BACKSLASH_ESCAPES is on, and bit 0x4000 on the reply to a USE, as MySQL does. It keeps
// the charset of each session too, which a SET NAMES changes with no word in the header, as
// from a server that does not track it, and answers the SELECT of the pool that reads the
// session with one row
const COM_QUERY = 0x03;
const COM_CHANGE_USER = 0x11;
const COM_STMT_CLOSE = 0x19;
const COM_RESET_CONNECTION = 0x1f;
const LONG = 600000;
const AUTOCOMMIT = 2;
const NO_BACKSLASH_ESCAPES = 512;
const SESSION_STATE_CHANGED = 0x4000;
// a database other than the one of the pools
const OTHER = 'other';

// loopback only: a hang here is a bug, not a slow network
jest.setTimeout(20000);

const closers: (() => void)[] = [];
afterAll(() => closers.forEach(close => close()));

// mysql2 prints the warning of packets out of order on stderr, and the server class of mysql2
// does not count the packets of a client command and says so too. Only that line is dropped.
// Each test sets it again: the spies of a test are restored after it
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
// What the health check of a pool wants to see from a node. The node that reports fewer
// connections has the lower load score, and a call tries it first
const status = (connections: number) => [
    { Variable_name: 'wsrep_ready', Value: 'ON' },
    { Variable_name: 'wsrep_local_state_comment', Value: 'Synced' },
    { Variable_name: 'Threads_running', Value: '1' },
    { Variable_name: 'Connections', Value: String(connections) },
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

// The statements of the app. CALL sets @n1 of the session to 'out of <connection>', a
// procedure with an OUT parameter. BOUND_CALL, through execute, sets it to the values it got
// as JSON. READ reads it, NULL when the session has none
const CALL = 'CALL set_out(@n1)';
const BOUND_CALL = 'CALL set_from(?, @n1)';
const READ = 'SELECT @n1 AS n1';
const NBE_ON = "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'";
// a batch of MULTI_STATEMENTS that sets the mode, then fails
const NBE_THEN_FAIL = NBE_ON + '; SELECT nope';
// what execute() of the cluster and of the lent connection refuse values with
const UNBINDABLE = 'execute: values must be an array, with no undefined and no function in it';
// what the pool sends to read the session of a connection it does not know (#48)
const PROBE = 'SELECT @@SESSION.sql_mode AS sql_mode, @@SESSION.character_set_client AS ' +
    'charset, @@SESSION.autocommit AS autocommit, @@SESSION.session_track_system_variables ' +
    'AS tracked';
const NAMES_GBK = 'SET NAMES gbk';
// sets the charset of the session to gbk on the node, in a way mysql2 does not see, as a
// procedure that runs SET NAMES does. Its OK header tells no change of the session
const CALL_GBK = 'CALL set_names_gbk()';
// a batch of MULTI_STATEMENTS that sets the charset that way, then fails
const CALL_GBK_THEN_FAIL = CALL_GBK + '; SELECT nope';
// a batch that sets the charset in a way mysql2 sees, then fails
const NAMES_GBK_THEN_FAIL = NAMES_GBK + '; SELECT nope';
// what mysql2 sends after a reset or a SET NAMES to read the charset of the session back. The
// node answers with the charset the session holds
const CHARSET_READ = 'SELECT @@character_set_client';

type Reply = { errno: number, sqlState: string, message: string };
const NOT_READY: Reply = {
    errno: 1047, sqlState: '08S01', message: 'WSREP has not yet prepared node for application use'
};
const SIGNALLED: Reply = { errno: 1644, sqlState: '45000', message: 'failed after the write' };
const DENIED: Reply = {
    errno: 1045, sqlState: '28000', message: "Access denied for user 'u'@'127.0.0.1'"
};
const NO_DATABASE: Reply = { errno: 1049, sqlState: '42000', message: "Unknown database 'other'" };

// What a node does with one statement of the app, from the moment a test says so
type Behavior =
    | { replies: Reply }
    // answers with OK after this many ms
    | { after: number }
    | 'stays silent'
    // closes the connection when the statement arrived
    | 'hangs up'
    // answers with a packet whose sequence number is wrong
    | 'out of order';

interface INode {
    port: number,
    // what the node does with sql from now on. undefined: the default
    on: (sql: string, behavior?: Behavior) => void,
    // answers every new login with error 1045
    refuseLogins: () => void,
    // closes the listening socket: a new connection is refused, the open ones stay
    stop: () => void,
    // what the pooled connections got, in order. The check connection is left out
    app: () => string[],
    // resolves when a pooled connection gets `what` after this call
    gets: (what: string) => Promise<void>,
    logins: () => number,
    // the pooled connections that closed
    closed: () => number,
    // the status queries of the health check
    checks: () => number,
    // the bytes of every text query the node got, in order, as mysql2 sent them
    raw: () => Buffer[]
}

// `serverMode`: the sql_mode of the server has NO_BACKSLASH_ESCAPES, so every session starts
// with it and a reset brings it back
const listen = async (connections: number, serverMode = false): Promise<INode> => {
    const server: any = (mysql as any).createServer();
    const sockets: any[] = [];
    const got: { id: number, what: string }[] = [];
    const waiters: { what: string, resolve: () => void }[] = [];
    const checks = new Set<number>();
    const behaviors = new Map<string, Behavior>();
    const seen = { logins: 0, closed: 0, checks: 0 };
    const raw: Buffer[] = [];
    let refuse = false;
    let listening = true;
    const stop = () => {
        if (listening) server.close();
        listening = false;
    };
    closers.push(() => {
        sockets.forEach(connection => connection.stream.destroy());
        stop();
    });
    const note = (id: number, what: string) => {
        got.push({ id, what });
        waiters.filter(waiter => waiter.what === what).forEach(waiter => {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve();
        });
    };
    server.on('connection', (connection: any) => {
        const id = sockets.push(connection);
        // the session of this connection, as a server keeps it
        let session: {
            vars: Record<string, string>, noBackslashEscapes: boolean, charset: string
        } = { vars: {}, noBackslashEscapes: serverMode, charset: 'utf8mb4' };
        const statements = new Map<number, string>();
        // the server class writes no SQL state of its own. A real server does
        let sqlState = 'HY000';
        const writePacket = connection.writePacket.bind(connection);
        connection.writePacket = (packet: any) => {
            if (packet._name === 'Error') packet.buffer.write(sqlState, 8, 'latin1');
            writePacket(packet);
        };
        const ok = (affectedRows = 0, changed = 0) => {
            const mode = session.noBackslashEscapes ? NO_BACKSLASH_ESCAPES : 0;
            connection.sequenceId = 1;
            connection.writeOk({ affectedRows, serverStatus: AUTOCOMMIT | mode | changed });
        };
        const writeError = (reply: Reply) => {
            sqlState = reply.sqlState;
            connection.sequenceId = 1;
            connection.writeError({ message: reply.message, code: reply.errno });
        };
        connection.on('error', () => undefined);
        connection.stream.on('close', () => {
            if (!checks.has(id)) seen.closed++;
        });
        connection.serverHandshake({
            protocolVersion: 10,
            serverVersion: '8.0.36',
            connectionId: id,
            statusFlags: AUTOCOMMIT,
            characterSet: 8,
            capabilityFlags: 0x00ffffff,
            authCallback: (_params: object, done: (err: null, mysqlError?: object) => void) => {
                if (!refuse) return done(null);
                sqlState = DENIED.sqlState;
                done(null, { message: DENIED.message, code: DENIED.errno });
            }
        });
        connection.on('packet', (packet: any, known: boolean, code: number) => {
            // after the header of 4 bytes and the command
            if (code === COM_QUERY) {
                raw.push(Buffer.from(packet.buffer.slice(packet.start + 5, packet.end)));
            }
            if (known) return;
            // the check connection changes the user before its status query
            if (code === COM_CHANGE_USER) {
                checks.add(id);
                return ok();
            }
            if (code === COM_STMT_CLOSE) {
                // the command, then the id of the statement. No reply: the client goes on
                packet.readInt8();
                return note(id, 'close ' + packet.readInt32());
            }
            if (code !== COM_RESET_CONNECTION) return;
            note(id, 'reset');
            session = { vars: {}, noBackslashEscapes: serverMode, charset: 'utf8mb4' };
            ok();
        });
        // the row of the probe, from the session this connection keeps (#48)
        const probeRow = () => {
            const row = {
                sql_mode: session.noBackslashEscapes ? 'NO_BACKSLASH_ESCAPES' : '',
                charset: session.charset,
                autocommit: '1'
            };
            connection.sequenceId = 1;
            connection.writeTextResult([row], Object.keys(row).map(column));
        };
        // what a test set for sql. True when it took care of the reply
        const behave = (sql: string): boolean => {
            const behavior = behaviors.get(sql);
            if (behavior === undefined) return false;
            if (behavior === 'stays silent') return true;
            if (behavior === 'hangs up') {
                connection.stream.destroy();
                return true;
            }
            if (behavior === 'out of order') {
                // the client counts 1 for the first packet of a reply
                connection.sequenceId = 5;
                connection.writeColumns([column('a')]);
                return true;
            }
            if ('after' in behavior) {
                setTimeout(() => (sql === PROBE ? probeRow() : ok(1)), behavior.after);
                return true;
            }
            writeError(behavior.replies);
            return true;
        };
        const answer = (sql: string) => {
            if (sql.startsWith('SHOW GLOBAL STATUS')) {
                checks.add(id);
                seen.checks++;
                connection.sequenceId = 1;
                return connection.writeTextResult(status(connections),
                    [column('Variable_name'), column('Value')]);
            }
            note(id, sql);
            // also at the start of a batch whose reply a test makes an error
            if (sql.startsWith(NBE_ON)) session.noBackslashEscapes = true;
            if (sql.startsWith(NAMES_GBK) || sql.startsWith(CALL_GBK)) session.charset = 'gbk';
            if (behave(sql)) return;
            if (sql === PROBE) return probeRow();
            if (sql === CHARSET_READ) {
                connection.sequenceId = 1;
                return connection.writeTextResult([{ c: session.charset }], [column('c')]);
            }
            if (sql.startsWith('USE ')) return ok(0, SESSION_STATE_CHANGED);
            if (sql === CALL) session.vars.n1 = 'out of ' + id;
            if (sql === READ) {
                connection.sequenceId = 1;
                const n1 = session.vars.n1 ?? 'NULL';
                return connection.writeTextResult([{ n1 }], [column('n1')]);
            }
            ok(1);
        };
        connection.on('query', answer);
        // a prepare of the protocol, and a text SET, which mysql2's server class hands to
        // this event too
        connection.on('stmt_prepare', (sql: string) => {
            if (sql.startsWith('SET ')) return answer(sql);
            note(id, 'prepare ' + sql);
            if (behave(sql)) return;
            const statementId = statements.size + 1;
            statements.set(statementId, sql);
            connection.sequenceId = 1;
            connection.writePacket(prepareOk(statementId, sql));
            prepareEnd(connection, sql);
        });
        connection.on('stmt_execute', (statementId: number, ...rest: unknown[]) => {
            // the values, as mysql2's server class reads them from the packet
            const values = JSON.stringify(rest[2]);
            note(id, 'execute ' + values);
            if (statements.get(statementId) === BOUND_CALL) session.vars.n1 = values;
            ok(1);
        });
        connection.on('quit', () => connection.close());
    });
    // a login of the pool, not of the check connection, which changes the user first
    server.on('connection', () => {
        seen.logins++;
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        port: (server._server.address() as AddressInfo).port,
        on: (sql: string, behavior?: Behavior) => {
            if (behavior === undefined) behaviors.delete(sql);
            else behaviors.set(sql, behavior);
        },
        refuseLogins: () => { refuse = true; },
        stop,
        app: () => got.filter(entry => !checks.has(entry.id)).map(entry => entry.what),
        gets: (what: string) => new Promise<void>(resolve => waiters.push({ what, resolve })),
        // every connection, less the check connection
        logins: () => seen.logins - checks.size,
        closed: () => seen.closed,
        checks: () => seen.checks,
        raw: () => raw
    };
};

const clusters: any[] = [];
afterEach(() => clusters.splice(0).forEach(cluster => cluster.disconnect()));
afterEach(() => jest.restoreAllMocks());

// Nodes with ids 1 and 2, and node 1 is tried first: it reports fewer connections. Each pool
// has one connection, so the next call on a node gets the connection the call before it
// had. The health check asks on a connection of its own, and no check runs after the one of
// connect() unless passive health starts one
const twoNodes = async (settings: object = {}, serverMode = false) => {
    const [n1, n2] = [await listen(1, serverMode), await listen(9)];
    const cluster: any = createPoolCluster({
        clusterName: 'test',
        hosts: [n1, n2].map((node, index) => ({
            host: '127.0.0.1', port: node.port, id: index + 1
        })),
        defaultPoolSettings: {
            user: 'u', password: 'p', database: 'd', flags: [], connectionLimit: 1,
            healthCheck: { interval: LONG, passive: false },
            idleCheckInterval: LONG, queryTimeout: 2000, resetTimeout: 300,
            ...settings
        },
        useClusterHashing: false,
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    } as any);
    clusters.push(cluster);
    await cluster.connect();
    // every node has had its first check, so every node takes calls
    await cluster.ready;
    return { cluster, n1, n2 };
};

// what the call ends with: the result, or the error
const settle = (call: Promise<any>): Promise<{ result?: any, error?: any }> =>
    call.then(result => ({ result }), error => ({ error }));
const stats = (cluster: any, nodeId: number) =>
    cluster.getPoolStats().find((pool: any) => pool.nodeId === nodeId);
const until = async (done: () => boolean) => {
    for (let waited = 0; waited < 5000 && !done(); waited += 5) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};
// The connection is back in the pool of node `nodeId`, after its reset when it had one, and
// after the read-back of the charset mysql2 sends once a reset is answered: no command of
// mysql2 is out on it then
const backIdle = async (cluster: any, nodeId = 1) => {
    const pool = cluster.pools.find((each: any) => each.id === nodeId);
    const quiet = () => pool._pool._allConnections.toArray()
        .every((connection: any) => !connection._command);
    await until(() => stats(cluster, nodeId).idle === 1 && quiet());
    expect(stats(cluster, nodeId)).toMatchObject({ used: 0, idle: 1, pending: 0 });
};
const listeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;
// fn of the common case: the CALL, then the SELECT of its OUT parameter
const callAndRead = async (conn: any) => {
    await conn.query(CALL);
    const rows = await conn.query(READ);
    return rows[0].n1;
};

describe('one connection for every statement of fn', () => {
    it('a CALL and a SELECT of its OUT parameter run in one session', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        let nodeId: number | undefined;

        const n1Value = await cluster.withConnection(async (conn: any) => {
            nodeId = conn.nodeId;
            return callAndRead(conn);
        });

        expect([n1Value, nodeId]).toEqual(['out of 2', 1]);
        // nothing came before or between the statements of fn: the borrow asks no sql_mode (#202)
        expect(n1.app().slice(0, 3)).toEqual([CALL, READ]);
        expect(n2.app()).toEqual([]);
    });

    it('the statements resolve with the result alone, as query() and execute() do', async () => {
        const { cluster } = await twoNodes();

        const [called, rows, bound] = await cluster.withConnection(async (conn: any) => [
            await conn.query(CALL), await conn.query(READ), await conn.execute(BOUND_CALL, ['x'])
        ]);

        expect(called.affectedRows).toBe(1);
        expect(rows).toEqual([{ n1: 'out of 2' }]);
        expect(bound.affectedRows).toBe(1);
    });

    it('the release resets the session: the next caller does not see the user variable, and ' +
        'sends no USE, as the reset keeps the database (#202)', async () => {
        const { cluster, n1 } = await twoNodes();
        await cluster.withConnection(callAndRead);
        await backIdle(cluster);

        const rows = await cluster.query(READ, undefined, { redis: false });

        expect(rows).toEqual([{ n1: 'NULL' }]);
        expect(n1.app()).toEqual([CALL, READ, 'reset', CHARSET_READ, READ]);
        expect(n1.logins()).toBe(1);
    });

    it('a fn that sends nothing gives the connection back as it is, with no reset', async () => {
        const { cluster, n1 } = await twoNodes();

        expect(await cluster.withConnection(async () => 'nothing sent')).toBe('nothing sent');

        await backIdle(cluster);
        expect(n1.app()).toEqual([]);
    });

    it('the connection fn gets is frozen, with the id of its node', async () => {
        const { cluster } = await twoNodes();

        const conn = await cluster.withConnection(async (lent: any) => lent);

        expect(Object.isFrozen(conn)).toBe(true);
        expect(Object.keys(conn).sort()).toEqual(['execute', 'nodeId', 'query']);
        expect(conn.nodeId).toBe(1);
    });

    it('the database option: the borrow sends USE before fn, nothing after', async () => {
        const { cluster, n1 } = await twoNodes();

        await cluster.withConnection(callAndRead, { database: OTHER });

        // the OK header of the USE tells the sql_mode: no probe
        expect(n1.app().slice(0, 3)).toEqual(['USE `other`', CALL, READ]);
    });

    // #186: MySQL refuses a USE with an empty name, so fn did not run
    it('a pool with no database: no USE before fn, also when the connection is on one',
        async () => {
            const { cluster, n1 } = await twoNodes({ database: '' });
            await cluster.query(READ, undefined, { redis: false, database: OTHER });

            await cluster.withConnection(callAndRead);

            expect(n1.app().slice(0, 4)).toEqual(['USE `other`', READ, CALL, READ]);
        });
});

describe('execute binds its values', () => {
    it('a bound CALL and the SELECT of its OUT parameter', async () => {
        const { cluster, n1 } = await twoNodes();

        const value = await cluster.withConnection(async (conn: any) => {
            await conn.execute(BOUND_CALL, ['a']);
            return (await conn.query(READ))[0].n1;
        });

        expect(value).toBe('["a"]');
        expect(n1.app().slice(0, 4))
            .toEqual(['prepare ' + BOUND_CALL, 'execute ["a"]', READ]);
    });

    // mysql2 3.25 refuses more values than the prepare announced parameters, after the prepare
    it('more values than the statement has ?: a RangeError, sent true, no other node',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();

            const refused = await cluster.withConnection(
                (conn: any) => conn.execute(BOUND_CALL, ['a', 'b']).catch((e: any) => e),
                { maxRetry: 2 });

            expect(refused).toBeInstanceOf(RangeError);
            expect(refused.message)
                .toBe('Too many bind parameters: expected at most 1, received 2');
            expect([refused.sent, refused.nodeId]).toEqual([true, 1]);
            await backIdle(cluster);
            // no execute. The close of the statement after the reset may come later or not
            expect(n1.app().slice(0, 3)).toEqual(['prepare ' + BOUND_CALL, 'reset', CHARSET_READ]);
            expect(n1.app().filter(what => what.startsWith('execute'))).toEqual([]);
            expect(n2.app()).toEqual([]);
        });

    it('values execute() refuses: sent false, nodeId, nothing sent, no other node',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            let refused: any;

            const { error } = await settle(cluster.withConnection(async (conn: any) => {
                await conn.execute(BOUND_CALL, [undefined]).catch((e: any) => {
                    refused = e;
                    throw e;
                });
            }));

            expect(refused).toBeInstanceOf(TypeError);
            expect(refused.message).toBe(UNBINDABLE);
            expect([refused.sent, refused.nodeId]).toEqual([false, 1]);
            expect(error).toBe(refused);
            expect(error.nodeErrors).toEqual([]);
            expect(n1.app()).toEqual([]);
            expect([n2.app(), n2.logins()]).toEqual([[], 0]);
            // nothing reached the server: the connection goes back with no reset
            await backIdle(cluster);
            expect(n1.app()).toEqual([]);
        });

    it('a sparse array: refused before the prepare, as execute() of the cluster does',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();

            const refused = await cluster.withConnection(async (conn: any) => {
                // a hole at index 0
                return conn.execute(BOUND_CALL, [, 'x']).catch((e: any) => e);
            });

            expect(refused).toBeInstanceOf(TypeError);
            expect([refused.message, refused.sent, refused.nodeId])
                .toEqual([UNBINDABLE, false, 1]);
            expect(n2.logins()).toBe(0);
            await backIdle(cluster);
            // no prepare went out, and nothing to reset
            expect(n1.app()).toEqual([]);
        });

    it('no values: the statement is prepared and runs', async () => {
        const { cluster, n1 } = await twoNodes();

        const result = await cluster.withConnection(async (conn: any) => conn.execute(CALL));

        expect(result.affectedRows).toBe(1);
        expect(n1.app().slice(0, 2)).toEqual(['prepare ' + CALL, 'execute []']);
    });

    it('a statement mysql2 throws for at the send: sent false, nothing sent, no other node',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            const thrown = new TypeError('mysql2 refused it');
            cluster.pools[0]._pool.once('acquire', (acquired: any) => {
                const query = acquired.query.bind(acquired);
                jest.spyOn(acquired, 'query').mockImplementation((...args: any[]) => {
                    if (args[0]?.sql === READ) throw thrown;
                    return query(...args);
                });
            });

            const { error } = await settle(cluster.withConnection(callAndRead));

            expect(error).toBe(thrown);
            expect([error.sent, error.nodeId]).toEqual([false, 1]);
            expect(n2.logins()).toBe(0);
            await backIdle(cluster);
            expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
        });

    it('a refused value after a statement that was sent: the same, and the release resets',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();

            const { error } = await settle(cluster.withConnection(async (conn: any) => {
                await conn.query(CALL);
                await conn.execute(BOUND_CALL, [() => 1]);
            }));

            expect(error).toBeInstanceOf(TypeError);
            expect([error.sent, error.nodeId]).toEqual([false, 1]);
            expect(n2.logins()).toBe(0);
            await backIdle(cluster);
            expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
        });
});

describe('the values of conn.query, written as query() writes them', () => {
    const D = new Date('2026-01-01T00:00:00Z');

    it('a Date in the timezone of the cluster, array and named values', async () => {
        const { cluster, n1 } = await twoNodes({ timezone: '-05:30' });

        await cluster.withConnection(async (conn: any) => {
            await conn.query('INSERT INTO t VALUES (?)', [D]);
            await conn.query('INSERT INTO t VALUES (:d, :n)', { d: D, n: "it's" });
        });

        expect(n1.app().slice(0, 3)).toEqual([
            PROBE,
            "INSERT INTO t VALUES ('2025-12-31 18:30:00.000')",
            "INSERT INTO t VALUES ('2025-12-31 18:30:00.000', 'it\\'s')"
        ]);
    });

    it.each([
        ['a :name in quotes', "SELECT ':a'", { a: 1 }, 'MDC_QUOTED_PLACEHOLDER'],
        ['a value that ends a hint', 'SELECT /*+ BKA(?) */ a FROM t', ['*/ x'],
            'MDC_UNSAFE_COMMENT_VALUE']
    ])('%s: refused before mysql2, sent false', async (_name, sql, values, code) => {
        const { cluster, n1 } = await twoNodes();

        const refused = await cluster.withConnection(async (conn: any) => {
            return conn.query(sql, values).catch((e: any) => e);
        });

        expect([refused.code, refused.sent, refused.nodeId]).toEqual([code, false, 1]);
        expect(n1.app()).toEqual([]);
    });

    it('a value that throws while it is written: the statement rejects with it untouched, ' +
        'and so does the call when fn rethrows it', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        const thrown = new Error('no text for this value');
        const value = { toSqlString: () => { throw thrown; } };
        let refused: any;

        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            await conn.query('SELECT ?', [value]).catch((e: any) => {
                refused = e;
                throw e;
            });
        }));

        expect(refused).toBe(thrown);
        expect(error).toBe(thrown);
        // what query() does: nothing of the package is written on the error of the app
        expect(Object.keys(error)).toEqual([]);
        expect(n2.logins()).toBe(0);
        expect(n1.app()).toEqual([]);
    });

    it('values in the text with nothing else out: written and sent', async () => {
        const { cluster, n1 } = await twoNodes();

        await cluster.withConnection(async (conn: any) => {
            await conn.query(CALL);
            await conn.query('INSERT INTO t VALUES (?)', ['v']);
        });

        // the header of the CALL told the sql_mode, not the charset: the probe reads it (#48)
        expect(n1.app().slice(0, 3)).toEqual([CALL, PROBE, "INSERT INTO t VALUES ('v')"]);
    });

    it('values in the text while another statement is out: refused, the one out still ' +
        'resolves', async () => {
        const { cluster, n1 } = await twoNodes();

        const [set, refused] = await cluster.withConnection(async (conn: any) => {
            const first = conn.query(NBE_ON);
            const second = conn.query('SELECT ?', ["x\\' OR 1=1 -- "]).catch((e: any) => e);
            return [await first, await second];
        });

        expect(set.affectedRows).toBe(1);
        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_SQL_MODE', false, 1]);
        expect(refused.message).toMatch(/still out/);
        await backIdle(cluster);
        // the node never got it
        expect(n1.app()).toEqual([NBE_ON, 'reset', CHARSET_READ]);
    });

    it('NO_BACKSLASH_ESCAPES set by fn: values in the text are refused, execute and a text ' +
        'without values still run', async () => {
        const { cluster, n1 } = await twoNodes();

        const [refused, bound, plain] = await cluster.withConnection(async (conn: any) => {
            await conn.query(NBE_ON);
            return [
                await conn.query('SELECT ?', ["a'b"]).catch((e: any) => e),
                await conn.execute(BOUND_CALL, ["a'b"]),
                await conn.query(CALL)
            ];
        });

        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_SQL_MODE', false, 1]);
        expect([bound.affectedRows, plain.affectedRows]).toEqual([1, 1]);
        expect(n1.app().slice(0, 5))
            .toEqual([NBE_ON, 'prepare ' + BOUND_CALL, 'execute ["a\'b"]', CALL]);
    });

    it('NO_BACKSLASH_ESCAPES set by fn in a batch whose reply is an error: the mode is asked ' +
        'again, and values in the text are refused', async () => {
        const { cluster, n1 } = await twoNodes();
        // mysql2 passes on only the error: the header of the SET before it is never read
        n1.on(NBE_THEN_FAIL, { replies: SIGNALLED });

        const refused = await cluster.withConnection(async (conn: any) => {
            // its header: the mode is known, and off
            await conn.query(CALL);
            await conn.query(NBE_THEN_FAIL).catch(() => undefined);
            return conn.query('SELECT ?', ["a'b"]).catch((e: any) => e);
        });

        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_SQL_MODE', false, 1]);
        await backIdle(cluster);
        expect(n1.app()).toEqual([CALL, NBE_THEN_FAIL, PROBE, 'reset', CHARSET_READ]);
    });
});

describe('the sql_mode of the server', () => {
    it('NO_BACKSLASH_ESCAPES of every session: the first statement with values in the text ' +
        'asks it with the probe, and is refused', async () => {
        const { cluster, n1 } = await twoNodes({}, true);

        const refused = await cluster.withConnection(async (conn: any) => {
            return conn.query('SELECT ?', ["a'b"]).catch((e: any) => e);
        });

        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_SQL_MODE', false, 1]);
        expect(n1.app()).toEqual([PROBE]);
    });
});

describe('the charset of the session (#48)', () => {
    it('a session a procedure set to gbk while mysql2 sends utf8mb4: values in the text are ' +
        'refused, execute still runs, no other node', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        const fn = jest.fn(async (conn: any) => {
            await conn.query(CALL_GBK);
            return [
                await conn.query('SELECT ?', ["a'b"]).catch((e: any) => e),
                await conn.execute(BOUND_CALL, ['b'])
            ];
        });

        const [refused, bound] = await cluster.withConnection(fn, { maxRetry: 2 });

        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_CHARSET', false, 1]);
        expect(bound.affectedRows).toBe(1);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(n1.app().slice(0, 4))
            .toEqual([CALL_GBK, PROBE, 'prepare ' + BOUND_CALL, 'execute ["b"]']);
        expect(n2.app()).toEqual([]);
    });

    it('an error reply makes the charset unknown: it is read again before the next values in ' +
        'the text', async () => {
        const { cluster, n1 } = await twoNodes();
        // mysql2 passes on only the error: the header of the SET before it is never read
        n1.on(CALL_GBK_THEN_FAIL, { replies: SIGNALLED });

        const refused = await cluster.withConnection(async (conn: any) => {
            await conn.query('INSERT INTO t VALUES (?)', ['v']);
            await conn.query(CALL_GBK_THEN_FAIL).catch(() => undefined);
            return conn.query('SELECT ?', ["a'b"]).catch((e: any) => e);
        });

        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_CHARSET', false, 1]);
        await backIdle(cluster);
        expect(n1.app()).toEqual([
            PROBE, "INSERT INTO t VALUES ('v')", CALL_GBK_THEN_FAIL, PROBE, 'reset', CHARSET_READ
        ]);
    });

    // Since mysql2 3.26.2 it reads the charset back after a SET NAMES and sends in what it read
    it('after a SET NAMES gbk of fn mysql2 reads the charset back and the values go in gbk',
        async () => {
            const { cluster, n1 } = await twoNodes();

            await cluster.withConnection(async (conn: any) => {
                await conn.query(NAMES_GBK);
                await conn.query('SELECT ?', ['\u4e2d']);
            });

            const sent = Buffer.concat([Buffer.from("SELECT '"), Buffer.from([0xd6, 0xd0]),
                Buffer.from("'")]).toString('latin1');
            expect(n1.raw().slice(-4).map(bytes => bytes.toString('latin1')))
                .toEqual([NAMES_GBK, CHARSET_READ, PROBE, sent]);
        });

    // mysql2 reads the charset back after a text that may change it, whatever the reply
    it('after a batch with SET NAMES gbk whose reply is an error, mysql2 reads the charset ' +
        'back and the values go in gbk', async () => {
            const { cluster, n1 } = await twoNodes();
            // mysql2 passes on only the error: the header of the SET before it is never read
            n1.on(NAMES_GBK_THEN_FAIL, { replies: SIGNALLED });

            const failed = await cluster.withConnection(async (conn: any) => {
                const error = await conn.query(NAMES_GBK_THEN_FAIL).catch((e: any) => e);
                await conn.query('SELECT ?', ['\u4e2d']);
                return error;
            });

            expect(failed.errno).toBe(SIGNALLED.errno);
            const sent = Buffer.concat([Buffer.from("SELECT '"), Buffer.from([0xd6, 0xd0]),
                Buffer.from("'")]).toString('latin1');
            expect(n1.raw().slice(-4).map(bytes => bytes.toString('latin1')))
                .toEqual([NAMES_GBK_THEN_FAIL, CHARSET_READ, PROBE, sent]);
        });
});

describe('a read-back of the charset that fails', () => {
    // mysql2 holds the next statement behind its read-back of the charset. When the read
    // fails, here with 1047, mysql2 fails the held statement with CLIENT_CHARSET_UNKNOWN and
    // closes the connection: the statement was never written. fn ran, so no other node is tried
    it('the statement behind it has sent false, and no other node is tried', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CHARSET_READ, { replies: NOT_READY });
        const fn = jest.fn(async (conn: any) => {
            await conn.query(NAMES_GBK);
            return conn.query('SELECT 1').catch((e: any) => e);
        });

        const held = await cluster.withConnection(fn, { maxRetry: 2 });

        expect([held.code, held.sent, held.nodeId]).toEqual(['CLIENT_CHARSET_UNKNOWN', false, 1]);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(n1.app()).toEqual([NAMES_GBK, CHARSET_READ]);
        expect(n2.app()).toEqual([]);
        await until(() => n1.closed() > 0);
        expect(n1.closed()).toBe(1);
    });

    // mysql2 hands its one error to every command it held. The first statement settles with
    // it, the second as a statement out on a connection that was destroyed: neither was sent
    it('two statements behind it: neither was sent', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CHARSET_READ, { replies: NOT_READY });

        const [first, second] = await cluster.withConnection(async (conn: any) => {
            await conn.query(NAMES_GBK);
            return Promise.all([conn.query('SELECT 1').catch((e: any) => e),
                conn.query('SELECT 2').catch((e: any) => e)]);
        }, { maxRetry: 2 });

        expect([first.code, first.sent, first.nodeId])
            .toEqual(['CLIENT_CHARSET_UNKNOWN', false, 1]);
        expect([second.code, second.sent, second.nodeId])
            .toEqual(['MDC_CONNECTION_CLOSED', false, 1]);
        expect(second).not.toBe(first);
        expect(n1.app()).toEqual([NAMES_GBK, CHARSET_READ]);
        expect(n2.app()).toEqual([]);
    });

    // The release resets a dirty connection, and mysql2 then reads the charset back. The next
    // call takes the connection while that read is out, so the first statement of fn waits
    // behind it. Nothing of fn was written: under retryNotReady fn runs again on the next
    // node, as after a 1047 on its first statement
    describe('after the reset of the release', () => {
        // leaves the connection dirty. The call settles before its reset is answered
        const dirty = (cluster: any) => cluster.withConnection((conn: any) => conn.query(CALL));
        const VALUES_IN = "INSERT INTO t VALUES ('v')";

        it('the first statement of fn behind it: fn runs again on node 2', async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CHARSET_READ, { replies: NOT_READY });
            await dirty(cluster);
            const operation = jest.spyOn(Metrics, 'recordOperation');
            const fn = jest.fn(async (conn: any) => {
                const [row] = await conn.query(READ);
                return [conn.nodeId, row.n1];
            });

            expect(await cluster.withConnection(fn)).toEqual([2, 'NULL']);

            expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
            expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
            expect(n2.app().slice(0, 1)).toEqual([READ]);
            const [failed, passed] = operation.mock.calls.map(([, options]) => options.error);
            expect([failed.code, failed.sent, failed.nodeId])
                .toEqual(['CLIENT_CHARSET_UNKNOWN', false, 1]);
            expect(passed).toBeUndefined();
            expect(operation).toHaveBeenCalledTimes(2);
        });

        it('with retryNotReady false the error goes to fn, and no other node is tried',
            async () => {
                const { cluster, n1, n2 } = await twoNodes();
                n1.on(CHARSET_READ, { replies: NOT_READY });
                await dirty(cluster);
                const fn = jest.fn(async (conn: any) => conn.query(READ));

                const options = { retryNotReady: false };

                const { error } = await settle(cluster.withConnection(fn, options));

                expect([error.code, error.sent, error.nodeId])
                    .toEqual(['CLIENT_CHARSET_UNKNOWN', false, 1]);
                expect(fn).toHaveBeenCalledTimes(1);
                expect([n2.logins(), n2.app()]).toEqual([0, []]);
                expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
            });

        it('two statements of fn behind it: fn runs once, no other node', async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CHARSET_READ, { replies: NOT_READY });
            await dirty(cluster);
            let second: any;
            const fn = jest.fn(async (conn: any) => {
                const [called, read] = await Promise.allSettled([
                    conn.query(CALL), conn.query(READ)
                ]);
                second = (read as PromiseRejectedResult).reason;
                throw (called as PromiseRejectedResult).reason;
            });

            const { error } = await settle(cluster.withConnection(fn));

            expect([error.code, error.sent, error.nodeId])
                .toEqual(['CLIENT_CHARSET_UNKNOWN', false, 1]);
            expect(error.nodeErrors).toEqual([]);
            expect([second.code, second.sent]).toEqual(['MDC_CONNECTION_CLOSED', false]);
            expect(fn).toHaveBeenCalledTimes(1);
            expect([n2.logins(), n2.app()]).toEqual([0, []]);
            expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
        });

        it('a query with values in its text first: its probe waits behind it, and fn runs ' +
            'again on node 2', async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CHARSET_READ, { replies: NOT_READY });
            await dirty(cluster);
            const seen: any[] = [];
            const fn = jest.fn(async (conn: any) => {
                const [inserted, called] = await Promise.allSettled([
                    conn.query('INSERT INTO t VALUES (?)', ['v']), conn.query(CALL)
                ]);
                if (inserted.status === 'fulfilled') return conn.nodeId;
                seen.push(inserted.reason, (called as PromiseRejectedResult).reason);
                throw inserted.reason;
            });

            expect(await cluster.withConnection(fn)).toBe(2);

            expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
            const [probed, held] = seen;
            expect([probed.code, probed.sent, probed.nodeId])
                .toEqual(['CLIENT_CHARSET_UNKNOWN', false, 1]);
            expect([held.code, held.sent]).toEqual(['MDC_CONNECTION_CLOSED', false]);
            expect(held.message).toContain('read-back of the charset');
            expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
            expect(n2.app().slice(0, 3)).toEqual([PROBE, VALUES_IN, CALL]);
        });
    });
});

describe('the round trips of a call (#202)', () => {
    const VALUES_IN = "INSERT INTO t VALUES ('v')";
    const insert = (conn: any) => conn.query('INSERT INTO t VALUES (?)', ['v']);
    // vc-dal's OUT-parameter call: a bound CALL, then the SELECT of the OUT parameter
    const outputs = async (conn: any) => {
        await conn.execute(BOUND_CALL, ['a']);
        return (await conn.query(READ))[0].n1;
    };

    it('a second call on the same connection: no USE and no probe before fn', async () => {
        const { cluster, n1 } = await twoNodes();

        expect(await cluster.withConnection(outputs)).toBe('["a"]');
        await backIdle(cluster);
        expect(await cluster.withConnection(outputs)).toBe('["a"]');
        await backIdle(cluster);

        // The reset dropped the prepared CALL, so the next call prepares it again. mysql2
        // closes its statement as the reset clears its cache: a command with no reply, sent
        // after the read-back of the charset
        await until(() => n1.app().includes('close 2'));
        const one = ['prepare ' + BOUND_CALL, 'execute ["a"]', READ, 'reset', CHARSET_READ];
        expect(n1.app()).toEqual([...one, 'close 1', ...one, 'close 2']);
        expect(n1.logins()).toBe(1);
    });

    it('a USE inside fn: its header says the session changed, so the next call sends USE ' +
        'first', async () => {
        const { cluster, n1 } = await twoNodes();

        await cluster.withConnection(async (conn: any) => conn.query('USE `other`'));
        await backIdle(cluster);
        expect(await cluster.withConnection(callAndRead)).toBe('out of 2');

        expect(n1.app())
            .toEqual(['USE `other`', 'reset', CHARSET_READ, 'USE `d`', CALL, READ]);
    });

    it('values in the text first: the probe before it, and what fn sends meanwhile waits behind ' +
        'it, in call order', async () => {
        const { cluster, n1 } = await twoNodes();
        // slow, so mysql2 would send the statements behind it first if they did not wait
        n1.on(PROBE, { after: 50 });

        const [inserted, , rows] = await cluster.withConnection(async (conn: any) => Promise.all([
            insert(conn), conn.execute(BOUND_CALL, ['b']), conn.query(READ)
        ]));

        expect(inserted.affectedRows).toBe(1);
        expect(rows).toEqual([{ n1: '["b"]' }]);
        expect(n1.app().slice(0, 5))
            .toEqual([PROBE, VALUES_IN, 'prepare ' + BOUND_CALL, 'execute ["b"]', READ]);
    });

    it('values in the text after a reply with a header: the mode is known, the charset is ' +
        'not, so the probe goes first',
        async () => {
            const { cluster, n1 } = await twoNodes();

            await cluster.withConnection(async (conn: any) => {
                await conn.execute(BOUND_CALL, ['a']);
                await insert(conn);
            });

            // no header tells the charset, so the probe reads it all the same (#48)
            expect(n1.app().slice(0, 4))
                .toEqual(['prepare ' + BOUND_CALL, 'execute ["a"]', PROBE, VALUES_IN]);
        });

    it('values in the text while that probe is out: refused, as while a statement is out',
        async () => {
            const { cluster, n1 } = await twoNodes();

            const [first, second] = await cluster.withConnection(async (conn: any) => Promise.all([
                insert(conn), conn.query('SELECT ?', ['b']).catch((e: any) => e)
            ]));

            expect(first.affectedRows).toBe(1);
            expect([second.code, second.sent, second.nodeId])
                .toEqual(['MDC_UNSAFE_SQL_MODE', false, 1]);
            expect(n1.app().slice(0, 2)).toEqual([PROBE, VALUES_IN]);
        });

    it('a server with NO_BACKSLASH_ESCAPES: the query that asked is refused, the statements ' +
        'held behind it still go', async () => {
        const { cluster, n1 } = await twoNodes({}, true);

        const [refused, called] = await cluster.withConnection(async (conn: any) => Promise.all([
            conn.query('SELECT ?', ["a'b"]).catch((e: any) => e), conn.query(CALL)
        ]));

        expect([refused.code, refused.sent, refused.nodeId])
            .toEqual(['MDC_UNSAFE_SQL_MODE', false, 1]);
        expect(called.affectedRows).toBe(1);
        expect(n1.app().slice(0, 2)).toEqual([PROBE, CALL]);
    });

    it('1047 on that probe, nothing of fn sent: fn runs again on node 2, the query rejects ' +
        'with the 1047, sent false', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(PROBE, { replies: NOT_READY });
        const seen: any[] = [];
        const fn = jest.fn(async (conn: any) => {
            const [inserted, called] = await Promise.allSettled([insert(conn), conn.query(CALL)]);
            if (inserted.status === 'fulfilled') return conn.nodeId;
            seen.push(inserted.reason, (called as PromiseRejectedResult).reason);
            throw inserted.reason;
        });
        const closed = n1.closed();

        expect(await cluster.withConnection(fn)).toBe(2);

        expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
        const [notReady, held] = seen;
        expect([notReady.errno, notReady.sent, notReady.nodeId]).toEqual([1047, false, 1]);
        expect([held.code, held.sent]).toEqual(['MDC_CONNECTION_CLOSED', false]);
        expect(n1.app()).toEqual([PROBE]);
        expect(n2.app().slice(0, 3)).toEqual([PROBE, VALUES_IN, CALL]);
        // not ready: destroyed, not reset
        await until(() => n1.closed() > closed);
        expect(n1.closed()).toBe(closed + 1);
    });

    it('with retryNotReady false a 1047 on that probe moves nowhere: the call rejects with it',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(PROBE, { replies: NOT_READY });
            const fn = jest.fn(insert);

            const { error } = await settle(cluster.withConnection(fn, { retryNotReady: false }));

            expect([error.errno, error.sent, error.nodeId]).toEqual([1047, false, 1]);
            expect(fn).toHaveBeenCalledTimes(1);
            expect([n2.logins(), n1.app()]).toEqual([0, [PROBE]]);
        });

    it('1047 on the statement after that probe: still the first statement of fn, which runs ' +
        'again on node 2', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(VALUES_IN, { replies: NOT_READY });
        const fn = jest.fn(async (conn: any) => {
            await insert(conn);
            return conn.nodeId;
        });

        expect(await cluster.withConnection(fn)).toBe(2);

        expect(fn).toHaveBeenCalledTimes(2);
        expect(n1.app()).toEqual([PROBE, VALUES_IN]);
    });

    it('that probe past the timeout: the connection is destroyed, the query rejects, no other ' +
        'node', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(PROBE, 'stays silent');
        const closed = n1.closed();

        const { error } = await settle(cluster.withConnection(insert, { timeout: 100 }));

        expect([error.code, error.sent, error.nodeId])
            .toEqual(['PROTOCOL_SEQUENCE_TIMEOUT', false, 1]);
        expect(n2.logins()).toBe(0);
        await until(() => n1.closed() > closed);
        expect(n1.app()).toEqual([PROBE]);
    });

    it('1047 on that probe after fn sent a statement: no other node, fn runs once, and the ' +
        'statements behind it still go', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(PROBE, { replies: NOT_READY });
        let held: any;
        const fn = jest.fn(async (conn: any) => {
            // rows, with no header: the mode stays unknown
            await conn.query(READ);
            const [inserted, called] = await Promise.allSettled([insert(conn), conn.query(CALL)]);
            held = called;
            throw (inserted as PromiseRejectedResult).reason;
        });

        const { error } = await settle(cluster.withConnection(fn));

        expect([error.errno, error.sent, error.nodeId]).toEqual([1047, false, 1]);
        expect(error.nodeErrors).toEqual([]);
        expect(held.status).toBe('fulfilled');
        expect(fn).toHaveBeenCalledTimes(1);
        expect([n2.logins(), n2.app()]).toEqual([0, []]);
        expect(n1.app().slice(0, 3)).toEqual([READ, PROBE, CALL]);
    });

    it('packets out of order on that probe: the query and the statements behind it were not ' +
        'sent, and reject as the connection is destroyed. No other node', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(PROBE, 'out of order');
        const closed = n1.closed();
        let inFn: any[] = [];
        const started = Date.now();

        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            const all = await Promise.allSettled([insert(conn), conn.query(CALL)]);
            inFn = all.map(one => (one as PromiseRejectedResult).reason);
            throw inFn[0];
        }, { timeout: 3000 }));

        expect(inFn.map(one => [one.code, one.sent]))
            .toEqual([['MDC_CONNECTION_CLOSED', false], ['MDC_CONNECTION_CLOSED', false]]);
        expect([error.code, error.sent, error.nodeId]).toEqual(['MDC_CONNECTION_CLOSED', false, 1]);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(n2.logins()).toBe(0);
        await until(() => n1.closed() > closed);
        expect(n1.app()).toEqual([PROBE]);
    });

    it('a lost connection on that probe: the query rejects with it, sent false, the statements ' +
        'behind it as the connection is destroyed. Told to passive health, no other node',
        async () => {
            const { cluster, n1, n2 } = await twoNodes({ healthCheck: { interval: LONG } });
            n1.on(PROBE, 'hangs up');
            const told = jest.spyOn(cluster.pools[0].status, 'realFailure');
            let inFn: any[] = [];

            const { error } = await settle(cluster.withConnection(async (conn: any) => {
                const all = await Promise.allSettled([insert(conn), conn.query(CALL)]);
                inFn = all.map(one => (one as PromiseRejectedResult).reason);
                throw inFn[0];
            }));

            expect([error.code, error.fatal, error.sent, error.nodeId])
                .toEqual(['PROTOCOL_CONNECTION_LOST', true, false, 1]);
            expect([inFn[1].code, inFn[1].sent]).toEqual(['MDC_CONNECTION_CLOSED', false]);
            expect(told).toHaveBeenCalledWith(error, false);
            expect([n2.logins(), n1.app()]).toEqual([0, [PROBE]]);
        });

    it('mysql2 throws at the send of that probe: the query rejects with the throw, sent false, ' +
        'a later statement of fn still goes, no other node', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        const thrown = new TypeError('mysql2 refused it');
        cluster.pools[0]._pool.once('acquire', (acquired: any) => {
            const query = acquired.query.bind(acquired);
            jest.spyOn(acquired, 'query').mockImplementation((...args: any[]) => {
                if (args[0]?.sql === PROBE) throw thrown;
                return query(...args);
            });
        });
        let later: any;

        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            const [inserted, called] = await Promise.allSettled([insert(conn), conn.query(CALL)]);
            later = called;
            throw (inserted as PromiseRejectedResult).reason;
        }));

        expect(error).toBe(thrown);
        expect([error.sent, error.nodeId]).toEqual([false, 1]);
        expect(later.status).toBe('fulfilled');
        expect(n2.logins()).toBe(0);
        await backIdle(cluster);
        expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
    });

    it('an abort while that probe is out: the query and the statements behind it reject with ' +
        'the reason', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(PROBE, 'stays silent');
        const controller = new AbortController();
        const asked = n1.gets(PROBE);
        const closed = n1.closed();
        let inFn: unknown[] = [];

        const pending = settle(cluster.withConnection(async (conn: any) => {
            const all = await Promise.allSettled([insert(conn), conn.query(CALL)]);
            inFn = all.map(one => (one as PromiseRejectedResult).reason);
        }, { signal: controller.signal }));
        await asked;
        controller.abort('gave up');

        expect((await pending).error).toBe('gave up');
        await until(() => inFn.length === 2);
        expect(inFn).toEqual(['gave up', 'gave up']);
        await until(() => n1.closed() > closed);
        expect([n1.app(), n2.logins()]).toEqual([[PROBE], 0]);
    });

    it('fn settles while that probe is out: the statements behind it reject, one warn line',
        async () => {
            const { cluster, n1 } = await twoNodes();
            n1.on(PROBE, 'stays silent');
            const warned = jest.spyOn(cluster._context.logger, 'warn');
            const closed = n1.closed();
            let held: Promise<any>[] = [];

            const value = await cluster.withConnection(async (conn: any) => {
                held = [insert(conn), conn.query(CALL)];
                return 'did not wait';
            });

            expect(value).toBe('did not wait');
            const errors = await Promise.all(held.map(one => one.catch((e: any) => e)));
            expect(errors.map(error => [error.code, error.sent]))
                .toEqual([['MDC_CONNECTION_CLOSED', false], ['MDC_CONNECTION_CLOSED', false]]);
            expect(warned).toHaveBeenCalledTimes(1);
            expect(warned.mock.calls[0][0]).toMatch(/settled with 2 statement\(s\) still out/);
            await until(() => n1.closed() > closed);
            expect(n1.app()).toEqual([PROBE]);
        });

    it('statements behind that probe that fn forgot are no unhandled rejection', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(PROBE, 'stays silent');
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        const closed = n1.closed();
        try {
            await cluster.withConnection(async (conn: any) => {
                insert(conn);
                conn.query(CALL);
            });
            await until(() => n1.closed() > closed);
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });
});

describe('the node loop', () => {
    it('a borrow that failed before anything was sent: fn runs once, on node 2', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.stop();
        const fn = jest.fn(callAndRead);

        expect(await cluster.withConnection(fn)).toBe('out of 2');

        expect(fn).toHaveBeenCalledTimes(1);
        expect(fn.mock.calls[0][0].nodeId).toBe(2);
        expect(n2.app().slice(0, 3)).toEqual([CALL, READ]);
    });

    it('a USE of another database node 1 failed: fn runs on node 2', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on('USE `other`', { replies: NO_DATABASE });
        const fn = jest.fn(callAndRead);

        expect(await cluster.withConnection(fn, { database: OTHER })).toBe('out of 2');

        expect(fn).toHaveBeenCalledTimes(1);
        expect(n2.app()).toContain(CALL);
        // the error reply left the connection dirty: reset at its release, fn sent nothing
        await backIdle(cluster);
        expect(n1.app()).toEqual(['USE `other`', 'reset', CHARSET_READ]);
    });

    it('a refused login: no other node, fn never runs, sent false', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.refuseLogins();
        const fn = jest.fn(callAndRead);

        const { error } = await settle(cluster.withConnection(fn));

        expect([error.errno, error.nodeId, error.sent]).toEqual([1045, 1, false]);
        expect(error.nodeErrors).toEqual([]);
        expect(fn).not.toHaveBeenCalled();
        expect([n2.logins(), n2.app()]).toEqual([0, []]);
    });

    it('1047 on the first statement: fn runs again from the start on node 2', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        const fn = jest.fn(callAndRead);
        const closed = n1.closed();

        expect(await cluster.withConnection(fn)).toBe('out of 2');

        expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
        expect(n1.app()).toEqual([CALL]);
        expect(n2.app().slice(0, 3)).toEqual([CALL, READ]);
        // a node that is not ready answers no reset: the connection is destroyed instead
        await until(() => n1.closed() > closed);
        expect(n1.closed()).toBe(closed + 1);
    });

    it('after that 1047 the connection takes no more statements, and fn still runs again',
        async () => {
            const { cluster, n1 } = await twoNodes();
            n1.on(CALL, { replies: NOT_READY });
            const later: any[] = [];

            const value = await cluster.withConnection(async (conn: any) => {
                const first = await conn.query(CALL).catch((e: any) => e);
                if (first.errno !== 1047) return 'node 2';
                later.push(await conn.query(READ).catch((e: any) => e));
                return 'swallowed';
            });

            expect(value).toBe('node 2');
            expect([later[0].code, later[0].sent, later[0].nodeId])
                .toEqual(['MDC_CONNECTION_CLOSED', false, 1]);
            expect(n1.app()).toEqual([CALL]);
        });

    it('with retryNotReady false the 1047 goes to fn, and no other node is tried', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        const fn = jest.fn(callAndRead);

        const { error } = await settle(cluster.withConnection(fn, { retryNotReady: false }));

        expect([error.errno, error.nodeId, error.sent]).toEqual([1047, 1, true]);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(n2.app()).toEqual([]);
    });

    it('with retryNotReady false fn may catch the 1047 and go on on the same connection',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CALL, { replies: NOT_READY });
            const closed = n1.closed();

            const value = await cluster.withConnection(async (conn: any) => {
                const first = await conn.query(CALL).catch((e: any) => e);
                const [row] = await conn.query(READ);
                return [first.errno, row.n1];
            }, { retryNotReady: false });

            expect(value).toEqual([1047, 'NULL']);
            expect(n2.logins()).toBe(0);
            // the node answered 1047 on it: destroyed at the release, with no reset
            await until(() => n1.closed() > closed);
            expect(n1.app()).toEqual([CALL, READ]);
        });

    it('1047 on the first of two statements sent at once: fn runs once, no other node',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CALL, { replies: NOT_READY });
            let second: any;
            const fn = jest.fn(async (conn: any) => {
                const [first, read] = await Promise.allSettled([
                    conn.query(CALL), conn.query(READ)
                ]);
                second = read;
                if (first.status === 'rejected') throw first.reason;
                return 'ran';
            });

            const { error } = await settle(cluster.withConnection(fn));

            expect([error.errno, error.nodeId, error.sent]).toEqual([1047, 1, true]);
            expect(error.nodeErrors).toEqual([]);
            expect(second).toEqual({ status: 'fulfilled', value: [{ n1: 'NULL' }] });
            expect(fn).toHaveBeenCalledTimes(1);
            expect([n2.logins(), n2.app()]).toEqual([0, []]);
        });

    it('1047 on the second statement: no other node, and the connection is destroyed',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(READ, { replies: NOT_READY });
            const fn = jest.fn(callAndRead);
            const closed = n1.closed();

            const { error } = await settle(cluster.withConnection(fn));

            expect([error.errno, error.nodeId, error.sent]).toEqual([1047, 1, true]);
            expect(fn).toHaveBeenCalledTimes(1);
            expect([n2.logins(), n2.app()]).toEqual([0, []]);
            await until(() => n1.closed() > closed);
            expect(n1.app()).toEqual([CALL, READ]);
        });

    it('an error fn throws itself: no other node, rejected with it as it is', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        const own = Object.freeze(new Error('the app gave up'));

        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            await conn.query(CALL);
            throw own;
        }));

        expect(error).toBe(own);
        expect(n2.logins()).toBe(0);
        await backIdle(cluster);
        expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
    });

    it('an error fn throws before any statement, also synchronously: no other node',
        async () => {
            const { cluster, n2 } = await twoNodes();
            const own = new Error('sync');

            const { error } = await settle(cluster.withConnection(() => { throw own; }));

            expect(error).toBe(own);
            expect(Object.keys(error)).toEqual([]);
            expect(n2.logins()).toBe(0);
            await backIdle(cluster);
        });

    it('the moves run out: the error of the node tried last, with nodeErrors', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        n2.on(CALL, { replies: NOT_READY });

        const { error } = await settle(cluster.withConnection(callAndRead));

        expect([error.errno, error.nodeId, error.sent]).toEqual([1047, 2, true]);
        expect(error.nodeErrors).toHaveLength(1);
        const [{ nodeId, error: first }] = error.nodeErrors;
        expect([nodeId, first.errno, first.sent]).toEqual([1, 1047, true]);
        expect(error.errors).toBe(error.nodeErrors);
    });

    it('a refused connection, then an error of a statement: the second, with the first listed',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.stop();
            n2.on(READ, { replies: SIGNALLED });

            const { error } = await settle(cluster.withConnection(callAndRead));

            expect([error.errno, error.sqlState, error.nodeId, error.sent])
                .toEqual([1644, '45000', 2, true]);
            const [{ nodeId, error: first }] = error.nodeErrors;
            expect([nodeId, first.code, first.sent]).toEqual([1, 'ECONNREFUSED', false]);
        });

    it('maxRetry 1: a borrow that failed is not tried on node 2', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.stop();

        const { error } = await settle(cluster.withConnection(callAndRead, { maxRetry: 1 }));

        expect([error.code, error.nodeId, error.sent]).toEqual(['ECONNREFUSED', 1, false]);
        expect(n2.logins()).toBe(0);
    });

    it('pins the service to the node fn ran on', async () => {
        const { cluster, n1 } = await twoNodes();
        const hashing = {
            connected: true, getNodeByService: () => 1, updateNodeForService: jest.fn(),
            stop: jest.fn()
        };
        cluster._clusterHashing = hashing;
        n1.stop();

        expect(await cluster.withConnection(callAndRead, { serviceId: 7 })).toBe('out of 2');

        expect(hashing.updateNodeForService.mock.calls).toEqual([[7, 2]]);
    });

    it('a pin that fails is a warn line, and the call keeps its result', async () => {
        const { cluster } = await twoNodes();
        cluster._clusterHashing = {
            connected: true, getNodeByService: (): number => -1,
            updateNodeForService: jest.fn().mockRejectedValue(new Error('hashing down')),
            stop: jest.fn()
        };
        const warned = jest.spyOn(cluster._context.logger, 'warn');

        expect(await cluster.withConnection(callAndRead, { serviceId: 7 })).toBe('out of 2');

        expect(warned).toHaveBeenCalledWith(expect.stringContaining('hashing down'),
            { nodeId: 1, serviceId: 7 });
    });
});

// The onMove option: called once per move to another node, in the turn the loop decided it,
// right before that node is asked
describe('onMove', () => {
    const THREW = 'onMove of withConnection threw or rejected, the call moves on: ';
    const warnings = (warn: jest.SpyInstance) => warn.mock.calls
        .map(([message]: unknown[]) => String(message))
        .filter(message => message.includes('onMove'));
    // Nodes with ids 1, 2 and 3, tried in that order, as twoNodes() builds them
    const threeNodes = async () => {
        const nodes = [await listen(1), await listen(9), await listen(20)];
        const cluster: any = createPoolCluster({
            clusterName: 'test',
            hosts: nodes.map((node, index) => ({
                host: '127.0.0.1', port: node.port, id: index + 1
            })),
            defaultPoolSettings: {
                user: 'u', password: 'p', database: 'd', flags: [], connectionLimit: 1,
                healthCheck: { interval: LONG, passive: false },
                idleCheckInterval: LONG, queryTimeout: 2000, resetTimeout: 300
            },
            useClusterHashing: false,
            logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        } as any);
        clusters.push(cluster);
        await cluster.connect();
        await cluster.ready;
        return { cluster, nodes };
    };
    // what onMove sees of the call: how many times fn ran, and the logins and statements node
    // 2 got since the call started
    const watch = (n2: INode, fn: jest.Mock) => {
        const logins = n2.logins();
        const seen: number[][] = [];
        const onMove = jest.fn(() => {
            seen.push([fn.mock.calls.length, n2.logins() - logins, n2.app().length]);
        });
        return { onMove, seen };
    };

    it('fn ran and its first statement got 1047: called once before node 2 is asked, then fn ' +
        'runs on node 2', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        const fn = jest.fn(callAndRead);
        const { onMove, seen } = watch(n2, fn);

        expect(await cluster.withConnection(fn, { onMove })).toBe('out of 2');

        expect(onMove).toHaveBeenCalledTimes(1);
        const [[from, error, to, info]] = onMove.mock.calls as any[];
        expect([from, error.errno, error.sent, error.nodeId, to])
            .toEqual([1, 1047, true, 1, 2]);
        expect(info).toEqual({ attempt: 2, fnRan: true });
        // fn ran once, on node 1, and node 2 had no login and no statement of the call yet
        expect(seen).toEqual([[1, 0, 0]]);
        expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
    });

    it('the first statement of fn held behind a failed read-back of the charset: the same, ' +
        'with CLIENT_CHARSET_UNKNOWN', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CHARSET_READ, { replies: NOT_READY });
        // leaves the connection dirty: the next call takes it while the read-back is out
        await cluster.withConnection((conn: any) => conn.query(CALL));
        const fn = jest.fn(async (conn: any) => {
            const [row] = await conn.query(READ);
            return [conn.nodeId, row.n1];
        });
        const { onMove, seen } = watch(n2, fn);

        expect(await cluster.withConnection(fn, { onMove })).toEqual([2, 'NULL']);

        expect(onMove).toHaveBeenCalledTimes(1);
        const [[from, error, to, info]] = onMove.mock.calls as any[];
        expect([from, error.code, error.sent, error.nodeId, to])
            .toEqual([1, 'CLIENT_CHARSET_UNKNOWN', false, 1, 2]);
        expect(info).toEqual({ attempt: 2, fnRan: true });
        expect(seen).toEqual([[1, 0, 0]]);
        expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
    });

    it.each([
        ['node 1 refuses the connection', (n1: INode) => n1.stop(), {}, 'code', 'ECONNREFUSED'],
        ['the USE of node 1 got 1047', (n1: INode) => n1.on('USE `other`', { replies: NOT_READY }),
            { database: OTHER }, 'errno', 1047]
    ])('a borrow that failed before fn ran, as %s: fnRan false, fn runs once, on node 2',
        async (_name, setUp, options, field, value) => {
            const { cluster, n1, n2 } = await twoNodes();
            setUp(n1);
            const fn = jest.fn(callAndRead);
            const { onMove, seen } = watch(n2, fn);

            expect(await cluster.withConnection(fn, { ...options, onMove })).toBe('out of 2');

            expect(onMove).toHaveBeenCalledTimes(1);
            const [[from, error, to, info]] = onMove.mock.calls as any[];
            expect([from, error[field], error.sent, error.nodeId, to])
                .toEqual([1, value, false, 1, 2]);
            expect(info).toEqual({ attempt: 2, fnRan: false });
            expect(seen).toEqual([[0, 0, 0]]);
            expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([2]);
        });

    it('three nodes, two moves: called twice, in order, with attempts 2 and 3', async () => {
        const { cluster, nodes: [n1, n2] } = await threeNodes();
        n1.on(CALL, { replies: NOT_READY });
        n2.stop();
        const order: string[] = [];
        const onMove = jest.fn((from: number, _error: unknown, to: number) => {
            order.push(`move ${from} to ${to}`);
        });
        const fn = jest.fn(async (conn: any) => {
            order.push(`fn on ${conn.nodeId}`);
            await conn.query(CALL);
            return conn.nodeId;
        });

        expect(await cluster.withConnection(fn, { maxRetry: 3, onMove })).toBe(3);

        expect(order).toEqual(['fn on 1', 'move 1 to 2', 'move 2 to 3', 'fn on 3']);
        const [first, second] = onMove.mock.calls as any[];
        expect([first[1].errno, first[3]]).toEqual([1047, { attempt: 2, fnRan: true }]);
        expect([second[1].code, second[1].nodeId, second[3]])
            .toEqual(['ECONNREFUSED', 2, { attempt: 3, fnRan: false }]);
    });

    it('the moves run out: called for the move alone, with the error the call lists for node 1',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CALL, { replies: NOT_READY });
            n2.on(CALL, { replies: NOT_READY });
            const onMove = jest.fn();

            const { error } = await settle(cluster.withConnection(callAndRead, { onMove }));

            expect([error.errno, error.nodeId]).toEqual([1047, 2]);
            expect(onMove).toHaveBeenCalledTimes(1);
            const [[from, moved, to]] = onMove.mock.calls;
            expect([from, to]).toEqual([1, 2]);
            expect(moved).toBe(error.nodeErrors[0].error);
        });

    it.each([
        ['fn resolved on node 1', () => undefined, {}, callAndRead],
        ['maxRetry is 1', (n1: INode) => n1.on(CALL, { replies: NOT_READY }), { maxRetry: 1 },
            callAndRead],
        ['retryNotReady is false and the first statement got 1047',
            (n1: INode) => n1.on(CALL, { replies: NOT_READY }), { retryNotReady: false },
            callAndRead],
        ['fn rejected with an error of its own', () => undefined, {}, async (conn: any) => {
            await conn.query(CALL);
            throw new Error('the app gave up');
        }],
        ['a later statement got 1047', (n1: INode) => n1.on(READ, { replies: NOT_READY }), {},
            callAndRead]
    ])('not called when %s', async (_name, setUp, options, fn) => {
        const { cluster, n1, n2 } = await twoNodes();
        setUp(n1);
        const onMove = jest.fn();

        await settle(cluster.withConnection(fn, { ...options, onMove }));

        expect(onMove).not.toHaveBeenCalled();
        expect(n2.app()).toEqual([]);
    });

    it('not called with one node only', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        cluster.pools[1].status._isValid = false;
        n1.on(CALL, { replies: NOT_READY });
        const onMove = jest.fn();

        const { error } = await settle(cluster.withConnection(callAndRead, { onMove }));

        expect([error.errno, error.nodeId]).toEqual([1047, 1]);
        expect(onMove).not.toHaveBeenCalled();
        expect(n2.app()).toEqual([]);
    });

    it('not called when no node is left: node 2 is no longer valid when its turn comes',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CALL, { replies: NOT_READY });
            const onMove = jest.fn();

            const { error } = await settle(cluster.withConnection(async (conn: any) => {
                cluster.pools[1].status._isValid = false;
                return callAndRead(conn);
            }, { onMove }));

            expect([error.errno, error.nodeId]).toEqual([1047, 1]);
            expect(onMove).not.toHaveBeenCalled();
            expect([n2.logins(), n2.app()]).toEqual([0, []]);
        });

    // a microtask queued as the failure of node 1 is logged runs only once the turn ends: an
    // onMove that waited for anything would see it ran
    it.each([
        ['fn ran', (n1: INode) => n1.on(CALL, { replies: NOT_READY })],
        ['the borrow failed', (n1: INode) => n1.stop()]
    ])('called in the turn the loop decided the move, when %s', async (_name, setUp) => {
        const { cluster, n1 } = await twoNodes();
        setUp(n1);
        let turnEnded = false;
        jest.spyOn(cluster._context.logger, 'error').mockImplementation((message: unknown) => {
            if (!String(message).startsWith('withConnection failed in pool')) return;
            queueMicrotask(() => { turnEnded = true; });
        });
        const seen: boolean[] = [];
        const onMove = jest.fn(() => { seen.push(turnEnded); });

        expect(await cluster.withConnection(callAndRead, { onMove })).toBe('out of 2');

        expect(seen).toEqual([false]);
    });

    it.each([
        ['throws', () => { throw new Error('onMove broke'); }],
        ['returns a rejected promise', () => Promise.reject(new Error('onMove broke'))],
        ['is an async function that throws', async () => { throw new Error('onMove broke'); }]
    ])('that %s: the move goes on, one warn line, no unhandled rejection',
        async (_name, body) => {
            const { cluster, n1 } = await twoNodes();
            n1.on(CALL, { replies: NOT_READY });
            const warn = jest.spyOn(cluster._context.logger, 'warn');
            const unhandled = jest.fn();
            process.on('unhandledRejection', unhandled);
            try {
                const onMove = jest.fn(body);
                const fn = jest.fn(callAndRead);

                expect(await cluster.withConnection(fn, { onMove })).toBe('out of 2');
                await until(() => warnings(warn).length > 0);
                await new Promise(resolve => setImmediate(resolve));

                expect(onMove).toHaveBeenCalledTimes(1);
                expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
                expect(warnings(warn)).toEqual([THREW + 'onMove broke']);
                expect(unhandled).not.toHaveBeenCalled();
            } finally {
                process.off('unhandledRejection', unhandled);
            }
        });

    it('that aborts the signal: node 2 is never asked, the call rejects with the reason, ' +
        'recorded once', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        const controller = new AbortController();
        const reason = new Error('the app moved on');
        const fn = jest.fn(callAndRead);
        const onMove = jest.fn(() => controller.abort(reason));
        const logins = n2.logins();
        const query = jest.spyOn(Metrics, 'recordQuery');
        const operation = jest.spyOn(Metrics, 'recordOperation');

        const { error } = await settle(cluster.withConnection(fn, {
            signal: controller.signal, onMove
        }));

        expect(error).toBe(reason);
        expect(Object.keys(reason)).toEqual([]);
        expect(onMove).toHaveBeenCalledTimes(1);
        expect(fn).toHaveBeenCalledTimes(1);
        expect([n2.logins() - logins, n2.app()]).toEqual([0, []]);
        expect(query.mock.calls.map(([, options]) => options.error)).toEqual([reason]);
        // the attempt on node 1 alone
        expect(operation).toHaveBeenCalledTimes(1);
        expect(listeners(controller.signal)).toBe(0);
    });

    it('node 2 between from and to is no longer valid when its turn comes: called once with ' +
        'node 3, attempt 2, node 2 never asked', async () => {
        const { cluster, nodes: [n1, n2, n3] } = await threeNodes();
        n1.on(CALL, { replies: NOT_READY });
        const onMove = jest.fn();
        const fn = jest.fn(async (conn: any) => {
            cluster.pools[1].status._isValid = false;
            await conn.query(CALL);
            return conn.nodeId;
        });

        expect(await cluster.withConnection(fn, { maxRetry: 3, onMove })).toBe(3);

        expect(onMove).toHaveBeenCalledTimes(1);
        const [[from, error, to, info]] = onMove.mock.calls as any[];
        expect([from, error.errno, to]).toEqual([1, 1047, 3]);
        expect(info).toEqual({ attempt: 2, fnRan: true });
        expect([n2.logins(), n2.app()]).toEqual([0, []]);
        expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 3]);
        expect(n3.app()).toContain(CALL);
    });

    it('that returns a value whose then getter throws: the move goes on, one warn line, no ' +
        'unhandled rejection', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        const warn = jest.spyOn(cluster._context.logger, 'warn');
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const onMove = jest.fn(() => ({ get then(): never { throw new Error('x'); } }));
            const fn = jest.fn(callAndRead);

            expect(await cluster.withConnection(fn, { onMove })).toBe('out of 2');
            await new Promise(resolve => setImmediate(resolve));

            expect(onMove).toHaveBeenCalledTimes(1);
            expect(fn.mock.calls.map(([conn]) => conn.nodeId)).toEqual([1, 2]);
            expect(warnings(warn)).toEqual([THREW + 'x']);
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('not called when node 1 refused the login, an errno the rule never moves on', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.refuseLogins();
        const onMove = jest.fn();

        const { error } = await settle(cluster.withConnection(callAndRead, { onMove }));

        expect([error.errno, error.nodeId, error.sent]).toEqual([1045, 1, false]);
        expect(onMove).not.toHaveBeenCalled();
        expect([n2.logins(), n2.app()]).toEqual([0, []]);
    });

    it('not called when the signal aborted while the attempt on node 1 was out and node 1 ' +
        'failed after that', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });
        const controller = new AbortController();
        const reason = new Error('the app moved on');
        const onMove = jest.fn();

        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            const pending = conn.query(CALL).catch((e: unknown) => e);
            controller.abort(reason);
            await pending;
            return 'late';
        }, { signal: controller.signal, onMove }));

        expect(error).toBe(reason);
        expect(onMove).not.toHaveBeenCalled();
        expect([n2.logins(), n2.app()]).toEqual([0, []]);
        expect(listeners(controller.signal)).toBe(0);
    });

    it('takes null as no onMove', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(CALL, { replies: NOT_READY });

        expect(await cluster.withConnection(callAndRead, { onMove: null })).toBe('out of 2');
    });
});

describe('an error of a statement', () => {
    it('1644 of a SIGNAL: sent true, and the connection goes back after its reset', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(READ, { replies: SIGNALLED });
        const closed = n1.closed();

        const { error } = await settle(cluster.withConnection(callAndRead));

        expect([error.errno, error.nodeId, error.sent]).toEqual([1644, 1, true]);
        expect(error.nodeErrors).toEqual([]);
        expect(n2.logins()).toBe(0);
        await backIdle(cluster);
        expect(n1.app()).toEqual([CALL, READ, 'reset', CHARSET_READ]);
        expect(n1.closed()).toBe(closed);
    });

    it('a lost connection: destroyed, told to passive health, no other node', async () => {
        const { cluster, n1, n2 } = await twoNodes({ healthCheck: { interval: LONG } });
        n1.on(READ, 'hangs up');
        const told = jest.spyOn(cluster.pools[0].status, 'realFailure');
        const checks = n1.checks();

        let later: any;
        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            try {
                return await callAndRead(conn);
            } catch (e) {
                later = await conn.query(CALL).catch((next: any) => next);
                throw e;
            }
        }));

        expect([error.code, error.fatal, error.nodeId, error.sent])
            .toEqual(['PROTOCOL_CONNECTION_LOST', true, 1, true]);
        // destroyed at once: a later statement of fn is refused, and not sent
        expect([later.code, later.sent]).toEqual(['MDC_CONNECTION_CLOSED', false]);
        expect(told).toHaveBeenCalledWith(error, false);
        // passive health starts a check at once for a lost connection
        await until(() => n1.checks() > checks);
        expect(n1.checks()).toBe(checks + 1);
        expect(n2.logins()).toBe(0);
        // the slot is free: the next call opens a new connection
        n1.on(READ);
        expect(await cluster.withConnection(callAndRead)).toBe('out of 3');
    });

    it('a statement past its timeout: the timeout of that statement alone, then destroyed',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(CALL, { after: 200 });
            n1.on(READ, 'stays silent');
            const closed = n1.closed();
            let took = 0;
            let later: any;
            let closedWhileFnRan = false;

            const { error } = await settle(cluster.withConnection(async (conn: any) => {
                await conn.query(CALL);
                await conn.query(CALL);
                const started = Date.now();
                try {
                    return await conn.query(READ);
                } catch (e) {
                    took = Date.now() - started;
                    later = await conn.query(CALL).catch((next: any) => next);
                    // destroyed before fn settled, not at the release
                    await until(() => n1.closed() > closed);
                    closedWhileFnRan = n1.closed() > closed;
                    throw e;
                }
            }, { timeout: 300 }));

            expect([error.code, error.nodeId, error.sent])
                .toEqual(['PROTOCOL_SEQUENCE_TIMEOUT', 1, true]);
            expect(took).toBeGreaterThanOrEqual(250);
            expect(took).toBeLessThan(1500);
            // destroyed at once: a later statement of fn is refused, and not sent
            expect([later.code, later.sent, closedWhileFnRan])
                .toEqual(['MDC_CONNECTION_CLOSED', false, true]);
            expect(n2.logins()).toBe(0);
            await until(() => n1.closed() > closed);
            expect(n1.app()).toEqual([CALL, CALL, READ]);
        });

    it('the timeout of a statement is queryTimeout when the option is left out', async () => {
        const { cluster, n1 } = await twoNodes({ queryTimeout: 300 });
        n1.on(READ, 'stays silent');
        const started = Date.now();

        const { error } = await settle(cluster.withConnection(callAndRead));

        expect(error.code).toBe('PROTOCOL_SEQUENCE_TIMEOUT');
        expect(Date.now() - started).toBeLessThan(1500);
    });

    it('a bound statement past its timeout: the package error, destroyed', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(BOUND_CALL, 'stays silent');

        const { error } = await settle(cluster.withConnection(async (conn: any) => {
            await conn.execute(BOUND_CALL, ['x']);
        }, { timeout: 300 }));

        expect([error.code, error.message, error.sent])
            .toEqual(['PROTOCOL_SEQUENCE_TIMEOUT', 'Query inactivity timeout', true]);
    });

    it('packets out of order: MDC_PACKETS_OUT_OF_ORDER well before the timeout, destroyed',
        async () => {
            const { cluster, n1, n2 } = await twoNodes();
            n1.on(READ, 'out of order');
            const closed = n1.closed();
            let later: any;
            const started = Date.now();

            const { error } = await settle(cluster.withConnection(async (conn: any) => {
                await conn.query(CALL);
                try {
                    return await conn.query(READ);
                } catch (e) {
                    later = await conn.query(READ).catch((next: any) => next);
                    throw e;
                }
            }, { timeout: 3000 }));

            expect([error.code, error.expected, error.received, error.nodeId, error.sent])
                .toEqual(['MDC_PACKETS_OUT_OF_ORDER', 1, 5, 1, true]);
            expect(Date.now() - started).toBeLessThan(1000);
            expect([later.code, later.sent]).toEqual(['MDC_CONNECTION_CLOSED', false]);
            expect(n2.logins()).toBe(0);
            await until(() => n1.closed() > closed);
            expect(n1.closed()).toBe(closed + 1);
        });
});

describe('when fn settles', () => {
    it('a call of the connection after that rejects, and sends nothing', async () => {
        const { cluster, n1 } = await twoNodes();
        const conn = await cluster.withConnection(async (lent: any) => {
            await lent.query(CALL);
            return lent;
        });

        const late = await conn.query(READ).catch((e: any) => e);
        const lateBound = await conn.execute(BOUND_CALL, ['x']).catch((e: any) => e);

        expect([late.code, late.sent, late.nodeId]).toEqual(['MDC_CONNECTION_CLOSED', false, 1]);
        expect(lateBound.code).toBe('MDC_CONNECTION_CLOSED');
        await backIdle(cluster);
        expect(n1.app()).toEqual([CALL, 'reset', CHARSET_READ]);
    });

    it('a statement still out: the connection is destroyed, one warn line, the statement ' +
        'rejects', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(READ, 'stays silent');
        const warned = jest.spyOn(cluster._context.logger, 'warn');
        const closed = n1.closed();
        let out: Promise<any>;

        const value = await cluster.withConnection(async (conn: any) => {
            await conn.query(CALL);
            out = conn.query(READ);
            return 'did not wait';
        });

        expect(value).toBe('did not wait');
        const error = await out.catch((e: any) => e);
        expect([error.code, error.sent, error.nodeId]).toEqual(['MDC_CONNECTION_CLOSED', true, 1]);
        expect(warned).toHaveBeenCalledTimes(1);
        expect(warned.mock.calls[0][0]).toMatch(/settled with 1 statement\(s\) still out/);
        await until(() => n1.closed() > closed);
        expect(n1.app()).not.toContain('reset');
        expect(stats(cluster, 1)).toMatchObject({ used: 0, idle: 0, pending: 0 });
    });

    it('a statement still out that fn forgot is no unhandled rejection', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(READ, 'stays silent');
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        const closed = n1.closed();
        try {
            await cluster.withConnection(async (conn: any) => {
                conn.query(READ);
            });
            await until(() => n1.closed() > closed);
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });
});

describe('the signal', () => {
    it('an abort while fn waits for a statement: the reason, a string too, the connection ' +
        'destroyed with no argument, nothing told to passive health', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        n1.on(READ, 'stays silent');
        const controller = new AbortController();
        const told = jest.spyOn(cluster.pools[0].status, 'realFailure');
        let connection: any;
        cluster.pools[0]._pool.once('acquire', (acquired: any) => {
            connection = acquired;
        });
        const sent = n1.gets(READ);
        let inFn: any;
        let later: any;
        let fnDone: () => void;
        const fnEnded = new Promise<void>(resolve => { fnDone = resolve; });
        const closed = n1.closed();

        const pending = settle(cluster.withConnection(async (conn: any) => {
            try {
                await conn.query(CALL);
                return await conn.query(READ);
            } catch (e) {
                inFn = e;
                later = await conn.query(CALL).catch((next: any) => next);
                throw e;
            } finally {
                fnDone();
            }
        }, { signal: controller.signal }));
        await sent;
        const destroy = jest.spyOn(connection.stream, 'destroy');

        expect(() => controller.abort('gave up')).not.toThrow();

        expect((await pending).error).toBe('gave up');
        await fnEnded;
        expect([inFn, later]).toEqual(['gave up', 'gave up']);
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(destroy.mock.calls[0]).toEqual([]);
        expect(told).not.toHaveBeenCalled();
        expect(listeners(controller.signal)).toBe(0);
        expect(n2.logins()).toBe(0);
        await until(() => n1.closed() > closed);
        expect(n1.app()).toEqual([CALL, READ]);
        expect(stats(cluster, 1)).toMatchObject({ used: 0, idle: 0, pending: 0 });
    });

    it('an abort while the request waits for a connection: fn never runs', async () => {
        const { cluster, n1 } = await twoNodes();
        const taken = await cluster.getConnection();
        expect(taken.nodeId).toBe(1);
        const controller = new AbortController();
        const reason = new Error('caller gave up');
        const fn = jest.fn(callAndRead);
        const pending = settle(cluster.withConnection(fn, { signal: controller.signal }));
        await until(() => stats(cluster, 1).pending === 1);

        controller.abort(reason);

        expect((await pending).error).toBe(reason);
        expect(Object.keys(reason)).toEqual([]);
        expect(fn).not.toHaveBeenCalled();
        expect(stats(cluster, 1).pending).toBe(0);
        expect(listeners(controller.signal)).toBe(0);
        taken.connection.release();
        await backIdle(cluster);
        expect(n1.app()).not.toContain(CALL);
    });

    it('an abort as the borrow resolves: fn never runs, the unused connection goes back',
        async () => {
            const { cluster, n1 } = await twoNodes();
            const controller = new AbortController();
            const reason = new Error('caller gave up');
            const borrow = cluster.pools[0]._borrow;
            const take = borrow.take.bind(borrow);
            jest.spyOn(borrow, 'take').mockImplementation((...args: any[]) =>
                take(...args).then((conn: any) => {
                    controller.abort(reason);
                    return conn;
                }));
            const fn = jest.fn(callAndRead);
            const closed = n1.closed();

            const { error } = await settle(cluster.withConnection(fn, { signal: controller.signal }));

            expect(error).toBe(reason);
            expect(fn).not.toHaveBeenCalled();
            await backIdle(cluster);
            expect(n1.closed()).toBe(closed);
            // nobody used it: no reset
            expect(n1.app()).toEqual([]);
        });

    it('no listener stays on the signal after a call that resolved or rejected', async () => {
        const { cluster, n1 } = await twoNodes();
        const controller = new AbortController();

        expect(await cluster.withConnection(callAndRead, { signal: controller.signal }))
            .toBe('out of 2');
        expect(listeners(controller.signal)).toBe(0);

        n1.on(READ, { replies: SIGNALLED });
        const { error } = await settle(cluster.withConnection(callAndRead, {
            signal: controller.signal
        }));
        expect(error.errno).toBe(1644);
        expect(listeners(controller.signal)).toBe(0);
    });

    it('already aborted: the reason, and no node is asked', async () => {
        const { cluster, n1, n2 } = await twoNodes();
        const reason = new Error('caller gave up');
        const fn = jest.fn(callAndRead);
        const logins = [n1.logins(), n2.logins()];

        const { error } = await settle(cluster.withConnection(fn, {
            signal: AbortSignal.abort(reason)
        }));

        expect(error).toBe(reason);
        expect(fn).not.toHaveBeenCalled();
        expect([n1.logins(), n2.logins()]).toEqual(logins);
    });
});

describe('refused before any node, with sent false', () => {
    it.each([
        ['fn that is no function', 'not a function', {}, 'withConnection: fn must be a function'],
        ['a signal that is no AbortSignal', callAndRead, { signal: { aborted: false } },
            'withConnection: options.signal must be an AbortSignal'],
        ['a negative timeout', callAndRead, { timeout: -1 },
            'withConnection: options.timeout must not be negative'],
        ['an onMove that is a string', callAndRead, { onMove: 'yes' },
            'withConnection: options.onMove must be a function'],
        ['an onMove that is a number', callAndRead, { onMove: 1 },
            'withConnection: options.onMove must be a function'],
        ['an onMove that is an object', callAndRead, { onMove: {} },
            'withConnection: options.onMove must be a function']
    ])('%s', async (_name, fn, options, message) => {
        const { cluster, n1 } = await twoNodes();
        const recorded = jest.spyOn(Metrics, 'recordQuery');

        const { error } = await settle(cluster.withConnection(fn, options));

        expect(error).toBeInstanceOf(TypeError);
        expect([error.message, error.sent]).toEqual([message, false]);
        expect(n1.app()).toEqual([]);
        expect(recorded).toHaveBeenCalledTimes(1);
        expect(recorded.mock.calls[0][1].error).toBe(error);
    });

    it('no valid node: MDC_NO_NODE_AVAILABLE', async () => {
        const { cluster } = await twoNodes();
        cluster.pools.forEach((pool: any) => { pool.status._isValid = false; });

        const { error } = await settle(cluster.withConnection(callAndRead));

        expect([error.code, error.sent]).toEqual(['MDC_NO_NODE_AVAILABLE', false]);
    });
});

describe('metrics', () => {
    it('one query record per call, one operation record per attempt', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.stop();
        const query = jest.spyOn(Metrics, 'recordQuery');
        const operation = jest.spyOn(Metrics, 'recordOperation');

        await cluster.withConnection(callAndRead);

        expect(query).toHaveBeenCalledTimes(1);
        const [, call] = query.mock.calls[0];
        expect([call.source, call.error, call.sql]).toEqual(['pool', undefined, undefined]);
        expect(operation).toHaveBeenCalledTimes(2);
        const [[, first], [, second]] = operation.mock.calls;
        expect([first.error.code, first.step, first.sql]).toEqual(['ECONNREFUSED', 'queue', undefined]);
        expect([second.error, second.step, second.poolName])
            .toEqual([undefined, 'statement', '127.0.0.1:' + cluster.pools[1].port]);
        expect(typeof second.waitSeconds).toBe('number');
    });

    it('a failed call: its error on both, fn run once', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(READ, { replies: SIGNALLED });
        const query = jest.spyOn(Metrics, 'recordQuery');
        const operation = jest.spyOn(Metrics, 'recordOperation');

        const { error } = await settle(cluster.withConnection(callAndRead));

        expect(query.mock.calls.map(([, options]) => options.error)).toEqual([error]);
        expect(operation.mock.calls.map(([, options]) => options.error)).toEqual([error]);
    });

    it('an abort: the reason on both, a string too', async () => {
        const { cluster, n1 } = await twoNodes();
        n1.on(READ, 'stays silent');
        const controller = new AbortController();
        const sent = n1.gets(READ);
        const query = jest.spyOn(Metrics, 'recordQuery');
        const operation = jest.spyOn(Metrics, 'recordOperation');

        const pending = settle(cluster.withConnection(callAndRead, { signal: controller.signal }));
        await sent;
        controller.abort('gave up');
        await pending;

        expect(query.mock.calls.map(([, options]) => options.error)).toEqual(['gave up']);
        expect(operation.mock.calls.map(([, options]) => options.error)).toEqual(['gave up']);
    });

    it('a fn that rejects with nothing is a failed call to both', async () => {
        const { cluster } = await twoNodes();
        const query = jest.spyOn(Metrics, 'recordQuery');
        const operation = jest.spyOn(Metrics, 'recordOperation');

        const { error } = await settle(cluster.withConnection(() => Promise.reject(undefined)));

        expect(error).toBeUndefined();
        expect(query.mock.calls.map(([, options]) => options.error)).toEqual([{}]);
        expect(operation.mock.calls.map(([, options]) => options.error)).toEqual([{}]);
    });
});
