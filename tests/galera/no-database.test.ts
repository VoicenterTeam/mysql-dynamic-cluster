import { createPoolCluster } from '../../index';
import { cleanUp, describeRig, logger, readEnv } from './support';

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
