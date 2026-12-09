'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const HOUR_MS = 60 * 60 * 1000;

/** Loads polar.js with a fake saved license, so no test touches real credentials or the network. */
function loadPolar(license) {
    const polarPath = path.resolve(__dirname, '../polar.js');
    const stored = { key: 'MENACE_TEST_KEY_0000', activationId: '', benefitId: 'benefit', ...license };
    const originalLoad = Module._load;
    delete require.cache[polarPath];
    Module._load = function load(request, parent, ...rest) {
        if (request === 'electron') return { app: { isPackaged: true } };
        if (parent?.filename === polarPath && request === '../storage') {
            return { getLicense: () => stored, setLicense: update => Object.assign(stored, update) };
        }
        if (parent?.filename === polarPath && request === './openrouterCredentials') {
            return {
                syncLicensedHostedAccess() {},
                getOpenRouterAccess: () => ({ source: 'none' }),
                isHostedOpenRouterConfigured: () => true,
            };
        }
        return originalLoad.call(this, request, parent, ...rest);
    };
    try {
        return require(polarPath);
    } finally {
        Module._load = originalLoad;
    }
}

async function statusFor(t, httpStatus, license) {
    t.mock.method(globalThis, 'fetch', async () => {
        if (httpStatus === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        return new Response('{}', { status: httpStatus });
    });
    return loadPolar(license).getLicenseStatus();
}

for (const httpStatus of [429, 'timeout', 503]) {
    test(`a recently confirmed license stays unlocked when Polar answers ${httpStatus}`, async t => {
        const status = await statusFor(t, httpStatus, { validatedAt: Date.now() - HOUR_MS });
        assert.equal(status.valid, true);
        assert.equal(status.stale, true);
    });
}

test('a license Polar rejects is locked, even if it was confirmed recently', async t => {
    for (const httpStatus of [403, 404]) {
        const status = await statusFor(t, httpStatus, { validatedAt: Date.now() - HOUR_MS });
        assert.equal(status.valid, false);
        t.mock.restoreAll();
    }
});

test('a rate limit does not unlock a license that was never confirmed or is past the grace period', async t => {
    for (const validatedAt of [0, Date.now() - 73 * HOUR_MS]) {
        const status = await statusFor(t, 429, { validatedAt });
        assert.ok(!status.valid);
        t.mock.restoreAll();
    }
});
