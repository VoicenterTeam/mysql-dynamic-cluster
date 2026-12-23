import { RowDataPacket } from 'mysql2';
import { createPoolCluster } from '../../index';
import { describeRig, logger, readEnv } from './support';

// query() with values written into the text on a session that reads its text in a multi-byte
// charset (#48). Skipped unless MDC_TEST_GALERA is set. With the session tracking of
// character_set_client on, as MySQL 8 has it by default, mysql2 learns a SET NAMES and sends
// its text in that charset: the values are written as always. Off, mysql2 3.26.2 and later
// still learn a SET NAMES they see, by reading the charset back. A change mysql2 does not see
// leaves it sending in the charset of its login, and query() refuses values in the text:
// execute() sends them. A query() with values runs first, so the pool read the session before
const LONG = 600000;
const VALUES = ['a࠿\'', "it's"];
const NUMBERED = VALUES.map((value, index): [string, string] => [`value ${index + 1}`, value]);
const UNTRACK = "SET SESSION session_track_system_variables = ''";
// [the session, the statement that turns its tracking off, the statements that set gbk,
// whether query() refuses values in the text after them]
const SESSIONS: [string, string | undefined, string[], boolean][] = [
    ['tracked by the session', undefined, ['SET NAMES gbk'], false],
    ['not tracked, set by a SET NAMES mysql2 sees', UNTRACK, ['SET NAMES gbk'], false],
    // EXECUTE of a prepared SET NAMES: mysql2 does not see it. Not a procedure, whose end may
    // put back the charset of its creation. The row on gbk below says whether the SET held
    ['not tracked, set by a SET NAMES mysql2 does not see', UNTRACK,
        ["PREPARE set_gbk FROM 'SET NAMES gbk'", 'EXECUTE set_gbk'], true]
];

describeRig('values in the text under SET NAMES gbk', () => {
    describe.each(SESSIONS)('the charset %s', (name, untrack, setGbk, refuses) => {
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
            for (const statement of setGbk) await cluster.query(statement);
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

        if (refuses) {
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
