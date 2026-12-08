const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const validateChatRequest = require(path.join(__dirname, '..', '..', '..', 'site', 'lib', 'validateChatRequest.js')).validateChatRequest;
const { MAX_IMAGE_CHARS } = require(path.join(__dirname, '..', '..', '..', 'site', 'lib', 'gatewayConfig'));

describe('hosted gateway request validation', () => {
    let originalModel;
    beforeEach(() => {
        originalModel = process.env.MENACE_GATEWAY_MODEL;
        delete process.env.MENACE_GATEWAY_MODEL;
    });
    afterEach(() => {
        if (originalModel === undefined) delete process.env.MENACE_GATEWAY_MODEL;
        else process.env.MENACE_GATEWAY_MODEL = originalModel;
    });

    test('selects production model server-side and clamps unsafe parameters', () => {
        const result = validateChatRequest({
            messages: [{ role: 'user', content: 'Hello' }],
            temperature: 9,
            max_tokens: 999999,
        });

        assert.equal(result.ok, true);
        assert.equal(result.payload.model, 'anthropic/claude-haiku-5.5');
        assert.equal('reasoning' in result.payload, false);
        assert.equal(result.payload.temperature, 1);
        assert.equal(result.payload.max_tokens, 4096);
    });

    test('ignores unsupported client model selection and uses production model', () => {
        const result = validateChatRequest({
            model: 'openai/gpt-4o',
            messages: [{ role: 'user', content: 'Hello' }],
        });

        assert.equal(result.ok, true);
        assert.equal(result.payload.model, 'anthropic/claude-haiku-5.5');
    });

    test('does not allow clients to increase reasoning effort or expose reasoning', () => {
        const result = validateChatRequest({
            messages: [{ role: 'user', content: 'Hello' }],
            reasoning: { effort: 'max', exclude: false },
            reasoning_effort: 'max',
            include_reasoning: true,
        });
        assert.equal(result.ok, true);
        assert.equal('reasoning' in result.payload, false);
        assert.equal('reasoning_effort' in result.payload, false);
        assert.equal('include_reasoning' in result.payload, false);
    });

    test('preserves an allowed server model override without applying GLM options', () => {
        process.env.MENACE_GATEWAY_MODEL = 'google/gemini-2.5-flash';
        const result = validateChatRequest({ messages: [{ role: 'user', content: 'Hello' }] });
        assert.equal(result.payload.model, 'google/gemini-2.5-flash');
        assert.equal('reasoning' in result.payload, false);
    });

    test('falls back to Claude Haiku for an unsupported server override', () => {
        process.env.MENACE_GATEWAY_MODEL = 'unknown/model';
        const result = validateChatRequest({ messages: [{ role: 'user', content: 'Hello' }] });
        assert.equal(result.payload.model, 'anthropic/claude-haiku-5.5');
        assert.equal('reasoning' in result.payload, false);
    });

    test('rejects arbitrary provider parameters', () => {
        const result = validateChatRequest({
            provider: { order: ['openai'] },
            messages: [{ role: 'user', content: 'Hello' }],
        });

        assert.equal(result.ok, false);
        assert.match(result.error, /not allowed/i);
    });

    test('rejects oversized message payloads', () => {
        const result = validateChatRequest({
            messages: [{ role: 'user', content: 'x'.repeat(20000) }],
        });
        assert.equal(result.ok, false);
        assert.match(result.error, /too large/i);
    });

    test('accepts a full interview system prompt with maximum personal context and voice samples', () => {
        const { buildSystemPrompt } = require('../prompts');
        const fact = 'Built and shipped a multi-tenant agent platform with Stripe billing and workspace permissions. ';
        const system = buildSystemPrompt({
            profile: 'interview',
            personalContext: {
                facts: Array.from({ length: 80 }, (_, i) => ({ text: `${fact}${i}`, category: 'projects' })),
                voice: { samples: Array.from({ length: 12 }, () => 'Honestly I just like shipping things fast and fixing what breaks. '.repeat(4)) },
            },
            profileContext: 'Job description and notes. '.repeat(150),
        });
        assert.ok(system.length > 12000, `fixture should exceed the old 12k cap, got ${system.length}`);

        const result = validateChatRequest({
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: 'Tell me about a time you debugged a hard production issue.' },
            ],
        });
        assert.equal(result.ok, true, result.error);
    });

    test('still rejects an oversized system message', () => {
        const result = validateChatRequest({
            messages: [
                { role: 'system', content: 'x'.repeat(90000) },
                { role: 'user', content: 'hi' },
            ],
        });
        assert.equal(result.ok, false);
        assert.match(result.error, /too large/i);
    });

    test('accepts vision messages with base64 image payloads', () => {
        const result = validateChatRequest({
            messages: [
                { role: 'system', content: 'You are a helpful assistant.' },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'What is on this screen?' },
                        {
                            type: 'image_url',
                            image_url: { url: `data:image/jpeg;base64,${'A'.repeat(150_000)}` },
                        },
                    ],
                },
            ],
        });

        assert.equal(result.ok, true);
        assert.equal(result.payload.model, 'anthropic/claude-haiku-5.5');
        assert.equal('reasoning' in result.payload, false);
    });

    test('rejects vision messages when image payload exceeds image limit', () => {
        const result = validateChatRequest({
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Describe this screen' },
                        {
                            type: 'image_url',
                            image_url: { url: `data:image/jpeg;base64,${'A'.repeat(MAX_IMAGE_CHARS + 1)}` },
                        },
                    ],
                },
            ],
        });

        assert.equal(result.ok, false);
        assert.match(result.error, /image too large/i);
    });
});
