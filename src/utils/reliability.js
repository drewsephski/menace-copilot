'use strict';

/**
 * Small, dependency-free building blocks that keep a live session from silently stalling:
 * request deadlines, bounded retries, a latest-question queue and a restart policy for
 * helper processes. Kept free of Electron imports so it can be unit tested with node:test.
 */

class RequestTimeoutError extends Error {
    constructor(phase, ms) {
        const seconds = Math.round(ms / 1000);
        const detail =
            phase === 'first_token' ? `no response after ${seconds}s` : phase === 'idle' ? `stalled for ${seconds}s` : `exceeded ${seconds}s`;
        super(`AI request timed out (${detail})`);
        this.name = 'RequestTimeoutError';
        this.phase = phase;
        this.timeoutMs = ms;
    }
}

class HttpStatusError extends Error {
    constructor(status, message, { retryAfterSec = null, body = '' } = {}) {
        super(message || `HTTP ${status}`);
        this.name = 'HttpStatusError';
        this.status = status;
        this.retryAfterSec = retryAfterSec;
        this.body = body;
    }
}

/** Seconds to wait from a Retry-After header or the gateway's `error.retry_after` field. */
function parseRetryAfter(response, errorText) {
    const header = Number(response.headers?.get?.('retry-after'));
    if (Number.isFinite(header) && header > 0) {
        return header;
    }
    try {
        const parsed = JSON.parse(errorText);
        const value = Number(parsed?.error?.retry_after ?? parsed?.retry_after);
        return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
        return null;
    }
}

function unrefTimer(timer) {
    if (timer && typeof timer.unref === 'function') {
        timer.unref();
    }
    return timer;
}

/**
 * Deadline for a streaming request.
 * - firstTokenMs: time allowed until the first content token arrives
 * - idleMs: time allowed between any two received chunks
 * - totalMs: hard cap on the whole request
 */
function createStreamDeadline({ firstTokenMs = 15000, idleMs = 20000, totalMs = 90000, parentSignal = null } = {}) {
    const controller = new AbortController();
    let timeoutError = null;
    let idleTimer = null;

    const fire = (phase, ms) => {
        if (controller.signal.aborted) return;
        timeoutError = new RequestTimeoutError(phase, ms);
        controller.abort(timeoutError);
    };

    const firstTimer = unrefTimer(setTimeout(() => fire('first_token', firstTokenMs), firstTokenMs));
    const totalTimer = unrefTimer(setTimeout(() => fire('total', totalMs), totalMs));

    const armIdle = () => {
        clearTimeout(idleTimer);
        if (controller.signal.aborted) return;
        idleTimer = unrefTimer(setTimeout(() => fire('idle', idleMs), idleMs));
    };
    armIdle();

    const onParentAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal) {
        if (parentSignal.aborted) {
            controller.abort(parentSignal.reason);
        } else {
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
    }

    return {
        signal: controller.signal,
        /** Call whenever any bytes arrive. */
        activity: armIdle,
        /** Call when the first content token arrives. */
        firstToken() {
            clearTimeout(firstTimer);
            armIdle();
        },
        get timeoutError() {
            return timeoutError;
        },
        dispose() {
            clearTimeout(firstTimer);
            clearTimeout(totalTimer);
            clearTimeout(idleTimer);
            if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
        },
    };
}

const RETRYABLE_STATUSES = new Set([408, 500, 502, 503, 504]);
const NETWORK_ERROR_PATTERN = /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket|terminated|other side closed/i;

function isNetworkError(error) {
    if (!error) return false;
    const causeCode = error.cause?.code || error.code || '';
    return NETWORK_ERROR_PATTERN.test(`${error.message || ''} ${causeCode} ${error.cause?.message || ''}`);
}

/** Whether a failed answer attempt is safe and worthwhile to retry. */
function isRetryableError(error) {
    if (!error) return false;
    if (error.partial) return false; // tokens already reached the user; a retry would duplicate them
    if (error.name === 'RequestTimeoutError') return true;
    if (typeof error.status === 'number') return RETRYABLE_STATUSES.has(error.status);
    if (error.name === 'AbortError') return false; // cancelled on purpose
    return isNetworkError(error);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function runWithRetry(attemptFn, { retries = 1, delayMs = 500, shouldRetry = isRetryableError, onRetry = null } = {}) {
    let attempt = 0;
    for (;;) {
        try {
            return await attemptFn(attempt);
        } catch (error) {
            if (attempt >= retries || !shouldRetry(error, attempt)) {
                throw error;
            }
            attempt += 1;
            if (onRetry) onRetry(error, attempt);
            await sleep(delayMs * attempt);
        }
    }
}

/** Short, user-facing explanation for a failed answer. */
function describeAnswerError(error) {
    if (!error) return 'AI error';
    if (error.name === 'RequestTimeoutError') {
        return error.phase === 'first_token' ? 'AI took too long to respond. Ask again.' : 'AI response stalled. Ask again.';
    }
    if (error.status === 429) {
        const wait = Number(error.retryAfterSec);
        return Number.isFinite(wait) && wait > 0
            ? `AI usage limit reached. Try again in ${Math.ceil(wait)}s.`
            : 'AI usage limit reached. Try again shortly.';
    }
    if (error.status === 401 || error.status === 403) {
        return 'The AI service did not accept your pass. Check it on the home screen.';
    }
    if (error.status === 402) {
        return 'AI credits exhausted for this key.';
    }
    if (typeof error.status === 'number' && error.status >= 500) {
        return 'AI service is having trouble. Ask again.';
    }
    if (isNetworkError(error)) {
        return "Can't reach the AI service. Check your connection.";
    }
    return `AI error: ${error.message || 'unknown error'}`;
}

/**
 * Runs one task at a time. Items pushed while a task runs are held (merged by `merge`)
 * and run as soon as the current task finishes, so questions are never silently dropped.
 */
class LatestTaskQueue {
    constructor(runner, { merge = (_pending, next) => next, onError = null } = {}) {
        this.runner = runner;
        this.merge = merge;
        this.onError = onError;
        this.pending = undefined;
        this.running = false;
        this._idlePromise = Promise.resolve();
        this._resolveIdle = null;
    }

    get busy() {
        return this.running;
    }

    push(item) {
        if (this.running) {
            this.pending = this.pending === undefined ? item : this.merge(this.pending, item);
            return 'queued';
        }
        this._idlePromise = new Promise(resolve => {
            this._resolveIdle = resolve;
        });
        this._run(item);
        return 'started';
    }

    clear() {
        this.pending = undefined;
    }

    /** Resolves once the queue has fully drained. */
    whenIdle() {
        return this._idlePromise;
    }

    async _run(item) {
        this.running = true;
        let current = item;
        while (current !== undefined) {
            try {
                await this.runner(current);
            } catch (error) {
                if (this.onError) this.onError(error, current);
            }
            current = this.pending;
            this.pending = undefined;
        }
        this.running = false;
        if (this._resolveIdle) {
            const resolve = this._resolveIdle;
            this._resolveIdle = null;
            resolve();
        }
    }
}

/**
 * Bounded restart policy for helper processes: allows `maxRestarts` within `windowMs`,
 * with exponential backoff. `next()` returns the delay before the next restart, or null
 * when the process keeps dying and the user should be told instead.
 */
function createRestartPolicy({ maxRestarts = 3, windowMs = 60000, baseDelayMs = 500, now = () => Date.now() } = {}) {
    let history = [];
    return {
        next() {
            const current = now();
            history = history.filter(timestamp => current - timestamp < windowMs);
            if (history.length >= maxRestarts) {
                return null;
            }
            history.push(current);
            return baseDelayMs * 2 ** (history.length - 1);
        },
        reset() {
            history = [];
        },
    };
}

module.exports = {
    RequestTimeoutError,
    HttpStatusError,
    parseRetryAfter,
    createStreamDeadline,
    isRetryableError,
    isNetworkError,
    runWithRetry,
    describeAnswerError,
    LatestTaskQueue,
    createRestartPolicy,
    sleep,
};
