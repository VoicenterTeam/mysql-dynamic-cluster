jest.mock('../../src/utils/Logger', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}));

import { ClusterHashing } from '../../src/cluster/ClusterHashing';
import Logger from '../../src/utils/Logger';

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
    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
    });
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
                ['SELECT', { database: 'c_x' }, {}]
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
                ['SELECT', inSchema, {}]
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

    // GaleraCluster hands over the pool whose connect passed. After a reconnect another pool can
    // still look valid from before the disconnect(), while its own connect runs
    it('takes the pool that just passed, not an earlier one that still looks valid', async () => {
        const { pools, hashing } = setup(false);
        pools[1].query = jest.fn().mockRejectedValue(new Error('Pool is closed.'));

        await hashing.connect(pools[2]);

        expect(calls(pools)).toEqual([0, 0, 11]);
        expect(hashing.connected).toBe(true);
        hashing.stop();
    });

    it('takes the first valid pool when the one that passed is not valid any more', async () => {
        const { pools, hashing } = setup(false);

        await hashing.connect(pools[0]);

        expect(calls(pools)).toEqual([0, 11, 0]);
        hashing.stop();
    });

    const lines = (level: 'error' | 'info') =>
        (Logger[level] as jest.Mock).mock.calls.map(([line]) => line);
    const gone = 'Pool node2 went down during the hashing setup';
    // the pool turns invalid under the first statement that starts with `at`, which then fails
    const goesDown = (failing: any, at: string) => {
        const answer = failing.query.getMockImplementation();
        failing.query.mockImplementation(async (sql: string) => {
            if (!sql.startsWith(at)) return answer(sql);
            failing.status.isValid = false;
            throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        });
    };

    // a silent node held each statement left for the 10 s connect timeout
    it('its pool goes down in the upgrade checks: no more statements, the first check elsewhere',
        async () => {
            const { pools, hashing, sent } = setup(true);
            goesDown(pools[1], 'SELECT COLUMN_TYPE');

            await hashing.connect();

            expect(sent(1).map(([verb]: string[]) => verb)).toEqual(['show', 'SELECT', 'SELECT']);
            expect([pools[0], pools[2]].map(other => calls([other])[0])).toEqual([0, 0]);
            expect(hashing._cluster.query.mock.calls.map(([sql]: string[]) => sql))
                .toEqual(['SELECT FN_GetServiceNodeMapping() AS Result;']);
            expect(hashing.connected).toBe(true);
            // the failed statement with its pool and code, the two steps after it, the node rows
            expect(lines('error')).toEqual([
                'Query failed in pool node2: connect ETIMEDOUT (code ETIMEDOUT)',
                expect.stringContaining('(node.port smallint unsigned) failed: connect ETIMEDOUT'),
                expect.stringContaining('READS SQL DATA) failed: ' + gone),
                expect.stringContaining('_Port smallint unsigned) failed: ' + gone),
                gone, gone, gone
            ]);
            hashing.stop();
        });

    // one check over a limit of the validator, such as Threads_running, on a node that answers
    it('its pool turns invalid but answers: the run finishes on it', async () => {
        const { pools, hashing } = setup(false);
        pools[1].multiStatementQuery.mockImplementationOnce(async () => {
            pools[1].status.isValid = false;
        });

        await hashing.connect();

        expect(calls(pools)).toEqual([0, 11, 0]);
        expect(hashing._cluster.query).not.toHaveBeenCalled();
        expect(hashing.connected).toBe(true);
        hashing.stop();
    });

    // a failed node row with the pool valid, then the pool invalid with the next row answered
    it('a failure before its pool turned invalid does not end the run once it answers again',
        async () => {
            const { pools, hashing } = setup(false);
            const answer = pools[1].query.getMockImplementation();
            let rows = 0;
            pools[1].query.mockImplementation(async (sql: string) => {
                if (!sql.startsWith('CALL')) return answer(sql);
                rows++;
                if (rows === 1) throw new Error('a row failed');
                if (rows === 2) pools[1].status.isValid = false;
                return [];
            });

            await hashing.connect();

            expect(calls(pools)).toEqual([0, 11, 0]);
            expect(hashing._cluster.query).not.toHaveBeenCalled();
            expect(hashing.connected).toBe(true);
            hashing.stop();
        });

    // The first check of a run comes after its steps, so the next run does not wait for it. Its
    // failure must not end that run when its pool turned invalid but answers
    it('the late first check of a stopped run does not end the next run', async () => {
        const { pools, hashing } = setup(true);
        const answer = pools[1].query.getMockImplementation();
        let failCheck: (error: Error) => void;
        pools[1].query.mockImplementation((sql: string) => sql.includes('AS Result')
            ? new Promise((_resolve, reject) => { failCheck = reject; }) : answer(sql));
        const first = hashing.connect(pools[1]);
        for (let i = 0; i < 100 && !failCheck; i++) await Promise.resolve();
        hashing.stop();

        // between two statements of the next run: an answer of its own would clear the mark
        const insertNodes = hashing._insertNodes.bind(hashing);
        hashing._insertNodes = async () => {
            pools[2].status.isValid = false;
            failCheck(new Error('silent'));
            await first;
            return insertNodes();
        };
        await hashing.connect(pools[2]);

        const rows = pools[2].query.mock.calls.filter(([sql]: string[]) => sql.startsWith('CALL'));
        expect(rows).toHaveLength(3);
        expect(hashing.connected).toBe(true);
        hashing.stop();
    });

    // the version read of a schema that is fine: no other node may get the drop
    it('its pool goes down under the version read: rejects, and drops the schema nowhere',
        async () => {
            const { pools, hashing } = setup(true);
            goesDown(pools[1], 'SELECT version');

            await expect(hashing.connect()).rejects.toThrow(gone);

            expect(calls(pools)).toEqual([0, 2, 0]);
            expect(hashing._cluster.query).not.toHaveBeenCalled();
            expect(hashing.connected).toBe(false);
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

// #185. The write of a pin goes through the cluster. A node that has not yet applied the node
// rows or the procedure the setup wrote answers 1452 or 1305: the write goes once more, to the
// pool of the setup, which has them. Any other failure is logged as before
describe('updateNodeForService on a node that has not caught up', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    beforeEach(() => jest.clearAllMocks());

    const failure = (errno: number, nodeId: number) =>
        Object.assign(new Error('failed with ' + errno), { errno, code: 'E' + errno, nodeId });
    // connected, with pools[1] as the pool of the setup; the cluster fails the write with `error`.
    // The node that failed (3 in most rows) is not the one the service is pinned to (2)
    const connected = async (error: Error) => {
        const pools = [pool(1, false), pool(2, true), pool(3, true)];
        pools.forEach(candidate => {
            candidate.query = jest.fn(async (sql: string) =>
                sql.includes('FN_GetServiceNodeMapping') ? [{ Result: [] }] : []);
        });
        const hashing = makeHashing(pools);
        hashing._cluster.execute = jest.fn().mockRejectedValue(error);
        await hashing.connect();
        expect(hashing.connected).toBe(true);
        jest.clearAllMocks();
        return { pools, hashing };
    };
    const ONCE_MORE = ['CALL SP_NodeServiceUpdate(?, ?);', { database: 'c_x', execute: true }, {},
        { values: [5, 2] }];

    it.each([1452, 1305])('%s from another node: once more on the pool of the setup, pinned',
        async errno => {
            const { pools, hashing } = await connected(failure(errno, 3));

            await hashing.updateNodeForService(5, 2);

            expect(hashing._cluster.execute).toHaveBeenCalledTimes(1);
            expect(pools[1].query.mock.calls).toEqual([ONCE_MORE]);
            expect(hashing.getNodeByService(5)).toBe(2);
            expect(Logger.error).not.toHaveBeenCalled();
            expect((Logger.debug as jest.Mock).mock.calls).toEqual([[
                `Node 3 had not yet applied the hashing setup (E${errno}): ` +
                    'service 5 written on pool node2',
                { serviceId: 5, behindNodeId: 3, code: 'E' + errno, pool: 'node2' }
            ]]);
            hashing.stop();
        });

    it.each([
        ['another error', () => failure(1213, 3), () => undefined],
        ['the pool of the setup is not valid', () => failure(1452, 3),
            (pools: any[]) => { pools[1].status.isValid = false; }],
        ['the error came from the pool of the setup', () => failure(1452, 2), () => undefined]
    ])('%s: logged, not sent again, not pinned', async (_name, error, change) => {
        const { pools, hashing } = await connected(error());
        change(pools);

        await hashing.updateNodeForService(5, 2);

        expect(pools.map(candidate => candidate.query.mock.calls.length)).toEqual([0, 0, 0]);
        expect(hashing.getNodeByService(5)).toBeUndefined();
        expect(Logger.error).toHaveBeenCalledTimes(1);
        hashing.stop();
    });

    it('an earlier pool turned valid after the setup: once more on the pool of the setup',
        async () => {
            const { pools, hashing } = await connected(failure(1452, 3));
            pools[0].status.isValid = true;

            await hashing.updateNodeForService(5, 2);

            expect(pools.map(candidate => candidate.query.mock.calls.length)).toEqual([0, 1, 0]);
            expect(hashing.getNodeByService(5)).toBe(2);
            hashing.stop();
        });

    it('no setup run yet: logged, not sent again', async () => {
        const pools = [pool(1, true), pool(2, true)];
        const hashing = makeHashing(pools);
        hashing._cluster.execute = jest.fn().mockRejectedValue(failure(1452, 2));

        await hashing.updateNodeForService(5, 2);

        expect(pools.map(candidate => candidate.query.mock.calls.length)).toEqual([0, 0]);
        expect(hashing.getNodeByService(5)).toBeUndefined();
        expect(Logger.error).toHaveBeenCalledTimes(1);
    });

    it('the second attempt fails too: its error is logged, not pinned', async () => {
        const { pools, hashing } = await connected(failure(1452, 3));
        pools[1].query.mockRejectedValueOnce(
            Object.assign(new Error('failed again'), { code: 'ETIMEDOUT' }));

        await hashing.updateNodeForService(5, 2);

        expect(pools[1].query).toHaveBeenCalledTimes(1);
        expect(hashing.getNodeByService(5)).toBeUndefined();
        expect((Logger.error as jest.Mock).mock.calls)
            .toEqual([['Query failed in pool node2: failed again (code ETIMEDOUT)']]);
        // the row may be there all the same: the next write that meets a node behind goes again
        await hashing.updateNodeForService(5, 2);
        expect(pools[1].query).toHaveBeenCalledTimes(2);
        expect(hashing.getNodeByService(5)).toBe(2);
        hashing.stop();
    });

    // The write of the node row failed in the setup, so no node has it. Without this each query
    // of a service on that node would write twice, and fail twice, for as long as it runs
    it.each([1452, 1305])('the pool of the setup answers %s too: not sent again for that node ' +
        'until the next setup', async errno => {
            const { pools, hashing } = await connected(failure(errno, 3));
            const answer = pools[1].query.getMockImplementation();
            let lacking = true;
            pools[1].query.mockImplementation(async (sql: string, ...rest: any[]) => {
                if (lacking && sql.includes('SP_NodeServiceUpdate') && rest[2].values[1] === 3) {
                    throw failure(errno, 2);
                }
                return answer(sql);
            });
            const second = () => pools[1].query.mock.calls
                .filter(([sql]: string[]) => sql.includes('SP_NodeServiceUpdate')).length;

            for (let i = 0; i < 3; i++) await hashing.updateNodeForService(5, 3);
            expect([hashing._cluster.execute.mock.calls.length, second()]).toEqual([3, 1]);

            // a node whose row is there is not held back
            await hashing.updateNodeForService(6, 2);
            expect([hashing.getNodeByService(6), second()]).toEqual([2, 2]);

            hashing.stop();
            lacking = false;
            await hashing.connect(pools[1]);
            await hashing.updateNodeForService(5, 3);
            expect([hashing.getNodeByService(5), second()]).toEqual([3, 3]);
            hashing.stop();
        });

    it('a late answer to the second write of a stopped run holds nothing back in the next run',
        async () => {
            const { pools, hashing } = await connected(failure(1452, 3));
            const answer = pools[1].query.getMockImplementation();
            const written = jest.fn().mockResolvedValue([]);
            let failLate: (error: Error) => void;
            written.mockReturnValueOnce(new Promise((_resolve, reject) => { failLate = reject; }));
            pools[1].query.mockImplementation((sql: string) =>
                sql.includes('SP_NodeServiceUpdate') ? written() : answer(sql));
            const late = hashing.updateNodeForService(5, 3);
            for (let i = 0; i < 100 && !written.mock.calls.length; i++) await Promise.resolve();

            hashing.stop();
            await hashing.connect(pools[1]);
            failLate(failure(1452, 2));
            await late;
            await hashing.updateNodeForService(5, 3);

            expect(written).toHaveBeenCalledTimes(2);
            expect(hashing.getNodeByService(5)).toBe(3);
            hashing.stop();
        });
});
