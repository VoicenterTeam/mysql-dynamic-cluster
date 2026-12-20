import { RowDataPacket } from 'mysql2';
import { createPoolCluster } from '../../index';
import { describeRig, logger, readEnv } from './support';

// query() with values written into the text on a session that reads its text in a multi-byte
// charset (#48). Skipped unless MDC_TEST_GALERA is set. With the session tracking of
// character_set_client on, as MySQL 8 has it by default, mysql2 learns a SET NAMES and sends
// its text in that charset: the values are written as always. Off, mysql2 goes on sending in
// the charset of its login, and query() refuses values in the text: execute() sends them.
// A query() with values runs before the SET NAMES, so the pool read the session before it
const LONG = 600000;
const VALUES = ['a࠿\'', "it's"];
const NUMBERED = VALUES.map((value, index): [string, string] => [`value ${index + 1}`, value]);
const SESSIONS: [string, string | undefined][] = [
    ['tracked by the session', undefined],
    ['not tracked by the session', "SET SESSION session_track_system_variables = ''"]
];

describeRig('values in the text under SET NAMES gbk', () => {
    describe.each(SESSIONS)('the charset %s', (name, untrack) => {
        let cluster: any;

        // one node and one connection, so every call runs in the session the SET changed
        beforeAll(async () => {
            const env = readEnv();
            cluster = createPoolCluster({
                clusterName: 'charset',
                useClusterHashing: false,
                defaultPoolSettings: {
                    user: env.MDC_GALERA_USER,
                    password: env.MDC_GALERA_PASSWORD,
                    database: env.MDC_GALERA_DATABASE,
                    connectionLimit: 1,
                    healthCheck: { interval: LONG, passive: false }
                },
                hosts: [{ host: env.MDC_GALERA_HOST, port: Number(env.MDC_GALERA_PORT1) }],
                logger: logger()
            });
            await cluster.connect();
            await cluster.ready;
            if (untrack) await cluster.query(untrack);
            await cluster.query('SELECT ? AS v', ['before']);
            await cluster.query('SET NAMES gbk');
        });

        afterAll(async () => {
            await cluster?.disconnect();
        });

        it('the pooled connection reads its text as gbk', async () => {
            const rows = await cluster.execute('SELECT @@SESSION.character_set_client AS cs');

            expect(rows[0].cs).toBe('gbk');
        });

        it.each(NUMBERED)('execute() returns %s as one row with one column', async (_n, value) => {
            const rows = await cluster.execute('SELECT ? AS v', [value]) as RowDataPacket[];

            expect(rows).toHaveLength(1);
            expect(Object.keys(rows[0])).toEqual(['v']);
        });

        if (untrack) {
            it.each(NUMBERED)('query() refuses %s, and sends nothing', async (_n, value) => {
                const error = await cluster.query('SELECT ? AS v', [value])
                    .catch((e: any) => e);

                expect([error.code, error.sent]).toEqual(['MDC_UNSAFE_CHARSET', false]);
            });
        } else {
            it.each(NUMBERED)('query() returns %s as one row with one column',
                async (_n, value) => {
                    const rows = await cluster.query('SELECT ? AS v', [value]) as RowDataPacket[];

                    expect(rows).toHaveLength(1);
                    expect(Object.keys(rows[0])).toEqual(['v']);
                });
        }

        it(`execute() still works on the session ${name}`, async () => {
            const rows = await cluster.execute('SELECT 1 AS one');

            expect(rows[0].one).toBe(1);
        });
    });
});
