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
