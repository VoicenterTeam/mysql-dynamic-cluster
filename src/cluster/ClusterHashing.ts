/**
 * Created by Bohdan on Sep, 2021
 */

import { GaleraCluster } from "./GaleraCluster";
import { Pool } from "../pool/Pool";
import Logger from "../utils/Logger";
import { ILogger } from "../types/LoggerInterfaces";
import { Timer } from "../utils/Timer";
import { failureText } from "../utils/FailureText";
import { IServiceNodeMap } from "../types/PoolInterfaces";
import { readFileSync, readdirSync }  from 'fs'
import { join, parse } from "path";
import {
    IClusterHashingSettings, ISetupRun, ISQLLocations
} from "../types/ClusterHashingInterfaces";

export class ClusterHashing {
    public connected: boolean = false;

    private _serviceNodeMap: Map<number, number> = new Map<number, number>(); // key: serviceID; value: nodeID
    private _cluster: GaleraCluster;
    private _timer: Timer;
    // goes up at every stop(): a check that started before a stop belongs to a run that is over
    private _checkRun: number = 0;
    // the connect() that runs, which a second call shares until it ends or stop() is called
    private _connecting?: Promise<void>;
    // the schema steps that run, also those of a run that stop() ended: the next run waits for
    // them, so the statements of two runs never interleave
    private _steps?: Promise<void>;
    // the state of the last setup run, a new one for each run
    private _setup: ISetupRun = { failed: false, unwritten: new Set() };

    // Next time for hashing check
    private readonly _nextCheckTime: number;
    private readonly _database: string;
    // Bumping it drops and rebuilds the schema, and older versions sharing it would drop it back.
    // Keep schema changes backward compatible and apply them in _upgradeInPlace instead
    private readonly _databaseVersion: number = 1;
    // the logger of the cluster (#86)
    private readonly _logger: ILogger;

    /**
     * @param cluster cluster for what hashing data
     * @param clusterName cluster name used for prefix
     * @param options cluster settings
     * @param logger the logger of the cluster. Left out: the module logger
     */
    constructor(
        cluster: GaleraCluster, clusterName: string, options: IClusterHashingSettings,
        logger: ILogger = Logger
    ) {
        this._logger = logger;
        this._logger.debug("Configuring hashing in cluster...");
        this._cluster = cluster;
        this._nextCheckTime = options.nextCheckTime;
        this._database = `${clusterName}_${options.dbName}`;

        this._timer = new Timer(this._checkHashing.bind(this));
        this._logger.debug("Cluster hashing configured");
    }

    /**
     * Activate hashing and create helper db if needed. A second call while one runs gets the
     * promise of the first. After a stop() the next call starts a run of its own
     * @param passed the pool whose connect just passed. The run sets up on it while it is valid
     */
    public connect(passed?: Pool): Promise<void> {
        if (!this._connecting) {
            const connecting = this._connect(this._checkRun, passed);
            this._connecting = connecting;
            const ended = () => {
                if (this._connecting === connecting) this._connecting = undefined;
            };
            connecting.then(ended, ended);
        }
        return this._connecting;
    }

    /**
     * The run of connect()
     * @param run the value of _checkRun when connect() was called: a stop() ends the run
     * @param passed the pool whose connect passed, see connect()
     * @private
     */
    private async _connect(run: number, passed?: Pool) {
        const previous = this._steps;
        let stepsEnded: () => void;
        const steps = new Promise<void>(resolve => { stepsEnded = resolve; });
        this._steps = steps;
        try {
            // the steps of a run that stop() ended may still go on
            if (previous) await previous;
            // stopped while it waited: the next run does the steps
            if (run !== this._checkRun) return;
            // a stop() before this turned the check timer off for good otherwise
            this._timer.activate();
            this._setup = { passed, failed: false, unwritten: new Set() };
            if (!await this._isDatabaseVersionEquals()) {
                await this._setupQuery(`DROP SCHEMA IF EXISTS ${this._database};`);
                await this._createDB();
            } else {
                await this._upgradeInPlace();
            }
            this._logger.info(`Database ${this._database} created for hashing`);

            await this._insertNodes();
        } finally {
            stepsEnded();
            if (this._steps === steps) this._steps = undefined;
        }
        // stopped while the steps ran: this run is over, the check belongs to the next one
        if (run !== this._checkRun) return;
        // The first check reads the function the steps made, so it asks the same node. When that
        // node went down after the schema was there, another one can answer
        await this._checkHashing(this._setup.pool && !ClusterHashing._isGone(this._setup));
    }

    /**
     * Whether the node of the run is down: the pool is not valid and its last statement failed.
     * Not valid alone is not enough: one check over a limit of the validator turns a node that
     * answers everything invalid, and the run would end with the schema half built
     * @private
     */
    private static _isGone(setup: ISetupRun): boolean {
        return setup.failed && !setup.pool.status.isValid;
    }

    /**
     * The pool of this setup run, chosen the first time a statement of the run needs one: the
     * pool whose connect started the run, or the first valid pool in the order of the settings
     * when that one is not valid any more. The run never moves to another pool. Once its node is
     * down every statement left fails at once: a node that went silent would hold each of them
     * for the connect timeout
     * @private
     */
    private _onePool(): Pool {
        const setup = this._setup;
        if (setup.pool) {
            if (!ClusterHashing._isGone(setup)) return setup.pool;
            throw new Error(`Pool ${setup.pool.name} went down during the hashing setup`);
        }
        const pool = [setup.passed, ...this._cluster.pools]
            .find(candidate => candidate?.status.isValid);
        if (!pool) throw new Error("No valid node to create the hashing database on");
        setup.pool = pool;
        this._logger.info(`Cluster hashing sets up ${this._database} on pool ${pool.name}`);
        return pool;
    }

    /**
     * One statement of the setup, on the pool of the run (#179), with no other node to try.
     * Values are bound by the server. A failure is logged as cluster.query() logs it, with the
     * name of the pool and the code
     * @param sql the statement
     * @param database the database to run it in, or the one of the pool
     * @param values the values of its placeholders
     * @private
     */
    private async _setupQuery(sql: string, database?: string, values?: unknown[]): Promise<any> {
        const options = { ...(database && { database }), ...(values && { execute: true }) };
        const pool = this._onePool();
        const setup = this._setup;
        try {
            const result = await pool.query(sql, options, {}, values ? { values } : {});
            setup.failed = false;
            return result;
        } catch (e) {
            setup.failed = true;
            this._logger.error(`Query failed in pool ${pool.name}: ${failureText(e)}`);
            throw e;
        }
    }

    /**
     * Stop timer for hashing check
     */
    public stop() {
        this._checkRun++;
        this._connecting = undefined;
        this._timer.dispose();
        this.connected = false;
        this._logger.info("Checking hashing in the cluster stopped");
    }

    /**
     * Update node for service in db
     * @param serviceId service what need to hashing
     * @param nodeId pool where hashing data
     */
    public async updateNodeForService(serviceId: number, nodeId: number) {
        const sql = 'CALL SP_NodeServiceUpdate(?, ?);';
        const values = [serviceId, nodeId];
        try {
            await this._cluster.execute(sql, values, {
                maxRetry: 1,
                database: this._database,
                redis: false
            });

            this._serviceNodeMap.set(serviceId, nodeId);
        } catch (e) {
            // A node that has not yet applied the node rows (1452) or the procedure (1305) the
            // setup wrote: Galera applies them there a little after they returned (#185). Once
            // more on the node of the setup, which has them unless their write failed in the
            // setup. The call is an upsert
            const { pool, unwritten } = this._setup;
            const behind = ClusterHashing._behindCodes.has(e?.errno) && !unwritten.has(nodeId);
            if (!behind || !pool?.status.isValid || e?.nodeId === pool.id) {
                return this._logger.error(e.message);
            }
            try {
                await pool.query(sql, { database: this._database, execute: true }, {}, { values });
                this._serviceNodeMap.set(serviceId, nodeId);
                this._logger.debug(`Node ${e.nodeId} had not yet applied the hashing setup ` +
                    `(${e.code}): service ${serviceId} written on pool ${pool.name}`,
                    { serviceId, behindNodeId: e.nodeId, code: e.code, pool: pool.name });
            } catch (again) {
                // the row or the procedure is missing there too: the setup could not write it
                if (ClusterHashing._behindCodes.has(again?.errno)) unwritten.add(nodeId);
                this._logger.error(`Query failed in pool ${pool.name}: ${failureText(again)}`);
            }
        }
    }

    // the errors of a node that has not yet applied what the setup wrote, see updateNodeForService
    private static readonly _behindCodes = new Set([1452, 1305]);

    /**
     * Get node / pool from hashing by service ID
     * @param serviceId service ID
     */
    public getNodeByService(serviceId: number): number {
        return this._serviceNodeMap.get(serviceId);
    }

    /**
     * Create database for hashing
     * @private
     */
    private async _createDB() {
        try {
            // const extraPath = '';
            const extraPath = '../';
            const sqlLocations: ISQLLocations = {
                tables: extraPath + '../../assets/sql/create_hashing_database/tables/',
                routines: extraPath + '../../assets/sql/create_hashing_database/routines/',
                metadata: extraPath + '../../assets/sql/create_hashing_database/metadata/'
            }

            this._logger.debug(`Creating database ${this._database} and procedures for hashing...`);
            await this._setupQuery(
                `CREATE SCHEMA IF NOT EXISTS \`${this._database}\` COLLATE utf8_general_ci;`);

            const sqls: string[] = [];
            sqls.push( ...this._readFilesInDir(join(__dirname, sqlLocations.tables)).fileContents );

            const routinesSqls = this._readFilesInDir(join(__dirname, sqlLocations.routines));
            sqls.push( ...routinesSqls.fileContents );

            const sqlsMetadata: string[] = this._readFilesInDir(join(__dirname, sqlLocations.metadata)).fileContents;

            const sqlsDrop: string[] = [];
            routinesSqls.fileNames.forEach(name => {
                sqlsDrop.push(`DROP ${name.startsWith('FN_') ? 'FUNCTION' : 'PROCEDURE'} IF EXISTS ${name};`);
            });

            const pool = this._onePool();
            await pool.multiStatementQuery(sqlsDrop, { database: this._database });
            await pool.multiStatementQuery(sqls, { database: this._database });
            await pool.multiStatementQuery(sqlsMetadata, { database: this._database });

            await this._setupQuery(
                `INSERT INTO metadata (version) VALUES (${this._databaseVersion});`, this._database
            );
        } catch (e) {
            throw e;
        }
    }

    /**
     * Bring a schema built by an older version up to date without dropping it or its data.
     * Each step runs only when needed and keeps what older versions use: the port column is
     * only widened, and routines are recreated with the same signatures. A failed step is logged
     * and retried on the next start
     * @private
     */
    private async _upgradeInPlace() {
        const step = async (name: string, needed: () => Promise<boolean>, sqls: () => string[]) => {
            try {
                if (!await needed()) return;
                this._logger.info(`Upgrading hashing schema ${this._database}: ${name}`);
                for (const sql of sqls()) {
                    await this._setupQuery(sql, this._database);
                }
            } catch (e) {
                this._logger.error(`Upgrading hashing schema ${this._database} (${name}) ` +
                    `failed: ${e.message}`);
            }
        };
        const routine = (name: string, kind: 'FUNCTION' | 'PROCEDURE') => {
            // same path as _createDB
            const routines = this._readFilesInDir(join(__dirname, '../' + '../../assets/sql/create_hashing_database/routines/'));
            return [`DROP ${kind} IF EXISTS ${name};`, routines.fileContents[routines.fileNames.indexOf(name)]];
        };

        // ports above 32767 (signed smallint) were rejected
        await step('node.port smallint unsigned', async () => {
            const res: any[] = await this._setupQuery(
                `SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'node' AND COLUMN_NAME = 'port';`,
                this._database, [this._database]);
            return res.length > 0 && !/unsigned/i.test(res[0].type);
        }, () => ['ALTER TABLE node MODIFY port smallint unsigned default 3306 null;']);

        // MySQL 8 with binary logging refuses the function without READS SQL DATA (error 1418)
        await step('FN_GetServiceNodeMapping READS SQL DATA', async () => {
            const res: any[] = await this._setupQuery(
                `SELECT SQL_DATA_ACCESS AS access FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = 'FN_GetServiceNodeMapping';`,
                this._database, [this._database]);
            return res[0]?.access !== 'READS SQL DATA';
        }, () => routine('FN_GetServiceNodeMapping', 'FUNCTION'));

        await step('SP_NodeInsert _Port smallint unsigned', async () => {
            const res: any[] = await this._setupQuery(
                `SELECT DTD_IDENTIFIER AS type FROM information_schema.PARAMETERS WHERE SPECIFIC_SCHEMA = ? AND SPECIFIC_NAME = 'SP_NodeInsert' AND PARAMETER_NAME = '_Port';`,
                this._database, [this._database]);
            return !/unsigned/i.test(res[0]?.type ?? '');
        }, () => routine('SP_NodeInsert', 'PROCEDURE'));
    }

    /**
     * Check if database version is the same in the server
     * @private
     */
    private async _isDatabaseVersionEquals(): Promise<boolean> {
        try {
            const resDb: any[] = await this._setupQuery(
                `show databases where \`Database\` = '${this._database}';`
            );

            if (resDb.length < 1) return false;

            const res = await this._setupQuery(`SELECT version FROM metadata;`, this._database);
            const serverVersion: number = res[0]?.version;
            return serverVersion === this._databaseVersion;
        } catch (e) {
            this._logger.error(e.message);
            return false;
        }
    }

    /**
     * Read content in files which in folder
     * @param dirname path to folder
     * @private
     */
    private _readFilesInDir(dirname: string): { fileNames: string[], fileContents: string[] } {
        const fullFileNames: string[] = readdirSync(dirname);
        const fileNames: string[] = [];
        const fileContents: string[] = [];
        fullFileNames.forEach(filename => {
            fileContents.push(readFileSync(dirname + filename).toString());
            fileNames.push(parse(filename).name);
        })

        return { fileNames, fileContents };
    }

    /**
     * Create helper db
     * @private
     */
    private async _insertNodes() {
        for (const pool of this._cluster.pools) {
            try {
                const values = [pool.id, pool.name, pool.host, pool.port];
                await this._setupQuery(
                    'CALL SP_NodeInsert( ? , ? , ? , ? );', this._database, values);
            } catch (e) {
                this._logger.error(e.message);
            }
        }
    }

    /**
     * Update hashing data from db
     * @param onSetupPool ask the pool of the setup run, for its first check. The checks of the
     * timer go through the cluster
     */
    private async _checkHashing(onSetupPool = false) {
        const run = this._checkRun;
        try {
            if (!this._timer.active) return;

            this._logger.debug("checking async status in cluster");
            const sql = `SELECT FN_GetServiceNodeMapping() AS Result;`;
            const result = onSetupPool
                ? await this._setupQuery(sql, this._database)
                : await this._cluster.query(sql, null, {
                    maxRetry: 1,
                    database: this._database,
                    redis: false
                });
            // stopped while the query ran: the answer must not mark hashing as connected,
            // also when connect() ran again in the meantime
            if (run !== this._checkRun) return;
            const res: IServiceNodeMap[] = result[0].Result as IServiceNodeMap[];
            res?.forEach(obj => {
                this._serviceNodeMap.set(obj.ServiceID, obj.NodeID);
            })

            this.connected = true;
            this._nextCheckHashing()
        } catch (err) {
            if (run !== this._checkRun) return;
            this._logger.error("Something wrong while checking hashing status in cluster.\n" +
                " Message: " + err.message);
            this.connected = false;
            this._nextCheckHashing()
        }
    }

    /**
     * Activate next hashing check
     * @private
     */
    private _nextCheckHashing() {
        this._timer.start(this._nextCheckTime);
    }
}
