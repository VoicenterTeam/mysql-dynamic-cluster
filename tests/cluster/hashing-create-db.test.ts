jest.mock('../../src/utils/Logger', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}));

import { ClusterHashing } from '../../src/cluster/ClusterHashing';

// Hashing starts after the first pool that connects, which need not be the first pool of the
// settings. _createDB runs its statements on the first valid pool (#43)
const pool = (id: number, isValid: boolean): any => ({
    id, name: 'node' + id, host: 'host' + id, port: 3306,
    status: { isValid, loadScore: id },
    multiStatementQuery: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue([])
});

// hashing built without the config singletons. The asset path is dist-relative
// (known-issues #7), so the SQL files are handed in directly
const makeHashing = (pools: any[]): any => {
    const hashing: any = new ClusterHashing(
        { pools, query: jest.fn().mockResolvedValue([]) } as any,
        'c', { nextCheckTime: 5000, dbName: 'x' }
    );
    hashing._readFilesInDir = jest.fn(() => ({
        fileNames: ['SP_NodeInsert'], fileContents: ['create procedure SP_NodeInsert() ...']
    }));
    return hashing;
};
const calls = (pools: any[]) => pools.map(candidate =>
    candidate.multiStatementQuery.mock.calls.length + candidate.query.mock.calls.length);

describe('ClusterHashing._createDB', () => {
    it.each([
        ['the first pool is valid', [true, true, true], [5, 0, 0]],
        ['the first pool is not valid', [false, true, true], [0, 5, 0]],
        ['only the last pool is valid', [false, false, true], [0, 0, 5]]
    ])('runs every statement on the first valid pool when %s', async (_name, valid, expected) => {
        const pools = valid.map((isValid, index) => pool(index + 1, isValid));
        await makeHashing(pools)._createDB();

        expect(calls(pools)).toEqual(expected);
    });

    it('runs nothing on a pool when no pool is valid, and rejects', async () => {
        const pools = [pool(1, false), pool(2, false)];
        const hashing = makeHashing(pools);

        await expect(hashing._createDB()).rejects.toThrow('No valid node');
        expect(calls(pools)).toEqual([0, 0]);
        expect(hashing._cluster.query).not.toHaveBeenCalled();
    });
});

// #179. Galera applies DDL on the node that ran it before the statement returns, and on the
// other nodes a little later. So a setup run sends every statement to one pool, the first valid
// one: from the version check to the first status check. Before, the schema, the metadata row,
// the node rows and the first check went through the cluster, to any node, and under load the
// INSERT into metadata met a node that had no metadata table yet
describe('a setup run of ClusterHashing.connect()', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    // what a node answers: a schema that is there or not, at the current version
    const answers = (schema: boolean) => jest.fn(async (sql: string) => {
        if (sql.startsWith('show databases')) return schema ? [{ Database: 'c_x' }] : [];
        if (sql.startsWith('SELECT version')) return [{ version: 1 }];
        if (sql.includes('information_schema.COLUMNS')) return [{ type: 'smallint unsigned' }];
        if (sql.includes('information_schema.ROUTINES')) return [{ access: 'READS SQL DATA' }];
        if (sql.includes('information_schema.PARAMETERS')) return [{ type: 'smallint unsigned' }];
        if (sql.includes('FN_GetServiceNodeMapping() AS Result')) return [{ Result: [] }];
        return [];
    });
    const setup = (schema: boolean) => {
        const pools = [pool(1, false), pool(2, true), pool(3, true)];
        pools.forEach(candidate => { candidate.query = answers(schema); });
        const hashing = makeHashing(pools);
        hashing._cluster.query = answers(schema);
        hashing._cluster.execute = jest.fn().mockResolvedValue([]);
        return { pools, hashing, sent: (index: number) => pools[index].query.mock.calls.map(
            ([sql, options, , call]: any[]) => [sql.split(' ')[0], options, call]) };
    };

    it('on a new schema: every statement on the first valid pool, none through the cluster',
        async () => {
            const { pools, hashing, sent } = setup(false);

            await hashing.connect();

            expect(sent(1)).toEqual([
                ['show', {}, {}],
                ['DROP', {}, {}],
                ['CREATE', {}, {}],
                ['INSERT', { database: 'c_x' }, {}],
                ...[1, 2, 3].map(id => ['CALL', { database: 'c_x', execute: true },
                    { values: [id, 'node' + id, 'host' + id, 3306] }]),
                ['SELECT', { database: 'c_x' }, undefined]
            ]);
            expect(pools[1].multiStatementQuery).toHaveBeenCalledTimes(3);
            expect([pools[0], pools[2]].map(other => other.query.mock.calls.length
                + other.multiStatementQuery.mock.calls.length)).toEqual([0, 0]);
            expect(hashing._cluster.query).not.toHaveBeenCalled();
            expect(hashing._cluster.execute).not.toHaveBeenCalled();
            expect(hashing.connected).toBe(true);
            hashing.stop();
        });

    it('on a current schema: the version check, the upgrade checks and the node rows on that pool',
        async () => {
            const { pools, hashing, sent } = setup(true);

            await hashing.connect();

            // the version read and the upgrade checks run in the hashing schema
            const inSchema = { database: 'c_x' };
            expect(sent(1)).toEqual([
                ['show', {}, {}],
                ['SELECT', inSchema, {}],
                ...Array(3).fill(['SELECT', { ...inSchema, execute: true }, { values: ['c_x'] }]),
                ...[1, 2, 3].map(id => ['CALL', { ...inSchema, execute: true },
                    { values: [id, 'node' + id, 'host' + id, 3306] }]),
                ['SELECT', inSchema, undefined]
            ]);
            expect(pools[1].multiStatementQuery).not.toHaveBeenCalled();
            expect(pools[2].query).not.toHaveBeenCalled();
            expect(hashing._cluster.query).not.toHaveBeenCalled();
            hashing.stop();
        });

    // Hashing starts after the first pool that connected, and the pools before it in the
    // settings turn valid during the run: it stays on the pool it chose
    it('stays on its pool when an earlier pool turns valid during the run', async () => {
        const { pools, hashing } = setup(false);
        const answer = pools[1].query.getMockImplementation();
        pools[1].query.mockImplementation(async (sql: string) => {
            if (sql.startsWith('show databases')) pools[0].status.isValid = true;
            return answer(sql);
        });

        await hashing.connect();

        expect(pools[0].query).not.toHaveBeenCalled();
        expect(pools[0].multiStatementQuery).not.toHaveBeenCalled();
        expect(pools[1].multiStatementQuery).toHaveBeenCalledTimes(3);
        hashing.stop();
    });

    it('the checks of the timer after it go through the cluster again', async () => {
        const { pools, hashing } = setup(false);
        await hashing.connect();
        const onPool = pools[1].query.mock.calls.length;

        jest.advanceTimersByTime(5000);
        await Promise.resolve();

        expect(hashing._cluster.query).toHaveBeenCalledTimes(1);
        expect(hashing._cluster.query.mock.calls[0][0]).toContain('FN_GetServiceNodeMapping');
        expect(pools[1].query.mock.calls.length).toBe(onPool);
        hashing.stop();
    });

    it('a run after a stop() picks the first valid pool again', async () => {
        const { pools, hashing } = setup(false);
        await hashing.connect();
        hashing.stop();
        pools[1].status.isValid = false;

        await hashing.connect();

        expect(pools[2].query).toHaveBeenCalled();
        expect(pools[2].multiStatementQuery).toHaveBeenCalledTimes(3);
        hashing.stop();
    });
});
