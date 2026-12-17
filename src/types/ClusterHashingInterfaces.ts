import { Pool } from "../pool/Pool";

export interface IClusterHashingSettings {
    nextCheckTime?: number,
    dbName?: string
}

export interface IDefaultClusterHashingSettings extends IClusterHashingSettings {
    nextCheckTime: number,
    dbName: string
}

export interface ISQLLocations {
    tables: string,
    routines: string,
    metadata: string
}

/**
 * The state of one setup run. A statement keeps the one of its own run, so an answer that comes
 * late, such as that of the first check of a run stop() ended, changes nothing of the next run
 */
export interface ISetupRun {
    // The pool every statement of the run goes to, chosen when the run first needs one. Galera
    // applies DDL on the node that ran it before the statement returns, and on the other nodes
    // a little later, so a statement right after it on another node could find no schema, table
    // or routine yet (#179). The checks of the timer go through the cluster
    pool?: Pool;
    // the pool whose connect started the run: after a reconnect the others can still look valid
    // from before the disconnect(), with their mysql2 pool ended
    passed?: Pool;
    // the last statement of the run failed
    failed: boolean;
    // Ids of nodes the pool of the run refused a pin for, with a code of a node that is behind.
    // It lacks the node row or the procedure too, until a later run writes it: no second write
    // for them, see updateNodeForService()
    unwritten: Set<number>;
}
