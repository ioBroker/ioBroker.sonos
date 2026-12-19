/**
 * Errors that nobody caught and that would stop the adapter (#432).
 *
 * `sonos-discovery` calls the speakers in some of its event handlers without a `.catch()`, e.g. for the
 * music services after every topology change. When the speaker does not answer in time, the rejection
 * reaches the js-controller, which stops the instance ("Terminated (UNCAUGHT_EXCEPTION)"). Such an error
 * only means that one speaker did not answer once, so the adapter goes on and logs it.
 */

/** Codes of a speaker that cannot be reached */
const NETWORK_CODES = [
    'EHOSTUNREACH',
    'EHOSTDOWN',
    'ENETUNREACH',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EAI_AGAIN',
];

/** Errors of the HTTP helper of `sonos-discovery`: no answer in time, or an error status of the speaker */
const LIBRARY_ERRORS = ['RequestError', 'RequestFailedError'];

/** Files of `sonos-discovery`, as they appear in a stack trace */
const LIBRARY_PATH = /[\\/]sonos-discovery[\\/]/;

/**
 * Whether an uncaught error only means that a speaker did not answer, so the adapter can go on
 *
 * @param err what the js-controller caught
 */
export function isSpeakerNotAnswering(err: unknown): boolean {
    if (!err) {
        return false;
    }
    const error = err as { code?: unknown; name?: unknown; message?: unknown; stack?: unknown };
    const text = typeof err === 'string' ? err : typeof error.message === 'string' ? error.message : '';
    if (NETWORK_CODES.some(code => error.code === code || text.includes(code))) {
        return true;
    }
    const name = typeof error.name === 'string' ? error.name : '';
    const stack = typeof error.stack === 'string' ? error.stack : '';
    return LIBRARY_ERRORS.includes(name) && LIBRARY_PATH.test(stack);
}

/** Tells whether a message is new or was already reported within the last hour, so the log does not fill up */
export class RepeatFilter {
    private readonly reported = new Map<string, number>();

    /**
     * @param interval ms before the same message is reported again
     * @param max messages remembered; the oldest is forgotten beyond that
     */
    constructor(
        private readonly interval = 3_600_000,
        private readonly max = 100,
    ) {}

    /**
     * True if the message should be reported now
     *
     * @param message the message
     * @param now the current time in ms
     */
    report(message: string, now = Date.now()): boolean {
        const last = this.reported.get(message);
        if (last !== undefined && now - last < this.interval) {
            return false;
        }
        this.reported.delete(message);
        this.reported.set(message, now);
        if (this.reported.size > this.max) {
            const oldest = this.reported.keys().next().value;
            if (oldest !== undefined) {
                this.reported.delete(oldest);
            }
        }
        return true;
    }
}
