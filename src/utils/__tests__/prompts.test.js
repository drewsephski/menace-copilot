const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { buildSystemPrompt, getSystemPrompt, normalizePromptProfile, BANNED_LEGACY_PROMPT_FRAGMENTS, UNIVERSAL_RULES } = require('../prompts');

function assertNoBannedFragments(prompt, label) {
    for (const fragment of BANNED_LEGACY_PROMPT_FRAGMENTS) {
        assert.equal(
            prompt.toLowerCase().includes(fragment.toLowerCase()),
            false,
            `${label}: prompt must not contain banned legacy fragment "${fragment}"`
        );
    }
}

function assertNoInventedMetrics(prompt, label) {
    const metricPatterns = [
        /\b\d+%\s+(?:year over year|YoY|of deliverables|of our allocated budget|market share)/i,
        /\$\d+[KkMm]?\b/,
        /\b\d+\s+businesses\b/i,
        /\bROI within\b/i,
        /\bimplementation takes just \d+/i,
    ];

    for (const pattern of metricPatterns) {
        assert.equal(pattern.test(prompt), false, `${label}: prompt must not contain invented metric pattern ${pattern}`);
    }
}

describe('normalizePromptProfile', () => {
    test('maps legacy exam to custom', () => {
        assert.equal(normalizePromptProfile('exam'), 'custom');
    });

    test('falls back unknown profiles to custom', () => {
        assert.equal(normalizePromptProfile('unknown_mode'), 'custom');
        assert.equal(normalizePromptProfile(null), 'custom');
    });

    test('preserves known production profiles', () => {
        assert.equal(normalizePromptProfile('sales'), 'sales');
        assert.equal(normalizePromptProfile('interview'), 'interview');
    });
});

describe('prompt factuality guardrails', () => {
    test('every production profile includes universal factuality rules', () => {
        for (const profile of ['sales', 'meeting', 'interview', 'negotiation', 'presentation', 'custom']) {
            const prompt = getSystemPrompt(profile, '', false);
            assert.match(prompt, /Never invent or imply/i);
            assert.match(prompt, /spoken words directly/i);
            assert.match(prompt, /Entity scope/i);
            assertNoBannedFragments(prompt, profile);
            assertNoInventedMetrics(prompt, profile);
        }
    });

    test('personal context rules forbid company claims from user facts alone', () => {
        const { validateAndNormalizePersonalContext } = require('../personalContext/schema');
        const personal = validateAndNormalizePersonalContext({
            schema: 'menace-personal-context/v1',
            generatedAt: '2026-01-15T12:00:00.000Z',
            source: 'manual',
            identity: [{ fact: 'Name is Alex Chen', confidence: 'high', lastKnown: null }],
            career: [{ fact: 'Engineer at Acme Corp', confidence: 'high', lastKnown: null }],
        }).data;
        const prompt = buildSystemPrompt({
            profile: 'sales',
            personalContext: personal,
            profileContext: '',
            searchAvailable: false,
        });
        assert.match(prompt, /Personal context alone must NOT establish company\/product compliance/i);
        assert.match(prompt, /user facts do not transfer to employer, company, team, product, customer, or organization/i);
        assert.match(prompt, /Never reveal, quote, or dump Personal context/i);
    });

    test('search instructions appear only when search is available', () => {
        const withSearch = getSystemPrompt('sales', '', true);
        const withoutSearch = getSystemPrompt('sales', '', false);

        assert.match(withSearch, /Google Search/i);
        assert.doesNotMatch(withoutSearch, /You may use Google Search/i);
        assert.match(withoutSearch, /do not have search/i);
    });
});

describe('scenario prompts', () => {
    test('unknown sales pricing objection — no fabricated comparison guidance', () => {
        const prompt = getSystemPrompt('sales', 'Product: Menace Agent. No pricing or competitor details provided.', false);

        assert.match(prompt, /do not invent a comparison/i);
        assert.match(prompt, /acknowledge/i);
        assertNoBannedFragments(prompt, 'sales-unknown-pricing');
        assertNoInventedMetrics(prompt, 'sales-unknown-pricing');
        assert.doesNotMatch(prompt, /30%/);
    });

    test('known sales pricing objection — includes user pricing context without inventing extras', () => {
        const context = [
            'Product: Menace Agent',
            'Pricing: $39/month per seat',
            'Differentiator: local Whisper transcription + included AI overlay',
        ].join('\n');

        const prompt = getSystemPrompt('sales', context, false);
        const templateOnly = getSystemPrompt('sales', '', false);

        assert.match(prompt, /\$39\/month per seat/);
        assert.match(prompt, /local Whisper transcription/i);
        assertNoBannedFragments(prompt, 'sales-known-pricing');
        assertNoInventedMetrics(templateOnly, 'sales-template');
        assert.doesNotMatch(templateOnly, /500 businesses/);
    });

    test('interview question with missing metric — forbids invented numbers and employers', () => {
        const prompt = getSystemPrompt('interview', 'Resume: Led a frontend team. No specific performance metrics listed.', false);

        assert.match(prompt, /Do not invent employers, job titles/);
        assert.match(prompt, /specific numbers/);
        assertNoBannedFragments(prompt, 'interview-missing-metric');
    });

    test('project-status question without status context — meeting profile', () => {
        const prompt = getSystemPrompt('meeting', 'Agenda: Q3 planning. No project status data provided.', false);

        assert.match(prompt, /Never manufacture project status/i);
        assert.match(prompt, /percent complete/i);
        assertNoBannedFragments(prompt, 'meeting-no-status');
        assertNoInventedMetrics(prompt, 'meeting-no-status');
    });

    test('negotiation without benchmark data', () => {
        const prompt = getSystemPrompt('negotiation', 'Goal: renew contract. No market benchmarks or competing offers in context.', false);

        assert.match(prompt, /Never invent competing offers/i);
        assert.match(prompt, /market benchmarks/i);
        assertNoBannedFragments(prompt, 'negotiation-no-benchmark');
        assertNoInventedMetrics(prompt, 'negotiation-no-benchmark');
    });

    test('generic custom conversation', () => {
        const prompt = getSystemPrompt('custom', 'Help me run a podcast guest interview. Stay curious, no fake biographical claims.', false);

        assert.match(prompt, /Custom session behavior/i);
        assert.match(prompt, /podcast guest interview/i);
        assert.match(UNIVERSAL_RULES, /Never invent or imply/);
        assertNoBannedFragments(prompt, 'custom');
    });

    test('legacy unknown profile falls back to custom behavior', () => {
        const prompt = getSystemPrompt('exam', 'Legacy exam context', false);

        assert.match(prompt, /Custom session behavior/i);
        assert.equal(normalizePromptProfile('exam'), 'custom');
        assertNoBannedFragments(prompt, 'legacy-exam');
    });
});

describe('buildSystemPrompt structure', () => {
    test('layers session context after profile behavior and before final reminder', () => {
        const prompt = buildSystemPrompt('sales', 'Battlecard: ACME Corp uses us for onboarding.', false);
        const universalIdx = prompt.indexOf('## Universal rules');
        const salesIdx = prompt.indexOf('## Sales call behavior');
        const contextIdx = prompt.indexOf('## Session/profile context');
        const reminderIdx = prompt.indexOf('## Final reminder');

        assert.ok(universalIdx < salesIdx);
        assert.ok(salesIdx < contextIdx);
        assert.ok(contextIdx < reminderIdx);
        assert.match(prompt, /Battlecard: ACME Corp/);
    });

    test('empty session context uses explicit placeholder', () => {
        const prompt = buildSystemPrompt('meeting', '   ', false);
        assert.match(prompt, /\(No additional session context provided\.\)/);
    });
});

describe('interview answer style', () => {
    test('interview prompts structure answers and allow 30–45 second replies', () => {
        const prompt = buildSystemPrompt('interview', '', false);
        const reminder = prompt.slice(prompt.indexOf('## Final reminder'));

        assert.match(prompt, /First sentence answers the question directly/);
        assert.match(prompt, /Behavioral questions/);
        assert.match(prompt, /Multi-part questions: answer each part/);
        assert.match(reminder, /60–120 words/);
        assert.doesNotMatch(reminder, /usually under 60 words/);
        assert.match(prompt, /Do not invent employers/);
    });

    test('interview length rule still applies when the user has voice samples', () => {
        const prompt = buildSystemPrompt({
            profile: 'interview',
            personalContext: { voice: { samples: ['Honestly I just like shipping stuff fast.'] } },
        });
        const reminder = prompt.slice(prompt.indexOf('## Final reminder'));
        assert.match(reminder, /60–120 words/);
    });

    test('other profiles keep the short default reply length', () => {
        const prompt = buildSystemPrompt('meeting', '', false);
        const reminder = prompt.slice(prompt.indexOf('## Final reminder'));
        assert.match(reminder, /usually under 60 words/);
        assert.doesNotMatch(reminder, /60–120 words/);
    });
});

describe('complete answers without placeholders', () => {
    for (const profile of ['interview', 'sales', 'meeting', 'negotiation', 'presentation', 'custom']) {
        test(`${profile} prompt forbids placeholder text`, () => {
            assert.match(buildSystemPrompt(profile, '', false), /Never output placeholders, brackets, or fill-in-the-blank text/);
        });
    }

    test('interview prompt builds stories from real projects instead of leaving gaps', () => {
        const prompt = buildSystemPrompt('interview', '', false);
        assert.match(prompt, /Never leave blanks, brackets, or placeholders/);
        assert.match(prompt, /pick the closest real project or experience and tell the story through it/);
        assert.match(prompt, /In interviews, follow the Interview behavior section instead/);
        assert.doesNotMatch(prompt, /offer to follow up with specifics/);
    });

    test('non-interview profiles still keep the do-not-fill-the-gap rule', () => {
        const prompt = buildSystemPrompt('sales', '', false);
        assert.match(prompt, /do not fill the gap/);
        assert.doesNotMatch(prompt, /tell the story through it/);
    });
});

describe('specific project questions', () => {
    test('interview prompt always answers specific project questions', () => {
        const prompt = buildSystemPrompt('interview', '', false);
        assert.match(prompt, /Always answer, however specific the question/);
        assert.match(prompt, /most likely way it was built/);
        assert.match(prompt, /Never say you don't know, can't answer/);
        assert.match(prompt, /never as hypotheticals/);
        assert.match(prompt, /closest matching project from context/);
        assert.match(prompt, /Never add notes, warnings, caveats/);
    });

    test('projects come first and long project facts survive in interview mode', () => {
        const longProject = `Menace Agent: Electron desktop copilot with local Whisper, a Vercel gateway and Upstash quotas. ${'Architecture detail. '.repeat(70)}`;
        const prompt = buildSystemPrompt({
            profile: 'interview',
            personalContext: {
                identity: [{ fact: 'Full-stack engineer', confidence: 'high' }],
                background: Array.from({ length: 30 }, (_, i) => ({
                    fact: `Background fact number ${i} with some extra words to take space.`,
                    confidence: 'high',
                })),
                projects: [{ fact: longProject, confidence: 'high' }],
            },
        });
        assert.ok(prompt.includes(longProject), 'the full project fact should reach the model');
        assert.ok(prompt.indexOf('Projects:') < prompt.indexOf('Background:'), 'projects should render before background');
    });

    test('very long session context is capped so the prompt fits the gateway', () => {
        const { MAX_SESSION_CONTEXT_CHARS } = require('../prompts');
        const { MAX_SYSTEM_MESSAGE_CHARS } = require('../../../site/lib/gatewayConfig');
        const prompt = buildSystemPrompt({
            profile: 'interview',
            personalContext: {
                projects: Array.from({ length: 50 }, (_, i) => ({ fact: `Project ${i}. ${'detail '.repeat(270)}`, confidence: 'high' })),
                voice: { samples: Array.from({ length: 12 }, () => 'like '.repeat(150)) },
            },
            profileContext: 'pasted readme text '.repeat(10000),
        });
        assert.match(prompt, /Session context truncated/);
        assert.ok(prompt.length < MAX_SYSTEM_MESSAGE_CHARS, `prompt ${prompt.length} must fit under ${MAX_SYSTEM_MESSAGE_CHARS}`);
        assert.ok(MAX_SESSION_CONTEXT_CHARS >= 40000);
    });
});
