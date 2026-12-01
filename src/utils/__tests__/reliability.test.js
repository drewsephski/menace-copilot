const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
    createStreamDeadline,
    runWithRetry,
    isRetryableError,
    describeAnswerError,
    LatestTaskQueue,
    createRestartPolicy,
    RequestTimeoutError,
    HttpStatusError,
} = require('../reliability');

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('createStreamDeadline', () => {
    test('aborts with a first_token timeout when no token arrives', async () => {
        const deadline = createStreamDeadline({ firstTokenMs: 20, idleMs: 1000, totalMs: 1000 });
        await tick(40);
        assert.equal(deadline.signal.aborted, true);
        assert.equal(deadline.timeoutError.phase, 'first_token');
        deadline.dispose();
    });

    test('aborts with an idle timeout after the stream stalls', async () => {
        const deadline = createStreamDeadline({ firstTokenMs: 1000, idleMs: 30, totalMs: 1000 });
        deadline.firstToken();
        await tick(15);
        deadline.activity();
        await tick(15);
        assert.equal(deadline.signal.aborted, false, 'activity keeps the stream alive');
        await tick(40);
        assert.equal(deadline.signal.aborted, true);
        assert.equal(deadline.timeoutError.phase, 'idle');
        deadline.dispose();
    });

    test('does not fire after dispose', async () => {
        const deadline = createStreamDeadline({ firstTokenMs: 10, idleMs: 10, totalMs: 10 });
        deadline.dispose();
        await tick(30);
        assert.equal(deadline.signal.aborted, false);
    });

    test('aborts a real fetch-like consumer via the signal', async () => {
        const deadline = createStreamDeadline({ firstTokenMs: 20, idleMs: 1000, totalMs: 1000 });
        const hung = new Promise((_, reject) => {
            deadline.signal.addEventListener('abort', () => reject(deadline.signal.reason));
        });
        await assert.rejects(hung, error => error instanceof RequestTimeoutError);
        deadline.dispose();
    });
});

describe('isRetryableError', () => {
    test('retries timeouts, 5xx and network failures', () => {
        assert.equal(isRetryableError(new RequestTimeoutError('first_token', 1000)), true);
        assert.equal(isRetryableError(new HttpStatusError(502)), true);
        assert.equal(isRetryableError(new HttpStatusError(503)), true);
        assert.equal(isRetryableError(new TypeError('fetch failed')), true);
    });

    test('does not retry quota, auth, cancellations or partial answers', () => {
        assert.equal(isRetryableError(new HttpStatusError(429)), false);
        assert.equal(isRetryableError(new HttpStatusError(401)), false);
        const abort = new Error('aborted');
        abort.name = 'AbortError';
        assert.equal(isRetryableError(abort), false);
        const partial = new RequestTimeoutError('idle', 1000);
        partial.partial = true;
        assert.equal(isRetryableError(partial), false);
    });
});

describe('runWithRetry', () => {
    test('retries once on a retryable error and returns the second result', async () => {
        let calls = 0;
        const retries = [];
        const result = await runWithRetry(
            async () => {
                calls += 1;
                if (calls === 1) throw new HttpStatusError(503);
                return 'ok';
            },
            { retries: 1, delayMs: 1, onRetry: (_error, attempt) => retries.push(attempt) }
        );
        assert.equal(result, 'ok');
        assert.equal(calls, 2);
        assert.deepEqual(retries, [1]);
    });

    test('gives up after the retry budget', async () => {
        let calls = 0;
        await assert.rejects(
            runWithRetry(
                async () => {
                    calls += 1;
                    throw new HttpStatusError(502);
                },
                { retries: 1, delayMs: 1 }
            ),
            error => error.status === 502
        );
        assert.equal(calls, 2);
    });

    test('does not retry non-retryable errors', async () => {
        let calls = 0;
        await assert.rejects(
            runWithRetry(
                async () => {
                    calls += 1;
                    throw new HttpStatusError(429);
                },
                { retries: 3, delayMs: 1 }
            )
        );
        assert.equal(calls, 1);
    });
});

describe('describeAnswerError', () => {
    test('explains timeouts, quota and network failures in plain language', () => {
        assert.match(describeAnswerError(new RequestTimeoutError('first_token', 15000)), /too long/);
        assert.match(describeAnswerError(new HttpStatusError(429, 'x', { retryAfterSec: 12 })), /12s/);
        assert.match(describeAnswerError(new TypeError('fetch failed')), /connection/);
        assert.match(describeAnswerError(new HttpStatusError(502)), /trouble/);
    });
});

describe('LatestTaskQueue', () => {
    test('queues and merges items that arrive while a task runs instead of dropping them', async () => {
        const handled = [];
        let release;
        const queue = new LatestTaskQueue(
            async item => {
                handled.push(item);
                if (handled.length === 1) {
                    await new Promise(resolve => {
                        release = resolve;
                    });
                }
            },
            { merge: (pending, next) => `${pending}\n${next}` }
        );

        assert.equal(queue.push('first'), 'started');
        assert.equal(queue.push('second'), 'queued');
        assert.equal(queue.push('third'), 'queued');
        release();
        await queue.whenIdle();

        assert.deepEqual(handled, ['first', 'second\nthird']);
        assert.equal(queue.busy, false);
    });

    test('keeps running after a task throws', async () => {
        const handled = [];
        const errors = [];
        const queue = new LatestTaskQueue(
            async item => {
                handled.push(item);
                if (item === 'boom') throw new Error('boom');
            },
            { onError: error => errors.push(error.message) }
        );

        queue.push('boom');
        queue.push('after');
        await queue.whenIdle();
        assert.deepEqual(handled, ['boom', 'after']);
        assert.deepEqual(errors, ['boom']);

        assert.equal(queue.push('later'), 'started');
        await queue.whenIdle();
        assert.deepEqual(handled, ['boom', 'after', 'later']);
    });
});

describe('createRestartPolicy', () => {
    test('backs off exponentially and gives up after maxRestarts within the window', () => {
        let now = 0;
        const policy = createRestartPolicy({ maxRestarts: 3, windowMs: 1000, baseDelayMs: 100, now: () => now });
        assert.equal(policy.next(), 100);
        assert.equal(policy.next(), 200);
        assert.equal(policy.next(), 400);
        assert.equal(policy.next(), null);

        now = 2000; // window elapsed
        assert.equal(policy.next(), 100);
        policy.reset();
        assert.equal(policy.next(), 100);
    });
});

describe('parseRetryAfter', () => {
    const { parseRetryAfter } = require('../reliability');

    test('reads retry_after from the gateway error body or header', () => {
        const noHeader = { headers: { get: () => null } };
        assert.equal(parseRetryAfter(noHeader, JSON.stringify({ error: { message: 'x', retry_after: 30 } })), 30);
        assert.equal(parseRetryAfter({ headers: { get: () => '7' } }, ''), 7);
        assert.equal(parseRetryAfter(noHeader, 'not json'), null);
    });
});

describe('gateway fallback model', () => {
    const { validateChatRequest } = require(path.join(__dirname, '..', '..', '..', 'site', 'lib', 'validateChatRequest.js'));

    function withEnv(value, fn) {
        const original = process.env.MENACE_GATEWAY_FALLBACK_MODEL;
        if (value === undefined) delete process.env.MENACE_GATEWAY_FALLBACK_MODEL;
        else process.env.MENACE_GATEWAY_FALLBACK_MODEL = value;
        try {
            fn();
        } finally {
            if (original === undefined) delete process.env.MENACE_GATEWAY_FALLBACK_MODEL;
            else process.env.MENACE_GATEWAY_FALLBACK_MODEL = original;
        }
    }

    const body = { messages: [{ role: 'user', content: 'Hi' }] };

    test('is off unless configured', () => {
        withEnv(undefined, () => {
            assert.equal(validateChatRequest(body).payload.models, undefined);
        });
    });

    test('adds an allowed fallback after the primary model', () => {
        withEnv('google/gemini-2.5-flash-lite', () => {
            const { payload } = validateChatRequest(body);
            assert.deepEqual(payload.models, [payload.model, 'google/gemini-2.5-flash-lite']);
        });
    });

    test('ignores models outside the allow-list', () => {
        withEnv('openai/gpt-4o', () => {
            assert.equal(validateChatRequest(body).payload.models, undefined);
        });
    });
});
