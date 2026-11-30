/**
 * Created by Bohdan on Sep, 2021
 */

import { GaleraCluster } from "./GaleraCluster";
import { Pool } from "../pool/Pool";
import Logger from "../utils/Logger";
import { ILogger } from "../types/LoggerInterfaces";
import { Timer } from "../utils/Timer";
import { IServiceNodeMap } from "../types/PoolInterfaces";
import { readFileSync, readdirSync }  from 'fs'
import { join, parse } from "path";
import { IClusterHashingSettings, ISQLLocations } from "../types/ClusterHashingInterfaces";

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
    // The pool every statement of a setup run goes to, chosen when the run first needs one.
    // Galera applies DDL on the node that ran it before the statement returns, and on the other
    // nodes a little later, so a statement right after it on another node could find no schema,
    // table or routine yet (#179). The checks of the timer go through the cluster
    private _setupPool?: Pool;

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
     */
    public connect(): Promise<void> {
        if (!this._connecting) {
            const connecting = this._connect(this._checkRun);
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
     * @private
     */
    private async _connect(run: number) {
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
            this._setupPool = undefined;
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
        // the first check reads the function the steps made, so it asks the same node
        await this._checkHashing(this._setupPool);
    }

    /**
     * The pool of this setup run: the first valid pool, in the order of the settings, chosen
     * the first time a statement of the run needs one. Hashing starts after the first pool that
     * connected, which need not be pools[0]
     * @private
     */
    private _onePool(): Pool {
        if (this._setupPool) return this._setupPool;
        const pool = this._cluster.pools.find(candidate => candidate.status.isValid);
        if (!pool) throw new Error("No valid node to create the hashing database on");
        this._setupPool = pool;
        // the lines of a failed statement of the run do not name the node: this one does
        this._logger.info(`Cluster hashing sets up ${this._database} on pool ${pool.name}`);
        return pool;
    }

    /**
     * One statement of the setup, on the pool of the run (#179), with no other node to try.
     * Values are bound by the server
     * @param sql the statement
     * @param database the database to run it in, or the one of the pool
     * @param values the values of its placeholders
     * @private
     */
    private _setupQuery(sql: string, database?: string, values?: unknown[]): Promise<any> {
        const options = { ...(database && { database }), ...(values && { execute: true }) };
        return this._onePool().query(sql, options, {}, values ? { values } : {});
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
            // more on the node of the setup, which has them. The call is an upsert
            const pool = this._setupPool;
            const behind = ClusterHashing._behindCodes.has(e?.errno);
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
                this._logger.error(again.message);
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
     * @param pool the pool of a setup run, for its first check. The checks of the timer go
     * through the cluster
     */
    private async _checkHashing(pool?: Pool) {
        const run = this._checkRun;
        try {
            if (!this._timer.active) return;

            this._logger.debug("checking async status in cluster");
            const sql = `SELECT FN_GetServiceNodeMapping() AS Result;`;
            const result = pool
                ? await pool.query(sql, { database: this._database })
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
