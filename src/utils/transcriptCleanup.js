'use strict';

/**
 * Whisper marks non-speech audio with tags such as "[Music]", "[BLANK_AUDIO]" or
 * "(upbeat music)". Strip them so only the spoken words reach the answer model.
 */
const BRACKET_TAG = /\[[^\]\n]{0,40}\]/g;
const SOUND_WORDS = 'music|applause|laughter|laughs|laughing|noise|silence|inaudible|blank_audio|static|beeping|coughing|sighs|clapping';
const PAREN_SOUND_TAG = new RegExp(`\\((?=[^)\\n]{0,40}\\b(?:${SOUND_WORDS})\\b)[^)\\n]{0,40}\\)`, 'gi');
const MUSIC_NOTES = /[♪♫♬♩]+/g;

function stripNonSpeechTags(text) {
    return (text || '').replace(BRACKET_TAG, ' ').replace(PAREN_SOUND_TAG, ' ').replace(MUSIC_NOTES, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { stripNonSpeechTags };
