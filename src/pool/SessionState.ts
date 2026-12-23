import mysql from "mysql2";
import Logger from "../utils/Logger";
import { ILogger } from "../types/LoggerInterfaces";
import { PoolStatus } from "./PoolStatus";
import { drop } from "./ServerFlags";
import { NOT_READY, timeoutError } from "../utils/Abort";

// What the pool knows of the session of one of its connections
interface ISession {
    // the default database of the session. Undefined when the pool cannot know it: the app
    // had the connection
    database?: string,
    // the session may hold what the next user must not get, such as an open transaction.
    // It stays dirty until a reset
    dirty: boolean,
    // the node answered 1047, not ready: it answers no reset either, so the connection is
    // dropped instead
    notReady?: boolean,
    // a reset failed and destroyed the connection: nothing is done with it any more
    dropped?: boolean,
    // the last header on the connection had NO_BACKSLASH_ESCAPES: the server reads a
    // backslash in a string as a character, so a value escaped into the text is not safe.
    // Undefined while unknown: on a new connection and after every reset, until a header or
    // the probe. prepare() sends the probe before a statement with values in its text
    noBackslashEscapes?: boolean,
    // the character_set_client of the session, as the probe read it: the charset the server
    // reads the text in (#48). Undefined while unknown: on a new connection, after every reset
    // and after an error reply. No header tells it
    charset?: string,
    // whether session tracking reports a change of character_set_client, as the probe read
    // it. False: a SET NAMES of the app goes unseen, so every reply makes the charset unknown
    charsetTracked?: boolean,
    // the charset number mysql2 sent in when the pool first saw the connection: the one of
    // its login, which a reset brings the session back to
    loginCharset?: number,
    // The texts execute() sent on the connection since its last reset or USE, the one used
    // last at the end. mysql2 keeps a prepared statement per text, whatever the database,
    // and the server runs it in the database it was prepared in
    statements?: Set<string>,
    // the database those statements were prepared in
    statementsIn?: string,
    // the replies the connection got since its last reset, see resetAfterStatements
    sinceReset: number,
    // the timer of the command of the pool that is out on the connection, see send()
    command?: NodeJS.Timeout
}

// The callback of a command of the pool, see send()
export type Reply = (error: any, result?: any) => void;

// status flags of the header of an OK reply
const IN_TRANSACTION = 1;
const AUTOCOMMIT = 2;
const SESSION_STATE_CHANGED = 0x4000;
const NO_BACKSLASH_ESCAPES = 512;
// the capability flag of session tracking, CLIENT_SESSION_TRACK: without it on both sides no
// header carries the state of the session
const SESSION_TRACK = 0x800000;

// What the pool sends to read the session of a connection before a statement with values in
// its text (#48). A reply of rows has no header, so autocommit is read too: the dirty rule
// read it in the header of the DO 0 this replaced
export const SESSION_PROBE = 'SELECT @@SESSION.sql_mode AS sql_mode, ' +
    '@@SESSION.character_set_client AS charset, @@SESSION.autocommit AS autocommit, ' +
    '@@SESSION.session_track_system_variables AS tracked';
// The multi-byte charsets in which the escaping of mysql2 holds only when mysql2 and the
// session use the same charset (#48)
const ESCAPE_NEEDS_SAME_CHARSET: ReadonlySet<string> =
    new Set(['big5', 'cp932', 'gbk', 'sjis', 'gb18030']);

/**
 * The session of the connections of one pool: which database each is on, and whether it is
 * dirty. The pool sends no change of user. A query for another database sends USE first, and
 * a dirty connection is reset before anyone uses it again. The rule for dirty, the cap on
 * statements between two resets and the reset with its time limit live here and nowhere
 * else, and so do the sql_mode bit and the charset a query() with values reads, see
 * noBackslashEscapes() and unsafeCharset(), and the time limit of every other command the pool
 * sends, see send()
 */
export class SessionState {
    private readonly _sessions = new WeakMap<object, ISession>();
    // the resets out on connections of the pool, and the calls of resetsDone() that wait for
    // the last of them to end, see _reset()
    private _resetsOut = 0;
    private readonly _resetsWaiting: (() => void)[] = [];

    /**
     * @param poolName name of the pool, for the log
     * @param database the database mysql2 logs every connection of the pool in with
     * @param resetTimeout time in ms a reset may take before the connection is destroyed
     * @param maxStatements the maxPreparedStatements of the pool: how many texts are kept
     * @param _resetAfterStatements the replies after which a connection counts as dirty, so
     * its release resets it: prepared statements a procedure left on it cannot pile up
     * @param _logger the logger of the cluster of the pool (#86). Left out: the module logger
     */
    constructor(
        private readonly _poolName: string,
        private readonly _database: string,
        private readonly _resetTimeout: number,
        private readonly _maxStatements: number,
        private readonly _resetAfterStatements: number,
        private readonly _logger: ILogger = Logger
    ) {}

    // a reset is out on a connection of the pool, see resetsDone()
    public get resetting(): boolean {
        return this._resetsOut > 0;
    }

    /**
     * Resolves once no reset is out on a connection of the pool, at once when none is, and
     * after resetTimeout at the latest: each reset ends within resetTimeout, and a reset that
     * starts meanwhile does not hold this longer. disconnect() waits for it before it ends the
     * pool of mysql2 (#193). When a reset is answered, mysql2 forgets the prepared statements
     * of the connection and closes each one. A close has no callback, so on a connection that
     * end() closed already each one is an 'error' event
     */
    public resetsDone(): Promise<void> {
        if (!this._resetsOut) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(done, this._resetTimeout);
            // the sockets of the resets keep the process alive while they run. This timer
            // alone does not
            timer.unref();
            this._resetsWaiting.push(done);
        });
    }

    /**
     * The app takes the connection. The pool sees neither the USE nor the transaction it may
     * send, so the next statement of the pool on it gets a reset and a USE first. With no
     * database for it and none for the pool it gets no USE, see prepare(). The statements
     * execute() prepared are closed first: an execute() of the app with the same text would
     * run in the database they were prepared in
     */
    public lend(connection: mysql.PoolConnection): void {
        const session = this._sessions.get(connection);
        if (session) SessionState._closeStatements(connection, session);
        this._sessions.set(connection, {
            database: undefined, dirty: true, sinceReset: 0,
            loginCharset: session?.loginCharset ?? SessionState._charsetNumber(connection)
        });
    }

    /**
     * Get a connection ready for a statement on `database`: a reset when it is dirty, then
     * USE when it is on another database, then the probe when the statement has values in its
     * text and the session has to be read, see mustAsk(). Calls back with nothing when the
     * statement can go, at once when nothing has to be sent. An error means the statement
     * was not sent: a reset that failed or ran out of time has destroyed the connection by
     * then, and a USE or a probe that failed left it dirty
     * @param database left out or empty: the one of the pool, as the change of user of earlier releases
     * took it. When the pool has none either, no USE: the statement runs on the database the
     * connection is on, which may be none (#186)
     * @param timeout timeout of the USE and the probe, the one of the query. 0 means none
     * @param valuesInText the statement has values written into its text: see
     * noBackslashEscapes() and unsafeCharset()
     */
    public prepare(
        connection: mysql.PoolConnection, database: string | undefined, timeout: number,
        valuesInText: boolean, done: (error?: any) => void
    ): void {
        const session = this._session(connection);
        database = database || this._database;
        // No header tells the charset, and rows have no header, so a connection that only
        // returned rows would never learn the sql_mode either
        const learnMode = () => {
            if (!valuesInText || !this.mustAsk(connection)) return done();
            const ask = (sent: Reply) => connection.query({ sql: SESSION_PROBE }, sent);
            this.send(connection, timeout, ask, (error, result) => {
                this.learn(connection, error, result);
                done(error);
            });
        };
        const use = () => {
            // MySQL has no USE back to no database, and answers one with an empty name with
            // 1046, no database selected (#186). The statement runs on the database the
            // connection is on. While that one is not known, a text execute() prepared may
            // belong to another: closed, so it is prepared again. Once it is known, the USE
            // below that made it known closed the texts of any other
            if (!database) {
                if (session.database === undefined) {
                    SessionState._closeStatements(connection, session);
                }
                return learnMode();
            }
            if (session.database === database) return learnMode();
            // A statement prepared in another database must not run in this one. Back in the
            // one they were prepared in, such as after a header with 0x4000, they stay
            if (session.statementsIn !== database) {
                SessionState._closeStatements(connection, session);
            }
            const sql = 'USE ' + mysql.escapeId(database);
            const ask = (sent: Reply) => connection.query({ sql }, sent);
            this.send(connection, timeout, ask, (error, result) => {
                this.observe(connection, error, result);
                if (error) return done(error);
                session.database = database;
                learnMode();
            });
        };
        if (!session.dirty) return use();
        this._reset(connection, session, error => error ? done(error) : use());
    }

    /**
     * Send one command of the pool on the connection within `timeout` ms: the statement of
     * query() and execute(), the commands of multiStatementQuery(), and the USE and the probe
     * of prepare(). mysql2 gets no timeout: it clears its timer when the command ends, not when
     * the connection is destroyed, so a command still out on a dropped connection kept the
     * process alive until that timer fired, and then called back a second time (#120). This
     * timer is unref'd, and cleared at the reply, at a throw of mysql2 and at drop(). On expiry
     * `reply` gets the error of `timedOut`, whose code isBroken() reads: the caller destroys the
     * connection. A reply of mysql2 after that is not passed on
     * @param timeout 0 or undefined: no limit
     * @param ask hands the callback to mysql2, through query() or execute()
     * @param reply gets the reply of mysql2 or the timeout, once at most
     * @param timedOut the error of the timeout. Left out, the one of mysql2's own timeout
     */
    public send(
        connection: mysql.PoolConnection, timeout: number | undefined, ask: (sent: Reply) => void,
        reply: Reply, timedOut: () => Error = SessionState._inactivity
    ): void {
        const session = this._session(connection);
        let replied = false;
        let timer: NodeJS.Timeout | undefined;
        const stop = () => {
            replied = true;
            clearTimeout(timer);
            if (session.command === timer) session.command = undefined;
        };
        const answer: Reply = (error, result) => {
            if (replied) return;
            stop();
            reply(error, result);
        };
        if (timeout) {
            timer = setTimeout(() => answer(timedOut()), timeout);
            // the socket keeps the process alive while the command runs. This timer alone does not
            timer.unref();
            session.command = timer;
        }
        try {
            ask(answer);
        } catch (thrown) {
            // nothing was sent, and no reply comes: the caller has the throw
            stop();
            throw thrown;
        }
    }

    /**
     * execute() is about to send this text on the connection. The texts are closed before the
     * next USE, see prepare(). Past maxPreparedStatements the one used longest ago is closed
     * at once, so mysql2 never keeps a statement this list lost
     * @param sql the text of the statement
     */
    public executed(connection: mysql.PoolConnection, sql: string): void {
        const session = this._session(connection);
        const texts = session.statements ??= new Set<string>();
        // prepare() just made it the database of the session, or, for a statement with no
        // database on a pool with none, left the one the connection is on, maybe not known
        session.statementsIn = session.database;
        // to the end: the order is the one of the last use, as in the cache of mysql2
        texts.delete(sql);
        texts.add(sql);
        if (texts.size <= this._maxStatements) return;
        const oldest = texts.values().next().value as string;
        texts.delete(oldest);
        SessionState._unprepare(connection, oldest);
    }

    /**
     * Apply the rules to the reply of a statement. The connection is dirty after an error
     * reply, since an error reply carries no status flags, or after a header with a
     * transaction open or autocommit off. Every header of a reply of many results counts. A
     * reply of rows only has no header, and cannot open a transaction while autocommit is on.
     * The rule for the database applies too, see observeDatabase(). The last header of the
     * reply sets noBackslashEscapes, or clears it. A reply of rows alone leaves it. An error
     * reply makes it unknown, and the charset too: mysql2 passes on only the error of a reply
     * of many results, so a SET of either before the error goes unseen. A withConnection() fn
     * goes on on the connection with no reset, and reads the session again before values in
     * the text
     * @param error the error the statement failed with
     * @param result the reply of mysql2
     */
    public observe(connection: object, error?: unknown, result?: unknown): void {
        this.observeDatabase(connection, result);
        const session = this._session(connection);
        const flags = SessionState._flags(result);
        if (flags.length > 0) {
            const last = flags[flags.length - 1];
            session.noBackslashEscapes = (last & NO_BACKSLASH_ESCAPES) !== 0;
        }
        // Session tracking tells a SET NAMES, as mysql2 reads it from the same header. A
        // session that does not track it can have changed with any statement (#48)
        const tracked = SessionState._trackedCharset(result);
        if (tracked !== undefined) session.charset = tracked.toLowerCase();
        else if (session.charsetTracked === false) session.charset = undefined;
        if (error) {
            session.noBackslashEscapes = undefined;
            session.charset = undefined;
        }
        const dirty = !!error || flags.some(status => {
            return (status & IN_TRANSACTION) !== 0 || (status & AUTOCOMMIT) === 0;
        });
        if (!dirty) return;
        session.dirty = true;
        if ((error as { errno?: unknown })?.errno === NOT_READY) session.notReady = true;
    }

    /**
     * The rule for the database alone: a header that says the session state changed makes
     * the database of the connection unknown, so the next statement sends USE first, unless
     * it has no database and the pool has none, see prepare(). Inside a transaction of
     * multiStatementQuery() only this rule applies, since every header there says a
     * transaction is open. Every reply counts toward resetAfterStatements: the reply that
     * reaches it makes the connection dirty
     * @param result the reply of mysql2
     */
    public observeDatabase(connection: object, result?: unknown): void {
        const session = this._session(connection);
        if (++session.sinceReset >= this._resetAfterStatements) session.dirty = true;
        // A statement of the app can change the database itself: a USE it sends through
        // query(), or one in a multi-statement. The header tells only through session
        // tracking, which mysql2 asks for and MySQL 8 has on by default. Without it such a
        // USE goes unseen
        const flags = SessionState._flags(result);
        if (!flags.some(status => (status & SESSION_STATE_CHANGED) !== 0)) return;
        session.database = undefined;
    }

    /**
     * Apply the reply of SESSION_PROBE: observe() as for any reply, then the row. The sql_mode
     * sets noBackslashEscapes, the charset is kept for unsafeCharset(), and autocommit off
     * makes the connection dirty, as the header of a reply with autocommit off does. A reply
     * with no such row leaves what it does not tell unknown
     * @param error the error the probe failed with
     * @param result the reply of mysql2
     */
    public learn(connection: object, error?: unknown, result?: unknown): void {
        this.observe(connection, error, result);
        const row = !error && Array.isArray(result) ? result[0] : undefined;
        if (!row) return;
        const session = this._session(connection);
        // a column of a binary collation comes as a Buffer
        const text = (value: unknown): string | undefined => typeof value === 'string' ? value
            : Buffer.isBuffer(value) ? value.toString() : undefined;
        const sqlMode = text(row.sql_mode);
        if (sqlMode !== undefined) {
            session.noBackslashEscapes = sqlMode.split(',').includes('NO_BACKSLASH_ESCAPES');
        }
        const charset = text(row.charset);
        if (charset !== undefined) session.charset = charset.toLowerCase();
        const tracked = text(row.tracked);
        if (tracked !== undefined) {
            session.charsetTracked = SessionState._tracksSession(connection) && tracked.split(',')
                .some(name => ['*', 'character_set_client'].includes(name.trim()));
        }
        if (row.autocommit !== undefined && Number(row.autocommit) === 0) session.dirty = true;
    }

    /**
     * Whether a statement with values in its text has to read the session with SESSION_PROBE
     * first: the sql_mode or the charset is unknown. Not when the sql_mode is known to refuse
     * the values anyway. prepare() sends the probe then, and so does a connection of
     * withConnection() (#202)
     */
    public mustAsk(connection: object): boolean {
        const session = this._sessions.get(connection);
        if (session?.noBackslashEscapes === true) return false;
        return session?.noBackslashEscapes === undefined || session.charset === undefined;
    }

    /**
     * Whether the last header on the connection had bit 512, NO_BACKSLASH_ESCAPES: the server
     * then reads a backslash in a string as a character, and the escaping of mysql2 does not
     * protect a value written into the text. Unknown before the first header, and after a
     * reset until the next one: mysql2 does not show the header of the reply to a reset.
     * The probe tells it too, see mustAsk(), so the answer is known by the time it is read.
     * False while unknown, see sqlModeKnown()
     */
    public noBackslashEscapes(connection: object): boolean {
        return this._sessions.get(connection)?.noBackslashEscapes === true;
    }

    /**
     * Whether a header told the sql_mode bit since the connection was opened or last reset,
     * see noBackslashEscapes()
     */
    public sqlModeKnown(connection: object): boolean {
        return this._sessions.get(connection)?.noBackslashEscapes !== undefined;
    }

    /**
     * The charset the session reads its text in, as the probe read it since the connection
     * was opened or last reset, and since its last error reply. Undefined while unknown
     */
    public charset(connection: object): string | undefined {
        return this._sessions.get(connection)?.charset;
    }

    /**
     * The charset mysql2 sends the text of the connection in, by the name of mysql2's table,
     * or undefined
     */
    public sentCharset(connection: object): string | undefined {
        const encodings: string[] = (mysql as any).CharsetToEncoding;
        const number = SessionState._charsetNumber(connection);
        return number === undefined ? undefined : encodings[number];
    }

    /**
     * Whether the session reads its text in another charset than the one mysql2 sends it in,
     * and either of the two is one of the multi-byte charsets where the escaping of mysql2
     * then does not protect a value written into the text (#48). mysql2 sends in the charset
     * of its login, or in the one session tracking last reported, and keeps that one after a
     * reset, while the session takes the defaults of the server. Both go through the
     * tables of mysql2, so a name and a collation of one charset compare equal. False while
     * unknown, see charset()
     */
    public unsafeCharset(connection: mysql.PoolConnection): boolean {
        const charset = this._sessions.get(connection)?.charset;
        if (charset === undefined) return false;
        const encodings: string[] = (mysql as any).CharsetToEncoding;
        const numbers: Record<string, number> = (mysql as any).Charsets;
        const server = encodings[numbers[charset.toUpperCase()]];
        const sent = encodings[(connection as any).config?.charsetNumber];
        if (server === sent) return false;
        return ESCAPE_NEEDS_SAME_CHARSET.has(server) || ESCAPE_NEEDS_SAME_CHARSET.has(sent);
    }

    /**
     * Give a connection back to the pool. A clean one goes back at once. A dirty one is reset
     * first and goes back clean, and one whose reset fails or runs out of time is destroyed.
     * One the node answered 1047 on is destroyed with no reset. A connection that was dropped
     * already is left alone. Exactly one of the two callbacks runs, once the release is over
     * @param broken the socket is dead or still runs a statement: destroyed with its socket,
     * never reset
     * @param putBack puts the connection into the pool of mysql2. Not connection.release():
     * the one of a lent connection is the app's, see Borrow
     * @param gone the connection was destroyed, or was already
     */
    public release(
        connection: mysql.PoolConnection, broken: boolean, putBack: () => void, gone: () => void
    ): void {
        const session = this._sessions.get(connection);
        if (session?.dropped) return gone();
        if (broken) {
            // with its socket: on a cut path an ended one stays open until TCP gives up
            this.drop(connection);
            return gone();
        }
        if (session?.notReady) {
            // the reset would get no answer and hold the slot for resetTimeout, see _reset()
            this.drop(connection);
            return gone();
        }
        if (!session?.dirty) return putBack();
        this._reset(connection, session, error => {
            if (!error) return putBack();
            const pool = this._poolName;
            this._logger.warn("Pool " + pool + ": the reset of a connection before its release " +
                "failed, the connection was closed", { pool, code: error?.code });
            gone();
        });
    }

    /**
     * Destroy a connection with its socket. Nothing is done with it any more: a release of it
     * after this does nothing
     * @param error what a command still out on it fails with, see drop() of ServerFlags
     */
    public drop(connection: mysql.PoolConnection, error?: Error): void {
        const session = this._session(connection);
        session.dropped = true;
        // The time limit of a command still out ends with the connection. First, so a throw
        // of the destroy cannot leave the timer
        clearTimeout(session.command);
        session.command = undefined;
        drop(connection, error);
    }

    /**
     * What the pool knows of the session of a connection. A connection it sees for the first
     * time is on the database it logged in with, and clean
     * @private
     */
    private _session(connection: object): ISession {
        let session = this._sessions.get(connection);
        if (!session) {
            session = {
                database: this._database, dirty: false, sinceReset: 0,
                loginCharset: SessionState._charsetNumber(connection)
            };
            this._sessions.set(connection, session);
        }
        return session;
    }

    /**
     * Reset a connection, within resetTimeout: mysql2 has no time limit for a reset, and a
     * Galera node outside the primary component never answers one, also 8 s after it is
     * Primary again (measured in #93). After a reset the session is clean and on the same
     * database, and its sql_mode and charset are the ones of the server: the sql_mode unknown
     * until the next header or probe, the charset until the next probe.
     * One that fails or runs out of time destroys the connection with its socket
     * @private
     */
    private _reset(
        connection: mysql.PoolConnection, session: ISession, done: (error?: any) => void
    ): void {
        let finished = false;
        this._resetsOut++;
        const finish = (error?: any) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            // dropped while the reset ran, by packets out of order: mysql2 warns, then still
            // runs the reset on that packet and reports it answered. It failed all the same
            if (!error && session.dropped) error = new Error("Dropped during the reset");
            if (error) {
                this.drop(connection);
            } else {
                session.dirty = false;
                session.sinceReset = 0;
                session.noBackslashEscapes = undefined;
                session.charset = undefined;
                // The session takes the defaults of the server, which on a default MySQL 8 are
                // the utf8mb4 of the login. mysql2 keeps sending in the one session tracking
                // last reported (its reset_connection.js), so the pool puts the number of the
                // login back. The probe reads what the session has (#48). Since 3.26.2 mysql2
                // reads the charset back after the reset too, and sets the number it read
                const config = (connection as { config?: { charsetNumber?: number } }).config;
                if (config && session.loginCharset !== undefined) {
                    config.charsetNumber = session.loginCharset;
                }
                // mysql2 forgot its statements when the reset was answered, the server too
                session.statements?.clear();
            }
            try {
                done(error);
            } finally {
                // after done(): a connection the reset left clean is back in the pool, or
                // still held, before a disconnect() that waits for this ends the pool
                if (--this._resetsOut === 0) this._resetsWaiting.splice(0).forEach(go => go());
            }
        };
        const timer = setTimeout(() => {
            // the connection counts as broken
            finish(PoolStatus.ownError(timeoutError("Reset timeout")));
        }, this._resetTimeout);
        // the socket keeps the process alive while the reset runs. This timer alone does not
        timer.unref();
        try {
            connection.reset(error => finish(error ?? undefined));
        } catch (thrown) {
            // a reset that could not be sent fails here, so no call waits for it
            finish(thrown || new Error("Reset failed"));
        }
    }

    /**
     * The error mysql2 gives a command that ran out of its `timeout`, field for field
     * (lib/commands/query.js of mysql2 3): what a caller got before send() timed the commands
     * of the pool. Not marked with ownError(), as it was not
     * @private
     */
    private static _inactivity(): Error {
        return Object.assign(new Error('Query inactivity timeout'), {
            errorno: 'PROTOCOL_SEQUENCE_TIMEOUT',
            code: 'PROTOCOL_SEQUENCE_TIMEOUT',
            syscall: 'query'
        });
    }

    /**
     * Close every statement execute() prepared on the connection, and forget the texts
     * @private
     */
    private static _closeStatements(connection: mysql.PoolConnection, session: ISession): void {
        session.statements?.forEach(text => SessionState._unprepare(connection, text));
        session.statements?.clear();
    }

    /**
     * Close the statement mysql2 keeps for a text: COM_STMT_CLOSE, which gets no reply. It
     * does nothing when mysql2 keeps none. On a connection that takes no command any more
     * mysql2 emits an error, which the lasting listener of the pool takes (#193); a mysql2
     * that throws it is caught here. The USE or the statement that follows fails the same way,
     * and fails the call
     * @private
     */
    private static _unprepare(connection: mysql.PoolConnection, sql: string): void {
        try {
            connection.unprepare(sql);
        } catch {
            // see above
        }
    }

    /**
     * Whether mysql2 asked for session tracking at the login of the connection and the server
     * offers it. Not when either of the flags says no: a SET NAMES is then never reported,
     * whatever session_track_system_variables says. A connection that shows neither flag is
     * taken by that variable alone
     * @private
     */
    private static _tracksSession(connection: object): boolean {
        const { config, serverCapabilityFlags } = connection as {
            config?: { clientFlags?: unknown }, serverCapabilityFlags?: unknown
        };
        const asks = config?.clientFlags;
        if (typeof asks === 'number' && (asks & SESSION_TRACK) === 0) return false;
        return !(typeof serverCapabilityFlags === 'number' &&
            (serverCapabilityFlags & SESSION_TRACK) === 0);
    }

    /**
     * The number of the charset mysql2 sends the text of a connection in, or undefined
     * @private
     */
    private static _charsetNumber(connection: object): number | undefined {
        const number = (connection as { config?: { charsetNumber?: unknown } }).config
            ?.charsetNumber;
        return typeof number === 'number' ? number : undefined;
    }

    /**
     * The character_set_client that session tracking reported in the headers of a reply, the
     * last one when several did, or undefined
     * @private
     */
    private static _trackedCharset(result: unknown): string | undefined {
        const parts = Array.isArray(result) ? result : [result];
        let charset: string | undefined;
        for (const part of parts) {
            if (part?.constructor?.name !== 'ResultSetHeader') continue;
            const value = part.stateChanges?.systemVariables?.character_set_client;
            if (typeof value === 'string') charset = value;
        }
        return charset;
    }

    /**
     * The status flags of every header of a reply. Rows have none, and neither has the header
     * of a server that sends no flags
     * @private
     */
    private static _flags(result: unknown): number[] {
        const parts = Array.isArray(result) ? result : [result];
        return parts
            // a header is an object of mysql2's class, as its typings say. A row is not, also
            // when it has a column named serverStatus
            .filter(part => part?.constructor?.name === 'ResultSetHeader')
            .map(part => part.serverStatus)
            .filter((status): status is number => typeof status === 'number');
    }

    /**
     * A statement of the fn of withConnection() went out on the connection. The pool sees
     * neither the user variables, temporary tables and transaction it can leave, so the
     * connection is dirty: its release resets it. The database stays, as the reset keeps it:
     * the replies of fn go through observe(), whose rule for the database sees a USE of fn as
     * it sees one of query(), through session tracking (#202). Unlike lend(), the sql_mode bit,
     * the charset and the texts of execute stay too: the replies of fn go on setting the bit,
     * an error reply makes both unknown, and fn may run execute again
     */
    public used(connection: mysql.PoolConnection): void {
        this._session(connection).dirty = true;
    }
}
