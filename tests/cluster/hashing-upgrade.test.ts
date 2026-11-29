jest.mock('../../src/utils/Logger', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { ClusterHashing } from '../../src/cluster/ClusterHashing';
import Logger from '../../src/utils/Logger';

const sql = (file: string) =>
    readFileSync(join(__dirname, '../../assets/sql/create_hashing_database', file)).toString();

// what information_schema reports for an existing hashing schema
type Existing = { portType?: string, fnAccess?: string | null, spPortType?: string };
const SCHEMA_BUILT_BY_321: Existing = { portType: 'smallint', fnAccess: null, spPortType: 'smallint' };
const SCHEMA_CURRENT: Existing = { portType: 'smallint unsigned', fnAccess: 'READS SQL DATA', spPortType: 'smallint unsigned' };

const makeQuery = (existing: Existing, fail: (q: string) => Error | undefined = () => undefined) =>
    jest.fn(async (q: string) => {
        const err = fail(q);
        if (err) throw err;
        if (q.includes('information_schema.COLUMNS')) return existing.portType ? [{ type: existing.portType }] : [];
        if (q.includes('information_schema.ROUTINES')) return existing.fnAccess ? [{ access: existing.fnAccess }] : [];
        if (q.includes('information_schema.PARAMETERS')) return existing.spPortType ? [{ type: existing.spPortType }] : [];
        if (q.includes('FN_GetServiceNodeMapping() AS Result')) return [{ Result: [{ ServiceID: 5, NodeID: 1 }] }];
        return [];
    });

// hashing built without the config singletons; the schema already exists at the current version.
// execute() answers as query() does, from the same mock unless a test hands in its own. The
// statements of a setup run go to the first valid pool (#179): its query() hands a statement
// with values to execute() and one without to query(), each as the cluster would get it
const makeHashing = (query: jest.Mock, execute: jest.Mock = query): ClusterHashing => {
    const onPool = jest.fn((sql: string, options: object, _outcome: object, call: any) =>
        call?.values ? execute(sql, call.values, options) : query(sql, null, options));
    const hashing = new ClusterHashing({
        pools: [
            { id: 1, name: 'a', host: 'h1', port: 3306, status: { isValid: true }, query: onPool },
            { id: 2, name: 'b', host: 'h2', port: 33061, status: { isValid: true } }
        ],
        query,
        execute
    } as any, 'c', { nextCheckTime: 5000, dbName: 'mdc' } as any);
    (hashing as any)._isDatabaseVersionEquals = jest.fn().mockResolvedValue(true);
    // the asset path is dist-relative (known-issues #7), so hand the routine files in directly
    (hashing as any)._readFilesInDir = jest.fn(() => ({
        fileNames: ['FN_GetServiceNodeMapping', 'SP_NodeInsert', 'SP_RemoveNode'],
        fileContents: ['create function FN_GetServiceNodeMapping() ...', 'create procedure SP_NodeInsert(...) ...', 'create procedure SP_RemoveNode(...) ...']
    }));
    return hashing;
};

const sent = (query: jest.Mock) => query.mock.calls.map(c => c[0] as string);

describe('hashing schema: backward compatible upgrade', () => {
    beforeEach(() => jest.clearAllMocks());

    it('schema version stays 1, so 3.2.1 instances sharing the schema never drop it', () => {
        expect((makeHashing(jest.fn()) as any)._databaseVersion).toBe(1);
    });

    it('new schemas get unsigned port columns and READS SQL DATA', () => {
        expect(sql('tables/node.sql')).toMatch(/port\s+smallint unsigned/i);
        expect(sql('routines/SP_NodeInsert.sql')).toMatch(/_Port\s+smallint unsigned/i);
        expect(sql('routines/FN_GetServiceNodeMapping.sql')).toMatch(/READS SQL DATA/i);
    });

    it('upgrades a schema built by 3.2.1 in place: widens the port, recreates only the outdated routines, drops nothing else', async () => {
        const query = makeQuery(SCHEMA_BUILT_BY_321);
        const hashing = makeHashing(query);
        await hashing.connect();
        const q = sent(query);
        expect(q).toContain('ALTER TABLE node MODIFY port smallint unsigned default 3306 null;');
        expect(q).toContain('DROP FUNCTION IF EXISTS FN_GetServiceNodeMapping;');
        expect(q).toContain('create function FN_GetServiceNodeMapping() ...');
        expect(q).toContain('DROP PROCEDURE IF EXISTS SP_NodeInsert;');
        expect(q).toContain('create procedure SP_NodeInsert(...) ...');
        expect(q.some(s => /DROP (SCHEMA|TABLE)|SP_RemoveNode/i.test(s))).toBe(false);
        // the statements of the steps run in the hashing schema, on the pool of the run (#179)
        const steps = (query.mock.calls as any[][])
            .filter(([s]) => /^(ALTER|DROP|create )/.test(s));
        expect(steps.map(call => call[2])).toEqual(Array(5).fill({ database: 'c_mdc' }));
        hashing.stop();
    });

    it('leaves a current schema alone', async () => {
        const query = makeQuery(SCHEMA_CURRENT);
        const hashing = makeHashing(query);
        await hashing.connect();
        expect(sent(query).some(s => /ALTER|DROP|create /i.test(s))).toBe(false);
        hashing.stop();
    });

    it('a failed upgrade step is logged and does not stop hashing from connecting', async () => {
        const query = makeQuery(SCHEMA_BUILT_BY_321, q => q.startsWith('ALTER') ? new Error('ALTER denied') : undefined);
        const hashing = makeHashing(query);
        await expect(hashing.connect()).resolves.toBeUndefined();
        expect((Logger.error as jest.Mock).mock.calls.map(c => c[0]).join('\n')).toContain('ALTER denied');
        expect(hashing.connected).toBe(true);
        hashing.stop();
    });

    it('node inserts are awaited and a failed insert is logged, not left unhandled', async () => {
        const query = jest.fn().mockRejectedValue(new Error("Out of range value for column '_Port'"));
        await (makeHashing(query) as any)._insertNodes();
        expect(query).toHaveBeenCalledTimes(2);
        expect((Logger.error as jest.Mock).mock.calls.map(c => c[0])).toContain("Out of range value for column '_Port'");
    });

    it('connected is false when the first hashing check fails', async () => {
        const query = makeQuery(SCHEMA_CURRENT, q => q.includes('AS Result') ? new Error('FUNCTION FN_GetServiceNodeMapping does not exist') : undefined);
        const hashing = makeHashing(query);
        await hashing.connect();
        expect(hashing.connected).toBe(false);
        hashing.stop();
    });

    it('sends every statement that has values through execute(), never through query()',
        async () => {
            const query = makeQuery(SCHEMA_BUILT_BY_321);
            const execute = makeQuery(SCHEMA_BUILT_BY_321);
            const hashing = makeHashing(query, execute);
            await hashing.connect();
            await hashing.updateNodeForService(5, 2);
            hashing.stop();

            // the mock takes the sql only; the cluster hands it values and options too
            const [asked, executed] = [query, execute].map(mock => mock.mock.calls as any[][]);
            expect(asked.filter(call => call[1] != null)).toEqual([]);
            const bound = executed.map(([sql, values]) => [sql.split(' ')[0], values]);
            expect(bound).toEqual([
                ['SELECT', ['c_mdc']],
                ['SELECT', ['c_mdc']],
                ['SELECT', ['c_mdc']],
                ['CALL', [1, 'a', 'h1', 3306]],
                ['CALL', [2, 'b', 'h2', 33061]],
                ['CALL', [5, 2]]
            ]);
            expect(executed.map(call => call[0]).slice(3)).toEqual([
                'CALL SP_NodeInsert( ? , ? , ? , ? );',
                'CALL SP_NodeInsert( ? , ? , ? , ? );',
                'CALL SP_NodeServiceUpdate(?, ?);'
            ]);
            // the statements of the setup went to the first pool, the write path to the cluster
            expect(executed.map(call => call[2])).toEqual([
                ...Array(5).fill({ database: 'c_mdc', execute: true }),
                { maxRetry: 1, database: 'c_mdc', redis: false }
            ]);
        });

    it('connected is true after a successful hashing check', async () => {
        const hashing = makeHashing(makeQuery(SCHEMA_CURRENT));
        await hashing.connect();
        expect(hashing.connected).toBe(true);
        expect(hashing.getNodeByService(5)).toBe(1);
        hashing.stop();
    });
});
