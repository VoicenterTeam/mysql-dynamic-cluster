/**
 * What a result of query() is cached under in Redis, before Redis hashes it: the timezone of the
 * cluster and the database the query runs in, each left out when there is none, in front of the
 * text. The rows hold each DATETIME, DATE and TIMESTAMP as the Date that timezone read, so a
 * cluster in another timezone, or an app that set or changed the setting, must not get them
 * (#196). The same text on another database gives other rows (#206). With neither it is the text
 * alone, the key of before. No SQL text starts with a NUL and no name of a database holds one,
 * so the kinds never meet. The timezone goes in as written: two processes with 'local' in
 * different TZ share their entries, as two without the setting do
 * @param text the text of the query, its values written in
 * @param timezone the timezone of the cluster, defaultPoolSettings.timezone
 * @param database the database the query runs in. Left out or empty: none, or not known
 */
export function cacheKey(text: string, timezone?: string, database?: string): string {
    const zone = timezone === undefined ? '' : `\u0000timezone ${timezone}\u0000`;
    return zone + (database ? `\u0000database ${database}\u0000` : '') + text;
}
