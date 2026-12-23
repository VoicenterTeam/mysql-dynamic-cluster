import mysqlPromise from 'mysql2/promise';
import { createPoolCluster } from '../../index';
import { cleanUp, describeRig, logger, readEnv, rootTo, until } from './support';

// #219 on the Galera rig, MySQL 8.0.42: with killOnAbort, the statement of a call that aborted,
// also one inside fn of withConnection(),
// no longer runs on the server by the time the call settled, as measured here: the server
// answers the KILL once it marked the statement, which stops at its next check. Without it the
// server runs it on, since it notices the closed connection only when it writes to it. One
// node: KILL is local to a node.
// Skipped unless MDC_TEST_GALERA is set
const TABLE = 'contract_kill';
// a statement that computes for minutes before it writes a row
const LONG_SELECT = "SELECT BENCHMARK(2000000000, MD5('kill')) AS b";
// a write that waits for the row lock another session holds
const WAITING_UPDATE = `UPDATE ${TABLE} SET v = v + 1 WHERE id = 1`;

describeRig('killOnAbort on Galera', () => {
    // read in beforeAll: the body of a skipped describe still runs, with no env file
    let env: Record<string, string>;
    let root: mysqlPromise.Connection;
    let cluster: ReturnType<typeof createPoolCluster>;

    // the threads of the app user that run `sql` on the node now
    const running = async (sql: string): Promise<number[]> => {
        const [rows] = await root.query(
            'SELECT ID AS id FROM information_schema.PROCESSLIST WHERE USER = ? AND INFO = ?',
            [env.MDC_GALERA_USER, sql]
        ) as any;
        return rows.map((row: { id: number }) => Number(row.id));
    };

    // A call of `sql` aborted once it runs on the node: what it settled with, and the threads
    // that still run it at that moment
    const abortWhenRunning = async (sql: string, options: object) => {
        const controller = new AbortController();
        const settled = cluster.query(sql, undefined, {
            signal: controller.signal, redis: false, timeout: 60000, ...options
        }).then(() => 'resolved', (error: unknown) => error);
        await until(async () => (await running(sql)).length > 0, 'the statement to run', 10000);
        const reason = new Error('given up');
        controller.abort(reason);
        const error = await settled;
        return { error, reason, still: await running(sql) };
    };

    beforeAll(async () => {
        env = readEnv();
        root = await rootTo(env, 1);
        await root.query(`DROP TABLE IF EXISTS ${TABLE}`);
        await root.query(`CREATE TABLE ${TABLE} (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await root.query(`INSERT INTO ${TABLE} VALUES (1, 0)`);
        cluster = createPoolCluster({
            clusterName: 'kill',
            useClusterHashing: false,
            defaultPoolSettings: {
                user: env.MDC_GALERA_USER,
                password: env.MDC_GALERA_PASSWORD,
                database: env.MDC_GALERA_DATABASE
            },
            hosts: [{ host: env.MDC_GALERA_HOST, port: Number(env.MDC_GALERA_PORT1), id: 1 }],
            logger: logger()
        });
        await cluster.connect();
        await cluster.ready;
    });

    afterAll(() => cleanUp(
        () => cluster?.disconnect(),
        async () => {
            for (const sql of [LONG_SELECT, WAITING_UPDATE]) {
                for (const id of await running(sql)) await root.query(`KILL QUERY ${id}`);
            }
        },
        () => root?.query('ROLLBACK'),
        () => root?.query(`DROP TABLE IF EXISTS ${TABLE}`),
        () => root?.end()
    ));

    it('a long SELECT no longer runs once the call settled', async () => {
        const { error, reason, still } = await abortWhenRunning(LONG_SELECT, { killOnAbort: true });

        expect(error).toBe(reason);
        expect(still).toEqual([]);
    });

    it('a long SELECT inside fn of withConnection() no longer runs once the call settled',
        async () => {
            const controller = new AbortController();
            const settled = cluster.withConnection(conn => conn.query(LONG_SELECT), {
                signal: controller.signal, timeout: 60000, killOnAbort: true
            }).then(() => 'resolved', (error: unknown) => error);
            await until(async () => (await running(LONG_SELECT)).length > 0,
                'the statement to run', 10000);
            const reason = new Error('given up');
            controller.abort(reason);

            expect(await settled).toBe(reason);
            expect(await running(LONG_SELECT)).toEqual([]);
        });

    it('without the option the SELECT runs on after the call settled', async () => {
        const { error, reason, still } = await abortWhenRunning(LONG_SELECT, {});

        expect(error).toBe(reason);
        expect(still).toHaveLength(1);
        await root.query(`KILL QUERY ${still[0]}`);
    });

    it('an UPDATE that waits for a row lock no longer runs, and the row stays as it was',
        async () => {
            await root.query('START TRANSACTION');
            await root.query(`SELECT v FROM ${TABLE} WHERE id = 1 FOR UPDATE`);
            let still: number[];
            try {
                const aborted = await abortWhenRunning(WAITING_UPDATE, { killOnAbort: true });
                expect(aborted.error).toBe(aborted.reason);
                still = aborted.still;
            } finally {
                await root.query('ROLLBACK');
            }

            expect(still).toEqual([]);
            const [rows] = await root.query(`SELECT v FROM ${TABLE} WHERE id = 1`) as any;
            expect(rows[0].v).toBe(0);
        });
});
