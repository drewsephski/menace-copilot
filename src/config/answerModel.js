'use strict';

const DEFAULT_ANSWER_MODEL = 'anthropic/claude-haiku-5.5';

function getAnswerModelOptions(model) {
    // GLM defaults to maximum reasoning, which delays short spoken replies; Claude Haiku answers directly.
    return typeof model === 'string' && model.startsWith('z-ai/') ? { reasoning: { effort: 'low', exclude: true } } : {};
}

module.exports = { DEFAULT_ANSWER_MODEL, getAnswerModelOptions };
