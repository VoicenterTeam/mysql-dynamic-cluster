import mysql from 'mysql2';
import { createPoolCluster } from '../../index';
import { cleanUp, describeRig, logger, readEnv, rootTo, untilEveryNode } from './support';

// The timezone setting (#196) on the three-node Galera rig (tests/rig/galera.sh), MySQL 8.0.42.
// Skipped unless MDC_TEST_GALERA is set. Each node gets a cluster of its own per setting. In a
// process whose offset is 0, as on this machine, 'Z' writes and reads as a cluster without the
// setting does: -05:30 is the offset of no process here, so its rows tell the setting from
// 'local' anywhere. Run it with TZ=Asia/Jerusalem as well, where 'Z' does too
const LONG = 600000;
const TABLE = 'tz_196';
const D = new Date('2026-01-01T00:00:00Z');

const pad = (n: number) => String(n).padStart(2, '0');
// D in the timezone of the process, as mysql2's 'local' writes it
const LOCAL_TEXT = `${D.getFullYear()}-${pad(D.getMonth() + 1)}-${pad(D.getDate())} ` +
    `${pad(D.getHours())}:${pad(D.getMinutes())}:${pad(D.getSeconds())}.000`;
// the moment the DATETIME '2026-01-01 00:00:00' is in the timezone of the process
const LOCAL_READ = new Date(2026, 0, 1, 0, 0, 0).toISOString();

// [the setting, the text of D, what '2026-01-01 00:00:00' reads back as]
const ZONES: [string | undefined, string, string][] = [
    ['Z', '2026-01-01 00:00:00.000', '2026-01-01T00:00:00.000Z'],
    ['-05:30', '2025-12-31 18:30:00.000', '2026-01-01T05:30:00.000Z'],
    [undefined, LOCAL_TEXT, LOCAL_READ]
];
// [the node, the setting, the text of D, the read, the index of the setting]
const CASES = [1, 2, 3].flatMap(node => ZONES.map(([zone, text, read], index) =>
    [node, zone, text, read, index] as [number, string | undefined, string, string, number]));

describeRig('the timezone setting on MySQL 8.0.42', () => {
    let env: Record<string, string>;

    beforeAll(async () => {
        env = readEnv();
        const root = await rootTo(env, 1);
        try {
            await root.query(`DROP TABLE IF EXISTS ${TABLE}`);
            await root.query(`CREATE TABLE ${TABLE} (id INT PRIMARY KEY, d DATETIME(3))`);
        } finally {
            await root.end();
        }
        await untilEveryNode(env,
            `SELECT COUNT(*) FROM information_schema.tables WHERE table_name = '${TABLE}'`,
            'the table');
    });

    afterAll(async () => {
        const root = await rootTo(env, 1);
        await cleanUp(() => root.query(`DROP TABLE IF EXISTS ${TABLE}`), () => root.end());
    });

    describe.each(CASES)('node %d, timezone %j', (node, zone, text, read, index) => {
        let cluster: any;
        let options: any[];
        // a row of this case: 10 per node, one more per setting
        const id = node * 10 + index;

        // No flags: the pool logs in once to read the version. A healthCheck block: the checks
        // have a connection of their own
        beforeAll(async () => {
            const createPool = jest.spyOn(mysql, 'createPool');
            const createConnection = jest.spyOn(mysql, 'createConnection');
            try {
                cluster = createPoolCluster({
                    clusterName: 'tz',
                    useClusterHashing: false,
                    defaultPoolSettings: {
                        user: env.MDC_GALERA_USER,
                        password: env.MDC_GALERA_PASSWORD,
                        database: env.MDC_GALERA_DATABASE,
                        healthCheck: { interval: LONG, passive: false },
                        ...(zone === undefined ? {} : { timezone: zone })
                    },
                    hosts: [{ host: env.MDC_GALERA_HOST, port: Number(env['MDC_GALERA_PORT' + node]) }],
                    logger: logger()
                });
                await cluster.connect();
                const [result] = await cluster.ready;
                expect(result.ok).toBe(true);
                options = [...createPool.mock.calls, ...createConnection.mock.calls]
                    .map(call => call[0]);
            } finally {
                createPool.mockRestore();
                createConnection.mockRestore();
            }
        });

        afterAll(async () => {
            await cluster?.disconnect();
        });

        it('the pool, the version login and the check connection get it', () => {
            expect(options).toHaveLength(3);
            for (const option of options) {
                if (zone === undefined) expect('timezone' in option).toBe(false);
                else expect(option.timezone).toBe(zone);
            }
        });

        it('query() sends D in it', async () => {
            const rows = await cluster.query('SELECT CAST(? AS CHAR) AS s', [D]);

            expect(rows[0].s).toBe(text);
        });

        it('execute() binds D in it', async () => {
            const rows = await cluster.execute('SELECT CAST(? AS CHAR) AS s', [D]);

            // a bound DATETIME with no milliseconds has no fraction
            expect(rows[0].s).toBe(text.slice(0, 19));
        });

        it('a DATETIME reads back in it, through query() and execute()', async () => {
            const sql = "SELECT CAST('2026-01-01 00:00:00' AS DATETIME) AS d";
            const [byQuery] = await cluster.query(sql);
            const [byExecute] = await cluster.execute(sql);

            expect(byQuery.d.toISOString()).toBe(read);
            expect(byExecute.d.toISOString()).toBe(read);
        });

        it('a connection of getConnection() has it', async () => {
            const { connection } = await cluster.getConnection();
            try {
                const [rows] = await connection.promise().query('SELECT CAST(? AS CHAR) AS s', [D]);

                expect(connection.config.timezone).toBe(zone ?? 'local');
                expect(rows[0].s).toBe(text);
            } finally {
                connection.release();
            }
        });

        it('a row written with D holds its text, read on another node', async () => {
            await cluster.query(`INSERT INTO ${TABLE} (id, d) VALUES (?, ?)`, [id, D]);
            await cluster.execute(`INSERT INTO ${TABLE} (id, d) VALUES (?, ?)`, [id + 100, D]);

            const other = await rootTo(env, node % 3 + 1);
            try {
                // the read waits until that node applied every write the cluster committed
                await other.query('SET SESSION wsrep_sync_wait = 1');
                const [rows]: any = await other.query(
                    `SELECT id, CAST(d AS CHAR) AS s FROM ${TABLE} WHERE id IN (?, ?) ORDER BY id`,
                    [id, id + 100]);

                expect(rows).toEqual([{ id, s: text }, { id: id + 100, s: text }]);
            } finally {
                await other.end();
            }
        });
    });
});
