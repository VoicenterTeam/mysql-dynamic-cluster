/**
 * The text of a failed attempt for its log line: the message, then the code and the errno
 * when the error has them. An error without a message, such as the AggregateError of a
 * host name whose every address refused, is named by its text. Nothing here may throw: a
 * getter that throws, or a value that cannot be made text, is left out
 * @param error what the node's call was rejected with
 */
export function failureText(error: any): string {
    const text = (read: () => unknown): string => {
        try {
            return String(read() ?? '');
        } catch {
            return '';
        }
    };
    // undefined and null are named too, so the line does not end at the colon
    const message = text(() => error?.message)
        || (error === undefined || error === null ? String(error) : text(() => error));
    const details = [['code', text(() => error?.code)], ['errno', text(() => error?.errno)]]
        .filter(([, value]) => value !== '')
        .map(([name, value]) => `${name} ${value}`)
        .join(', ');
    return [message, details && `(${details})`].filter(part => part).join(' ');
}
