/**
 * What a result of query() is cached under in Redis, before Redis hashes it. A cluster with a
 * timezone puts it in front of the text: the rows hold each DATETIME, DATE and TIMESTAMP as the
 * Date that timezone read, so a cluster in another timezone, or an app that set or changed the
 * setting, must not get them (#196). Without one it is the text alone, the key of before. No
 * SQL text starts with a NUL, so the two kinds never meet. The setting goes in as written: two
 * processes with 'local' in different TZ share their entries, as two without the setting do
 * @param text the text of the query, its values written in
 * @param timezone the timezone of the cluster, defaultPoolSettings.timezone
 */
export function cacheKey(text: string, timezone?: string): string {
    return timezone === undefined ? text : `\u0000timezone ${timezone}\u0000${text}`;
}
