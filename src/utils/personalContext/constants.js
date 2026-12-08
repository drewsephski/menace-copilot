'use strict';

const PERSONAL_CONTEXT_SCHEMA = 'menace-personal-context/v1';

const ALLOWED_SOURCES = new Set(['chatgpt', 'claude', 'gemini', 'manual', 'unknown']);

const ALLOWED_CONFIDENCE = new Set(['high', 'medium']);

const FACT_ARRAY_KEYS = [
    'identity',
    'background',
    'skills',
    'career',
    'projects',
    'goals',
    'interests',
    'preferences',
    'constraints',
    'recurringContext',
];

const COMMUNICATION_KEYS = ['tone', 'formatPreferences', 'avoid'];

// "How the user actually talks": verbatim example answers plus phrase lists. Rendered as
// the authority on style, separately from the fact budget so it is never truncated away.
const VOICE_KEYS = ['samples', 'phrases', 'avoidPhrases'];
const VOICE_LIMITS = {
    samples: { maxItems: 12, maxLength: 800 },
    phrases: { maxItems: 25, maxLength: 80 },
    avoidPhrases: { maxItems: 25, maxLength: 80 },
    maxRenderedChars: 5000,
};

const ALLOWED_TOP_LEVEL_KEYS = new Set(['schema', 'generatedAt', 'source', 'importedAt', ...FACT_ARRAY_KEYS, 'communication', 'voice']);

// Project facts carry the detail interviewers dig into (stack, architecture, decisions,
// hard problems), so facts can be long and the rendered budget leaves room for them.
const LIMITS = {
    maxImportBytes: 200_000,
    maxFactsTotal: 200,
    maxFactsPerCategory: 50,
    maxFactLength: 2000,
    maxRenderedChars: 14000,
};

const PROFILE_CATEGORY_MAP = {
    interview: ['identity', 'projects', 'skills', 'career', 'background', 'goals', 'communication'],
    sales: ['identity', 'career', 'projects', 'communication', 'preferences'],
    meeting: ['identity', 'career', 'projects', 'goals', 'recurringContext', 'communication'],
    negotiation: ['identity', 'goals', 'preferences', 'constraints', 'communication'],
    presentation: ['identity', 'projects', 'skills', 'career', 'background', 'communication'],
    custom: [...FACT_ARRAY_KEYS, 'communication'],
};

const CATEGORY_LABELS = {
    identity: 'Identity',
    background: 'Background',
    skills: 'Skills',
    career: 'Career',
    projects: 'Projects',
    goals: 'Goals',
    interests: 'Interests',
    preferences: 'Preferences',
    constraints: 'Constraints',
    recurringContext: 'Recurring commitments',
    communication: 'Communication',
};

module.exports = {
    PERSONAL_CONTEXT_SCHEMA,
    ALLOWED_SOURCES,
    ALLOWED_CONFIDENCE,
    FACT_ARRAY_KEYS,
    COMMUNICATION_KEYS,
    VOICE_KEYS,
    VOICE_LIMITS,
    ALLOWED_TOP_LEVEL_KEYS,
    LIMITS,
    PROFILE_CATEGORY_MAP,
    CATEGORY_LABELS,
};
