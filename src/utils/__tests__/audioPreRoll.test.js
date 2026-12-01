const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { PreRollBuffer } = require('../audioPreRoll');

const chunk = (value, bytes) => Buffer.alloc(bytes, value);

describe('PreRollBuffer', () => {
    test('keeps only the newest maxBytes of audio', () => {
        const buffer = new PreRollBuffer(8);
        buffer.push(chunk(1, 4));
        buffer.push(chunk(2, 4));
        buffer.push(chunk(3, 4));
        const out = buffer.take();
        assert.equal(out.length, 8);
        assert.deepEqual([...out], [2, 2, 2, 2, 3, 3, 3, 3]);
    });

    test('trims a partial chunk while staying sample aligned', () => {
        const buffer = new PreRollBuffer(6);
        buffer.push(chunk(1, 4));
        buffer.push(chunk(2, 4));
        const out = buffer.take();
        assert.equal(out.length, 6);
        assert.equal(out.length % 2, 0);
        assert.deepEqual([...out], [1, 1, 2, 2, 2, 2]);
    });

    test('take empties the buffer and returns less when little audio was heard', () => {
        const buffer = new PreRollBuffer(100);
        buffer.push(chunk(5, 4));
        assert.equal(buffer.take().length, 4);
        assert.equal(buffer.take().length, 0);
    });

    test('copies pushed chunks so later mutation does not corrupt the lead-in', () => {
        const buffer = new PreRollBuffer(4);
        const source = chunk(7, 4);
        buffer.push(source);
        source.fill(0);
        assert.deepEqual([...buffer.take()], [7, 7, 7, 7]);
    });
});
