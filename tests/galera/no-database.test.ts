import { createPoolCluster } from '../../index';
import { cleanUp, describeRig, logger, readEnv, rootTo } from './support';

// #186 on the Galera rig: a pool with no database setting. MySQL has no USE back to no
// database, and answers USE with an empty name with 1046, no database selected. So a query
// with no database, after its connection went to one, runs on that database. The package's
// default settings, as the app user, cluster hashing off, one node and one connection: each
// call gets the connection of the call before it. Skipped unless MDC_TEST_GALERA is set
describeRig('a pool with no database, on Galera', () => {
    let env: Record<string, string>;
    let cluster: ReturnType<typeof createPoolCluster>;
    const log = logger();

    beforeAll(async () => {
        env = readEnv();
        cluster = createPoolCluster({
            clusterName: 'nodb',
            useClusterHashing: false,
            defaultPoolSettings: {
                user: env.MDC_GALERA_USER,
                password: env.MDC_GALERA_PASSWORD,
                // none: the default of the settings schema, which the type asks to state
                database: '',
                connectionLimit: 1
            },
            hosts: [{ host: env.MDC_GALERA_HOST, port: Number(env.MDC_GALERA_PORT1), id: 1 }],
            logger: log
        });
        await cluster.connect();
        await cluster.ready;
    });

    afterAll(() => cleanUp(() => cluster?.disconnect()));

    // the database the query ran on, as the server saw it
    const ranOn = async (options: object = {}): Promise<string | null> => {
        const rows = await cluster.query(
            'SELECT DATABASE() AS db', undefined, { redis: false, ...options }
        ) as any[];
        return rows[0].db;
    };

    it('a query with none after one on a database runs on that database', async () => {
        expect(await ranOn()).toBeNull();
        expect(await ranOn({ database: env.MDC_GALERA_DATABASE })).toBe(env.MDC_GALERA_DATABASE);
        expect(await ranOn()).toBe(env.MDC_GALERA_DATABASE);
        expect(log.error).not.toHaveBeenCalled();
    });

    it('a query with none after the app had the connection and sent its own USE', async () => {
        const { connection } = await cluster.getConnection();
        await connection.promise().query('USE `' + env.MDC_GALERA_DATABASE + '`');
        connection.release();

        expect(await ranOn()).toBe(env.MDC_GALERA_DATABASE);
        expect(log.error).not.toHaveBeenCalled();
    });

    it('an execute() prepared before the app moved the session runs where a text query does',
        async () => {
            const bound = async (options: object = {}): Promise<string | null> => {
                const rows = await cluster.execute(
                    'SELECT DATABASE() AS db, ? AS v', [1], { redis: false, ...options }
                ) as any[];
                return rows[0].db;
            };
            // prepared on that database, whatever the rows before left
            expect(await bound({ database: env.MDC_GALERA_DATABASE }))
                .toBe(env.MDC_GALERA_DATABASE);
            // the app's own USE, through query(): the header says the session changed
            await cluster.query('USE information_schema', undefined, { redis: false });

            expect([await ranOn(), await bound()])
                .toEqual(['information_schema', 'information_schema']);
            expect(log.error).not.toHaveBeenCalled();
        });
});

// The case of the issue. The setup reads the version in the hashing schema, then drops that
// schema with no database, on the same connection. As root: only root may create the schema.
// From dist/, so run `npm run build` first (docs/known-issues.md #7)
describeRig('cluster hashing on a pool with no database, on Galera', () => {
    const SCHEMA = 'nodbhash_mysql_dynamic_cluster';
    let env: Record<string, string>;
    let cluster: any;
    const log = logger();
    const asRoot = async (...statements: string[]): Promise<any[]> => {
        const root = await rootTo(env, 1);
        let rows: any;
        await cleanUp(async () => {
            for (const sql of statements) [rows] = await root.query(sql);
        }, () => root.end());
        return rows;
    };

    beforeAll(() => { env = readEnv(); });

    afterAll(() => cleanUp(
        () => cluster?.disconnect(), () => asRoot(`DROP SCHEMA IF EXISTS ${SCHEMA}`)
    ));

    it('a schema at another version is dropped and built again, and hashing is on', async () => {
        await asRoot(
            `DROP SCHEMA IF EXISTS ${SCHEMA}`, `CREATE SCHEMA ${SCHEMA}`,
            `CREATE TABLE ${SCHEMA}.metadata (version INT PRIMARY KEY)`,
            `INSERT INTO ${SCHEMA}.metadata VALUES (0)`,
            `CREATE TABLE ${SCHEMA}.of_version_0 (id INT PRIMARY KEY)`
        );
        cluster = require('../../dist/index').createPoolCluster({
            clusterName: 'nodbhash',
            useClusterHashing: true,
            defaultPoolSettings: {
                user: 'root', password: env.MDC_GALERA_ROOT_PASSWORD, database: '',
                connectionLimit: 1
            },
            hosts: [{ host: env.MDC_GALERA_HOST, port: Number(env.MDC_GALERA_PORT1), id: 1 }],
            logger: log
        });
        await cluster.connect();
        await cluster.ready;

        expect(log.error).not.toHaveBeenCalled();
        expect(cluster._clusterHashing.connected).toBe(true);
        const tables = await asRoot('SELECT TABLE_NAME AS name FROM information_schema.TABLES ' +
            `WHERE TABLE_SCHEMA = '${SCHEMA}'`);
        const names = tables.map(row => row.name);
        expect(names).toContain('node_services');
        expect(names).not.toContain('of_version_0');
    });
});
