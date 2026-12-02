const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stripNonSpeechTags } = require('../transcriptCleanup');

test('removes Whisper sound tags but keeps the spoken words', () => {
    assert.equal(
        stripNonSpeechTags('[Music]\n What is the difference between a process and a thread?'),
        'What is the difference between a process and a thread?'
    );
    assert.equal(stripNonSpeechTags('(upbeat music) So how would you scale it? [BLANK_AUDIO]'), 'So how would you scale it?');
    assert.equal(stripNonSpeechTags('♪ ♪'), '');
});

test('keeps ordinary parentheses that are not sound tags', () => {
    assert.equal(stripNonSpeechTags('We use Postgres (version 16) in prod.'), 'We use Postgres (version 16) in prod.');
});

test('keeps common interview questions that used to be filtered out', () => {
    const { isLikelyHallucination } = require('../transcriptCleanup');
    for (const question of ['Tell me about yourself.', "What's your experience with React?", 'Why do you want to work here?']) {
        assert.equal(isLikelyHallucination(question), false, question);
    }
});

test('drops known Whisper hallucinations and instant repeats', () => {
    const { isLikelyHallucination, normalizeTranscription } = require('../transcriptCleanup');
    assert.equal(isLikelyHallucination('Thanks for watching.'), true);
    assert.equal(isLikelyHallucination('[BLANK_AUDIO]'), true);
    assert.equal(isLikelyHallucination(''), true);
    const lastText = normalizeTranscription('How would you scale it?');
    assert.equal(isLikelyHallucination('How would you scale it?', { lastText, lastAt: 1000, now: 5000 }), true);
    assert.equal(isLikelyHallucination('How would you scale it?', { lastText, lastAt: 1000, now: 30000 }), false);
});
