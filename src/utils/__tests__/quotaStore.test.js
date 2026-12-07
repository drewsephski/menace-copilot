const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const quotaStore = require(path.join(__dirname, '..', '..', '..', 'site', 'lib', 'quotaStore'));

describe('quotaStore', () => {
    const originalFetch = global.fetch;
    const counters = new Map();

    beforeEach(() => {
        counters.clear();
        process.env.KV_REST_API_URL = 'https://example.upstash.io';
        process.env.KV_REST_API_TOKEN = 'test-token';

        global.fetch = async (_url, options) => {
            const command = JSON.parse(options.body);
            const [op, key, value] = command;

            if (op === 'INCR') {
                const next = (counters.get(key) || 0) + 1;
                counters.set(key, next);
                return { ok: true, json: async () => ({ result: next }) };
            }

            if (op === 'INCRBY') {
                const next = (counters.get(key) || 0) + Number(value);
                counters.set(key, next);
                return { ok: true, json: async () => ({ result: next }) };
            }

            if (op === 'EXPIRE' || op === 'TTL') {
                return { ok: true, json: async () => ({ result: 60 }) };
            }

            return { ok: true, json: async () => ({ result: null }) };
        };
    });

    afterEach(() => {
        global.fetch = originalFetch;
        delete process.env.KV_REST_API_URL;
        delete process.env.KV_REST_API_TOKEN;
    });

    test('hashes license keys without exposing raw values', () => {
        const hash = quotaStore.hashLicenseKey('MENACE_test_key');
        assert.equal(hash.length, 64);
        assert.notEqual(hash, 'MENACE_test_key');
    });

    test('an unlimited license skips the daily caps but keeps the per-minute limit', async () => {
        const licenseKey = 'MENACE_owner';
        process.env.MENACE_UNLIMITED_LICENSE_HASHES = ` ${quotaStore.hashLicenseKey(licenseKey)} , not-a-hash`;
        try {
            const today = new Date().toISOString().slice(0, 10);
            const hash = quotaStore.hashLicenseKey(licenseKey);
            counters.set(`menace:daytok:${hash}:${today}`, 10_000_000);
            counters.set(`menace:dayreq:${hash}:${today}`, 10_000);
            const request = { licenseKey, messages: [{ role: 'user', content: 'Hi' }], maxTokens: 256 };

            const allowed = await quotaStore.checkAndConsumeQuota(request);
            assert.equal(allowed.allowed, true);
            assert.equal(allowed.unlimited, true);

            counters.set(`menace:rpm:${hash}`, 1000);
            const burst = await quotaStore.checkAndConsumeQuota(request);
            assert.equal(burst.allowed, false);
            assert.equal(burst.reason, 'rate_limit_exceeded');

            const other = quotaStore.hashLicenseKey('MENACE_customer');
            counters.set(`menace:daytok:${other}:${today}`, 10_000_000);
            const customer = await quotaStore.checkAndConsumeQuota({ ...request, licenseKey: 'MENACE_customer' });
            assert.equal(customer.allowed, false);
            assert.equal(customer.reason, 'daily_token_budget_exceeded');
        } finally {
            delete process.env.MENACE_UNLIMITED_LICENSE_HASHES;
        }
    });

    test('allows requests under quota limits', async () => {
        const result = await quotaStore.checkAndConsumeQuota({
            licenseKey: 'MENACE_allowed',
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 256,
        });

        assert.equal(result.allowed, true);
        assert.equal(typeof result.licenseHash, 'string');
    });

    test('quota estimate uses conservative output reserve, not full generation ceiling', () => {
        const shortMessageEstimate = quotaStore.estimateRequestTokens([{ role: 'user', content: 'Hello' }], 4096);
        assert.ok(shortMessageEstimate < 500, 'short Menace answers should not reserve 4096 output tokens');

        const largeInputEstimate = quotaStore.estimateRequestTokens([{ role: 'user', content: 'x'.repeat(40_000) }], 4096);
        assert.ok(largeInputEstimate > 9_000, 'large inputs should count toward quota');
        assert.ok(quotaStore.estimateQuotaOutputTokens(4096) < 4096, 'quota output reserve must stay below generation ceiling');
    });

    test('allows requests in fail-open mode when quota storage is not configured', async () => {
        delete process.env.KV_REST_API_URL;
        delete process.env.KV_REST_API_TOKEN;
        delete process.env.MENACE_QUOTA_FAIL_OPEN;

        const result = await quotaStore.checkAndConsumeQuota({
            licenseKey: 'MENACE_missing_store',
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 256,
        });

        assert.equal(result.allowed, true);
        assert.equal(result.degraded, true);
    });

    test('fails safely when quota storage is unavailable and fail-open is disabled', async () => {
        delete process.env.KV_REST_API_URL;
        delete process.env.KV_REST_API_TOKEN;
        process.env.MENACE_QUOTA_FAIL_OPEN = '0';

        const result = await quotaStore.checkAndConsumeQuota({
            licenseKey: 'MENACE_missing_store',
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 256,
        });

        assert.equal(result.allowed, false);
        assert.equal(result.reason, 'quota_storage_unavailable');
    });
    test('returns 503-style unavailable instead of throwing when the database host is gone', async () => {
        global.fetch = async () => {
            const error = new TypeError('fetch failed');
            error.cause = Object.assign(new Error('getaddrinfo ENOTFOUND example.upstash.io'), { code: 'ENOTFOUND' });
            throw error;
        };
        process.env.MENACE_QUOTA_FAIL_OPEN = '0';

        const result = await quotaStore.checkAndConsumeQuota({
            licenseKey: 'MENACE_dead_store',
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 256,
        });

        assert.equal(result.allowed, false);
        assert.equal(result.reason, 'quota_storage_unavailable');
    });

    test('allows the request when the database host is gone and fail-open is enabled', async () => {
        global.fetch = async () => {
            throw new TypeError('fetch failed');
        };
        process.env.MENACE_QUOTA_FAIL_OPEN = '1';

        const result = await quotaStore.checkAndConsumeQuota({
            licenseKey: 'MENACE_dead_store_open',
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 256,
        });

        assert.equal(result.allowed, true);
        assert.equal(result.degraded, true);
    });
});
