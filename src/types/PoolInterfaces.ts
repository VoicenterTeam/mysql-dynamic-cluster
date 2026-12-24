/**
 * Created by Bohdan on Sep, 2021
 */

import { OkPacket, ResultSetHeader, RowDataPacket } from "mysql2";
import { INodeCheckError } from "./NodeInterfaces";

// Validator operator
type Operator = '>' | '<' | '=' | 'Like';
// Cluster events
export type ClusterEvent = 'connected' |
                            'disconnected' |
                            'hashing_created' |
                            'acquire' |
                            'connection' |
                            'release' |
                            'pool_connected' |
                            'pool_disconnected' |
                            'pool_check_failed';

// Database global status result
export type GlobalStatusResult = { Variable_name: string, Value: string }
// Values for mysql query
export type QueryValues = string | any[] | { [param: string]: any }
// Result from mysql query
export type QueryResult = RowDataPacket[][] | RowDataPacket[] | OkPacket | OkPacket[] | ResultSetHeader;

export interface IValidatorParams {
    key: string,
    operator: Operator,
    value: string | number
}

export interface ILoadFactorParams {
    key: string,
    multiplier: number
}

export interface IQueryOptions {
    timeout?: number,
    database?: string,
    serviceName?: string,
    serviceId?: number,
    maxRetry?: number,
    redis?: boolean,
    redisFactor?: number,
    redisExpire?: number,
    redisRefreshCache?: boolean,
    // Send the statement with mysql2's execute(): prepared once per connection, the values
    // bound by the server and never written into the text. Values must be an array. No Redis
    execute?: boolean,
    // Try the next node after a node answered 1047, not ready. Default true. False for a
    // statement that can do part of its work before the 1047, such as a procedure that commits
    // on its way
    retryNotReady?: boolean,
    // Ends the call when it aborts: the call rejects with the reason of the signal as it is,
    // and no other node is tried. A connection the call holds then is destroyed
    signal?: AbortSignal,
    // Called once when a call that asked a node settles, before its promise does: where its
    // last attempt ended and how long it waited for connections. Not called for a Redis hit or
    // a call refused before any node. A throw in it, and the rejection of a promise it returns,
    // is logged and changes nothing
    onTiming?: (timing: IQueryTiming) => void,
    // Called synchronously as an attempt of a call enters a step, with the step and the node of
    // the attempt: 'queue' as it asks its pool for a connection, 'probe', 'prepare', and
    // 'statement' once the statement was handed to the connection, so it counts as sent. Only
    // when the step or the node differs from the last call. Not called for a Redis hit, a call
    // refused before any node, or after the call settled. A throw in it, and the rejection of a
    // promise it returns, is logged once per call and changes nothing
    onStep?: (step: QueryStep, nodeId: number) => void,
    // With a signal only (#219). When it aborts after the statement was sent, the pool sends
    // KILL QUERY for it on a connection of its own to the same node, and the call settles once
    // the kill answered, failed, or ran out of killTimeout, else the timeout of the call, at
    // most 10 s: step 'kill', and `kill` in onTiming. The server answers once it marked the
    // statement to stop. The call still rejects with the reason of the signal as it is. A
    // write may have run before the kill. Without it, as before: the call settles at once,
    // and the server runs the statement on
    killOnAbort?: boolean,
    // The ms the KILL QUERY of killOnAbort may take, its login included, in place of the
    // timeout of the call. An integer from 1 to 10000. Used only when a kill is sent. null
    // counts as left out. A kill that is out keeps no process alive. Or a function, called
    // with no argument once as the kill is about to be sent: what it returns is the bound when
    // it is an integer from 1 to 10000. When it throws or returns anything else, the kill gets
    // the bound of the timeout, and the pool logs one warn line
    killTimeout?: number | (() => number)
}

// Where an attempt of a query ended: waiting for a connection of the pool, in mysql2's queue
// or while a new connection opened (queue), the ping of an idle connection (probe), the reset,
// USE or session probe before the statement (prepare), after the statement was sent
// (statement), or the KILL QUERY of killOnAbort after an abort (kill)
export type QueryStep = 'queue' | 'probe' | 'prepare' | 'statement' | 'kill';

// How the KILL QUERY of killOnAbort ended (#219): killed, the server answered it. gone, the
// server had no such thread any more, so the statement had ended. timed out, no answer within
// the bound. failed, no connection to the node opened, or the KILL failed
export type KillResult = 'killed' | 'gone' | 'timed out' | 'failed';

// What the onTiming option of a query gets
export interface IQueryTiming {
    // the step the last attempt ended in, also 'statement' for a call that resolved
    step: QueryStep,
    // time the call waited for a connection, summed over every node it tried. In milliseconds,
    // with a fraction: it comes from a monotonic clock
    queuedMs: number,
    // the node of the last attempt
    nodeId: number,
    // how the KILL QUERY of killOnAbort ended, when the last attempt sent one
    kill?: KillResult
}

// How far one Pool.query() call got. The caller hands in an empty object and the pool fills
// it, so the caller knows also for an error that cannot take a property: a frozen one, or one
// the app handed failWaiting(), which many queries can share. `aborted` as for getConnection()
export interface IQueryOutcome extends IAbortOutcome {
    // False from the start of the call, true once the statement was handed to the connection:
    // from then on it may run on the server, whatever the call ends with. It stays false when
    // no connection came or the change of database failed. Not set by a pool that tells nothing
    sent?: boolean
}

// Where one Pool.query() call is, for the onTiming and onStep options of the query. The caller
// hands in an empty object, and the borrow and then the pool fill it
export interface IAttemptTiming {
    // the step the call is in, and so the one it ended in once it settled
    step?: QueryStep,
    // time in ms the call waited for mysql2 to hand it a connection, over every request
    queuedMs?: number,
    // set by the cluster for a query with onStep only: the pool and the borrow call it as the
    // call enters a step. It never throws
    enter?: (step: QueryStep) => void,
    // how the KILL QUERY of killOnAbort ended, set by the pool when it sent one
    kill?: KillResult
}

// How the health check of one connect() ended. The caller of Pool.connect() hands in an empty
// object and the pool fills it, so the caller knows about that check and no other
export interface ICheckOutcome {
    // False from the start of connect(), true once its check was recorded: the check ended while
    // the pool was still running, with an answer or with an error. It stays false when the check
    // was dropped because the pool was stopped, and when no check ran. Not set by a pool that
    // tells nothing
    recorded?: boolean,
    // what a recorded check failed with, reduced. Not set when it got its answer
    checkError?: INodeCheckError
}

// How a Pool.getConnection() call with a signal ended. The caller hands in an empty object and
// the pool fills it, so the caller can tell the reason of an abort from an error of the node
export interface IAbortOutcome {
    // true when the call was rejected because its signal aborted. Not set in any other case
    aborted?: boolean
}

export interface IServiceNodeMap {
    ServiceID: number,
    NodeID: number
}

// Options of GaleraCluster.withConnection
export interface IWithConnectionOptions {
    // Ends the call when it aborts: the call rejects with the reason of the signal as it is,
    // and no other node is tried. A connection the call holds then is destroyed
    signal?: AbortSignal,
    // Run fn again on the next node after its first statement got 1047, not ready. Default
    // true. False: the 1047 goes to fn as any other error of a statement
    retryNotReady?: boolean,
    // How many nodes the call may try, as for query(). Default errorRetryCount
    maxRetry?: number,
    // The time limit in ms of each statement of fn, of the session probe before a conn.query()
    // with values in its text, and of a USE before fn. Default queryTimeout. 0 means none
    timeout?: number,
    // With a signal only (#219). When it aborts while a statement of fn or the session probe
    // is out on the connection, the pool sends KILL QUERY for it on a connection of its own to
    // the same node, and the call rejects with the reason of the signal as it is once the kill
    // answered, failed, or ran out of killTimeout, else the timeout, at most 10 s. The
    // statements out reject at once. No kill when nothing is out. Without it the server runs
    // the statement on
    killOnAbort?: boolean,
    // The ms the KILL QUERY of killOnAbort may take, or a function that returns them, as for
    // query()
    killTimeout?: number | (() => number),
    // Called once when a KILL QUERY of killOnAbort sent for the call ended, with how it ended
    // and the node, before the call rejects with the reason of the signal. Not called when no
    // kill was sent. A throw in it, and the rejection of a promise it returns, is logged and
    // changes nothing
    onKill?: (result: KillResult, nodeId: number) => void,
    // Called once per move to another node, synchronously, right before that node is asked:
    // the node the attempt failed on, what it failed with, the node the call moves to, and
    // IMoveInfo. Not for the first attempt, nor when no other node will be asked. A throw in
    // it, and the rejection of a promise it returns, is logged and the move goes on. When it
    // aborts the signal, the next node is not asked
    onMove?: (from: number, error: unknown, to: number, info: IMoveInfo) => void,
    // the database the connection is on when fn gets it. Default the one of the pool
    database?: string,
    // pin the call to a node through cluster hashing, as for query()
    serviceId?: number,
    serviceName?: string
}

// What the onMove option of withConnection gets with each move, after the node ids and the error
export interface IMoveInfo {
    // the number of the attempt about to start on the next node, counting the attempts that
    // asked a node: 2 for the first move
    attempt: number,
    // fn ran on the node the call leaves. False when the borrow failed before fn
    fnRan: boolean
}

// The connection GaleraCluster.withConnection lends to its fn, for the time fn runs. Each
// statement resolves with the result alone, as query() and execute() of the cluster do
export interface ILentConnection {
    // the node the connection belongs to
    readonly nodeId: number,
    // A statement with its values written into the text, as query() of the cluster writes them
    query<T extends QueryResult>(sql: string, values?: QueryValues): Promise<T>,
    // A statement with its values bound by the server, as execute() of the cluster binds them,
    // with the same check of the values
    execute<T extends QueryResult>(sql: string, values?: unknown[]): Promise<T>
}

// How one Pool.withConnection() call went, for the node loop of the cluster. The caller hands
// in an empty object and the pool fills it. `sent` is true once a statement of fn was handed to
// the connection. `aborted` as for query()
export interface ILentOutcome extends IQueryOutcome {
    // fn was called: the borrow passed
    ran?: boolean,
    // The 1047 the first statement of fn got while nothing else was sent, under retryNotReady.
    // Or the CLIENT_CHARSET_UNKNOWN of such a statement that waited behind a read-back of the
    // charset that failed: `sent` is then false. The call rejects with it, and fn may run
    // again on the next node
    notReady?: unknown,
    // the call rejects with what fn threw or rejected with itself, not with an error of a
    // statement: nothing is written on it
    own?: boolean,
    // how the KILL QUERY of killOnAbort ended, when the abort sent one
    kill?: KillResult
}
