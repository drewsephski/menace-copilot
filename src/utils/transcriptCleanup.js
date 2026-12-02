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

/**
 * Lines Whisper invents on silence, music or UI noise. Only phrases that are not plausible
 * questions belong here: real interview questions such as "Tell me about yourself" must pass.
 */
const WHISPER_HALLUCINATION_PATTERNS = [
    /^thanks for watching\.?$/i,
    /^thank you for watching\.?$/i,
    /^thank you\.?$/i,
    /^thanks\.?$/i,
    /^please subscribe\.?$/i,
    /^subscribe to (my|the) channel\.?$/i,
    /^like and subscribe\.?$/i,
    /^\[?\s*(music|applause|silence|blank_audio|inaudible)\s*\]?$/i,
    /^(you|the end|goodbye|bye)\.?$/i,
    /^\.+$/,
];

const REPEAT_WINDOW_MS = 15000;

function normalizeTranscription(text) {
    return (text || '').trim().toLowerCase().replace(/[“”]/g, '"').replace(/\s+/g, ' ');
}

/**
 * True when a transcription should be dropped: empty, a known Whisper hallucination, or an
 * instant repeat of the last accepted line (Whisper loops).
 */
function isLikelyHallucination(text, { lastText = '', lastAt = 0, now = Date.now() } = {}) {
    const normalized = normalizeTranscription(text);
    if (!normalized || normalized.length < 3) return true;
    if (WHISPER_HALLUCINATION_PATTERNS.some(pattern => pattern.test(normalized))) return true;
    return normalized === lastText && now - lastAt < REPEAT_WINDOW_MS;
}

module.exports = { stripNonSpeechTags, normalizeTranscription, isLikelyHallucination };
