'use strict';

/**
 * Rolling buffer of the most recent PCM16 audio heard before speech is detected.
 * Voice activity detection only fires after several loud frames, and quiet first
 * words ("So, what is...") often sit below the energy threshold. Seeding each
 * utterance with this buffer keeps the start of the question instead of clipping it.
 * Electron-free so it can be unit tested with node:test.
 */
class PreRollBuffer {
    constructor(maxBytes) {
        // PCM16 samples are 2 bytes; keep the window sample-aligned.
        this.maxBytes = Math.max(0, Math.floor(maxBytes / 2) * 2);
        this.chunks = [];
        this.totalBytes = 0;
    }

    push(chunk) {
        if (this.maxBytes === 0 || !chunk || chunk.length === 0) return;
        this.chunks.push(Buffer.from(chunk));
        this.totalBytes += chunk.length;
        // Drop whole chunks that fall completely outside the window.
        while (this.chunks.length > 1 && this.totalBytes - this.chunks[0].length >= this.maxBytes) {
            this.totalBytes -= this.chunks.shift().length;
        }
    }

    /** Returns the buffered audio (at most maxBytes, newest kept) and empties the buffer. */
    take() {
        const all = Buffer.concat(this.chunks);
        this.clear();
        if (all.length <= this.maxBytes) return all;
        let start = all.length - this.maxBytes;
        if (start % 2 !== 0) start += 1;
        return all.subarray(start);
    }

    clear() {
        this.chunks = [];
        this.totalBytes = 0;
    }
}

module.exports = { PreRollBuffer };
