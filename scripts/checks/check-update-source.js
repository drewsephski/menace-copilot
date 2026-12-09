'use strict';

const assert = require('node:assert/strict');
const { getUpdateSource } = require('../../src/config/updateSource');
const { getLocalAiBinariesBaseUrl } = require('../../src/config/releaseSource');
const { version } = require('../../package.json');
const source = getUpdateSource(version, 'darwin', 'arm64');
assert.equal(source.feedUrl, `https://update.electronjs.org/drewsephski/menace-copilot/darwin-arm64/${version}`);
assert.equal(source.releasePageUrl, 'https://github.com/drewsephski/menace-copilot/releases/latest');
assert.throws(() => getUpdateSource('../other', 'darwin', 'arm64'));
assert.throws(() => getUpdateSource('1.0.1', 'darwin', 'x64'));
const binariesUrl = getLocalAiBinariesBaseUrl();
// A null source ships an app whose fresh installs can never start a session.
assert.match(String(binariesUrl), /^https:\/\//);
console.log('Update/release source configuration OK');
