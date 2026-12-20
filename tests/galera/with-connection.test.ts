import mysql, { PoolConnection } from 'mysql2';
import mysqlPromise from 'mysql2/promise';
import { createPoolCluster } from '../../index';
import { cleanUp, describeRig, logger, readEnv, rootTo, until, untilEveryNode } from './support';

// #199 on the three-node Galera rig: cluster.withConnection() runs the statements of fn on one
// connection, so a procedure's OUT parameter is read with a SELECT after its CALL. The release
// resets the session for the next caller, a statement fn sent runs once, and a node that
// answers the first statement with 1047 hands fn to another node. #202: a call sends no USE
// and no probe of the session before fn on a connection it knows. The package's default
// settings, as the app user, cluster hashing off. Skipped unless MDC_TEST_GALERA is set
const TABLE = 'contract_lent';
// what the pool sends to read the session of a connection before values in the text (#48)
const PROBE = 'SELECT @@SESSION.sql_mode AS sql_mode, @@SESSION.character_set_client AS ' +
    'charset, @@SESSION.autocommit AS autocommit, @@SESSION.session_track_system_variables ' +
    'AS tracked';
// It reads a table: a node out of the primary component answers a SELECT without one
const WHO = `SELECT @@hostname AS host, COUNT(*) AS n FROM ${TABLE}`;

describeRig('withConnection, on Galera', () => {
    let env: Record<string, string>;
    // root on each node, by node id
    const roots: Record<number, mysqlPromise.Connection> = {};
    const hostnames: Record<number, string> = {};
    let cluster: ReturnType<typeof createPoolCluster>;
    // the node taken out, until it is back
    let out: number | undefined;

    const status = async (n: number, name: string): Promise<string> => {
        const [rows] = await roots[n].query(`SHOW STATUS LIKE '${name}'`) as any;
        return rows[0]?.Value;
    };
    const synced = async (n: number): Promise<boolean> =>
        await status(n, 'wsrep_cluster_status') === 'Primary' &&
        await status(n, 'wsrep_local_state_comment') === 'Synced' &&
        await status(n, 'wsrep_cluster_size') === '3';
    const isolate = (n: number, on: 0 | 1) =>
        roots[n].query(`SET GLOBAL wsrep_provider_options = 'gmcast.isolate=${on}'`);
    const isValid = (n: number): boolean => cluster.nodes().find(node => node.id === n).isValid;
    // the node the cluster asks first: the valid one with the lowest load score
    const first = (): number | undefined => cluster.nodes()
        .filter(node => node.isValid)
        .sort((a, b) => a.loadScore - b.loadScore)[0]?.id;
    // the rows a procedure wrote, read on every node: causal reads
    const rows = async (who: string): Promise<number> => {
        const [found] = await roots[1].query(
            `SELECT COUNT(*) AS n FROM ${TABLE} WHERE who = ?`, [who]
        ) as any;
        return Number(found[0].n);
    };

    beforeAll(async () => {
        env = readEnv();
        for (const n of [1, 2, 3]) {
            roots[n] = await rootTo(env, n);
            const [found] = await roots[n].query('SELECT @@hostname AS host') as any;
            hostnames[n] = found[0].host;
        }
        const root = roots[1];
        await root.query('SET SESSION wsrep_sync_wait = 1');
        await root.query(`DROP TABLE IF EXISTS ${TABLE}`);
        await root.query(`CREATE TABLE ${TABLE} (id INT PRIMARY KEY AUTO_INCREMENT, ` +
            'who VARCHAR(40), v INT) ENGINE=InnoDB');
        await root.query(`INSERT INTO ${TABLE} (who, v) VALUES ('lock', 0)`);
        await root.query('DROP PROCEDURE IF EXISTS lent_twice');
        await root.query(`CREATE PROCEDURE lent_twice(IN a INT, OUT b INT) BEGIN
            SET b = a * 2;
        END`);
        await root.query('DROP PROCEDURE IF EXISTS lent_write');
        await root.query(`CREATE PROCEDURE lent_write(IN w VARCHAR(40), OUT id INT) BEGIN
            INSERT INTO ${TABLE} (who) VALUES (w);
            SET id = LAST_INSERT_ID();
        END`);
        await root.query('DROP PROCEDURE IF EXISTS lent_write_then_fail');
        await root.query(`CREATE PROCEDURE lent_write_then_fail() BEGIN
            INSERT INTO ${TABLE} (who) VALUES ('fail');
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'failed after the write';
        END`);
        await untilEveryNode(env, 'SELECT COUNT(*) = 3 FROM information_schema.ROUTINES ' +
            "WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_NAME LIKE 'lent_%'",
            'the three procedures');
        await untilEveryNode(env, `SELECT COUNT(*) FROM ${TABLE}`, 'the row');
        cluster = createPoolCluster({
            clusterName: 'lent',
            useClusterHashing: false,
            defaultPoolSettings: {
                user: env.MDC_GALERA_USER,
                password: env.MDC_GALERA_PASSWORD,
                database: env.MDC_GALERA_DATABASE
            },
            hosts: [1, 2, 3].map(n => ({
                host: env.MDC_GALERA_HOST,
                port: Number(env['MDC_GALERA_PORT' + n]),
                id: n,
                name: 'node' + n
            })),
            logger: logger()
        });
        await cluster.connect();
        await cluster.ready;
    });

    // the next suite gets three Synced nodes, also when a test failed half way
    afterAll(async () => {
        if (out) {
            await isolate(out, 0);
            await until(() => synced(out), `node ${out} Synced again`, 120000);
        }
        await cleanUp(
            () => cluster?.disconnect(),
            () => roots[1]?.query('DROP PROCEDURE IF EXISTS lent_twice'),
            () => roots[1]?.query('DROP PROCEDURE IF EXISTS lent_write'),
            () => roots[1]?.query('DROP PROCEDURE IF EXISTS lent_write_then_fail'),
            () => roots[1]?.query(`DROP TABLE IF EXISTS ${TABLE}`),
            ...Object.values(roots).map(root => () => root.end())
        );
    }, 150000);

    it('every node is valid, so a second node could be tried', () => {
        expect(cluster.nodes().map(node => node.isValid)).toEqual([true, true, true]);
    });

    it('a procedure with an OUT parameter: the CALL, then SELECT @x on the same connection',
        async () => {
            const read = await cluster.withConnection(async conn => {
                await conn.execute('CALL lent_twice(?, @bound)', [21]);
                await conn.query('CALL lent_twice(?, @text)', [5]);
                const [row] = await conn.query<any>(
                    'SELECT @bound AS bound, @text AS text, @@hostname AS host'
                );
                return { ...row, nodeId: conn.nodeId };
            });

            expect([read.bound, read.text]).toEqual([42, 10]);
            expect(read.host).toBe(hostnames[read.nodeId]);
        });

    it('after the reset at the release, the next caller on that connection has no @x and no ' +
        'transaction, and another session takes the row lock at once', async () => {
        const left = await cluster.withConnection(async conn => {
            await conn.query('CALL lent_twice(1, @x)');
            await conn.query('START TRANSACTION');
            await conn.query(`UPDATE ${TABLE} SET v = v + 1 WHERE who = 'lock'`);
            const [row] = await conn.query<any>('SELECT CONNECTION_ID() AS id, @x AS x');
            return { id: row.id, x: row.x, nodeId: conn.nodeId };
        });
        expect(left.x).toBe(2);

        // The connection with that id, as a caller of getConnection() on that node gets it.
        // It is back in the pool once its reset is answered, so the connections before it
        // are held until it comes
        const others = [1, 2, 3].filter(n => n !== left.nodeId);
        const held: PoolConnection[] = [];
        let next: PoolConnection | undefined;
        try {
            for (let i = 0; i < 20 && !next; i++) {
                const signal = AbortSignal.timeout(5000);
                const { connection } = await cluster.getConnection({ exclude: others, signal });
                const [[row]] = await connection.promise().query(
                    'SELECT CONNECTION_ID() AS id'
                ) as any;
                if (row.id === left.id) next = connection;
                else held.push(connection);
            }
        } finally {
            held.forEach(connection => connection.release());
        }
        expect(next).toBeDefined();
        try {
            const [[row]] = await next.promise().query('SELECT @x AS x') as any;
            const [header] = await next.promise().query('DO 0') as any;
            expect(row.x).toBeNull();
            expect(header.serverStatus & 1).toBe(0);
        } finally {
            next.release();
        }
        // the row lock of the transaction fn left open is free on that node
        const root = roots[left.nodeId];
        await root.query('START TRANSACTION');
        try {
            const [[row]] = await root.query(
                `SELECT v FROM ${TABLE} WHERE who = 'lock' FOR UPDATE NOWAIT`
            ) as any;
            expect(row.v).toBe(0);
        } finally {
            await root.query('ROLLBACK');
        }
    });

    it('a CALL that fails after its write: rejects with the error of the server, one row',
        async () => {
            const error = await cluster.withConnection(async conn => {
                await conn.query('CALL lent_write_then_fail()');
            }).catch(e => e);

            expect(error).toBeInstanceOf(Error);
            expect([error.errno, error.sqlState, error.sent]).toEqual([1644, '45000', true]);
            // no node was tried before this one
            expect(error.nodeErrors).toEqual([]);
            expect(await rows('fail')).toBe(1);
        });

    it('a write, then a statement that fails: the write ran once, no other node', async () => {
        let attempts = 0;
        const error = await cluster.withConnection(async conn => {
            attempts++;
            await conn.execute('CALL lent_write(?, @id)', ['twice?']);
            await conn.query('SELECT * FROM no_such_table');
        }).catch(e => e);

        expect([error.errno, error.sent, attempts]).toEqual([1146, true, 1]);
        expect(await rows('twice?')).toBe(1);
    });

    // #202. One node and one connection, so each call gets the connection the call before it
    // had. Every USE and probe a mysql2 connection is asked to send is written down: only the
    // pool and fn send them
    describe('the round trips of a call', () => {
        let one: ReturnType<typeof createPoolCluster>;
        let sent: string[] = [];
        let restore = () => undefined;

        beforeAll(async () => {
            one = createPoolCluster({
                clusterName: 'lent-one',
                useClusterHashing: false,
                defaultPoolSettings: {
                    user: env.MDC_GALERA_USER,
                    password: env.MDC_GALERA_PASSWORD,
                    database: env.MDC_GALERA_DATABASE,
                    connectionLimit: 1
                },
                hosts: [{
                    host: env.MDC_GALERA_HOST, port: Number(env.MDC_GALERA_PORT1), id: 1,
                    name: 'node1'
                }],
                logger: logger()
            });
            await one.connect();
            await one.ready;
        });
        afterAll(() => cleanUp(() => one?.disconnect()));

        beforeEach(() => {
            sent = [];
            let owner: any = (mysql as any).Connection.prototype;
            while (!Object.prototype.hasOwnProperty.call(owner, 'query')) {
                owner = Object.getPrototypeOf(owner);
            }
            const original = owner.query;
            const spy = jest.spyOn(owner, 'query').mockImplementation(
                function (this: unknown, ...args: any[]) {
                    const sql = typeof args[0] === 'string' ? args[0] : args[0]?.sql;
                    if (sql === PROBE || /^USE /i.test(sql ?? '')) sent.push(sql);
                    return original.apply(this, args);
                }
            );
            restore = () => spy.mockRestore();
        });
        afterEach(() => restore());

        it('the OUT-parameter call twice on one connection: no USE and no probe before fn, and ' +
            'the reset between them', async () => {
            const outputs = () => one.withConnection(async conn => {
                const [left] = await conn.query<any>('SELECT @x AS x');
                await conn.execute('CALL lent_twice(?, @x)', [21]);
                const [row] = await conn.query<any>('SELECT @x AS x, CONNECTION_ID() AS id');
                return { ...row, left: left.x };
            });

            const before = await outputs();
            const after = await outputs();

            expect([before.x, after.x, before.left, after.left]).toEqual([42, 42, null, null]);
            expect(after.id).toBe(before.id);
            expect(sent).toEqual([]);
        });

        it('a USE inside fn: the server says the session changed, so the next call sends USE ' +
            'first and runs on the database of the pool', async () => {
            const where = 'SELECT DATABASE() AS db, CONNECTION_ID() AS id';
            const away = await one.withConnection(async conn => {
                await conn.query('USE information_schema');
                return (await conn.query<any>(where))[0];
            });
            const back = await one.withConnection(async conn => (await conn.query<any>(where))[0]);

            expect(away.db).toBe('information_schema');
            expect([back.db, back.id]).toEqual([env.MDC_GALERA_DATABASE, away.id]);
            const pools = 'USE ' + mysql.escapeId(env.MDC_GALERA_DATABASE);
            expect(sent).toEqual(['USE information_schema', pools]);
        });

        it('values in the text after the reset: one probe before the first, none after',
            async () => {
                const values = await one.withConnection(async conn => [
                    (await conn.query<any>('SELECT ? AS v', ['a']))[0].v,
                    (await conn.query<any>('SELECT ? AS v', ["b'c"]))[0].v
                ]);

                expect(values).toEqual(['a', "b'c"]);
                expect(sent).toEqual([PROBE]);
            });
    });

    // A node out of the primary component answers DO 0 and USE with 1047 too (measured on
    // the rig), so a borrow that sends one of them moves on with sent false before fn runs.
    // The borrow of withConnection() sends no probe (#202), and no USE on a connection on the
    // database of the pool. A query() of DO 0 leaves the connection of the node asked first
    // clean and on that database, and it is the one the next borrow takes from that node
    it('a node that answers the first statement of fn with 1047: fn runs again on another ' +
        'node, within the same call', async () => {
        expect(cluster.nodes().map(node => node.isValid)).toEqual([true, true, true]);
        out = first();
        await cluster.query('DO 0');
        await isolate(out, 1);
        // it sees that it is out about 6 s later
        await until(async () => await status(out, 'wsrep_cluster_status') === 'non-Primary',
            `node ${out} out of the primary component`, 60000);
        // the check of the node, up to 15 s away, can take it out or reorder the nodes first
        if (!isValid(out) || first() !== out) {
            throw new Error(`the check moved node ${out} before the call: the scenario was ` +
                'not shown, run the suite again');
        }

        const nodes: number[] = [];
        const errors: unknown[] = [];
        const started = Date.now();
        const read = await cluster.withConnection(async conn => {
            nodes.push(conn.nodeId);
            const [who] = await conn.query<any>(WHO).catch(e => {
                errors.push(e);
                throw e;
            });
            await conn.execute('CALL lent_twice(?, @x)', [4]);
            const [row] = await conn.query<any>('SELECT @x AS x');
            return { ...who, x: row.x };
        });
        const took = Date.now() - started;

        expect(nodes).toHaveLength(2);
        expect(nodes[0]).toBe(out);
        expect(nodes[1]).not.toBe(out);
        expect(errors.map((e: any) => [e.errno, e.nodeId, e.sent])).toEqual([[1047, out, true]]);
        expect(read.host).toBe(hostnames[nodes[1]]);
        expect(read.x).toBe(8);
        expect(took).toBeLessThan(1000);

        const back = out;
        await isolate(back, 0);
        await until(() => synced(back), `node ${back} Synced again`, 120000);
        out = undefined;
    }, 200000);
});
