// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadDeviceLevel, downloadRendition, copyableRenditions, batchReference }
  from '../../../src/download-rendition.js';

const v = (name, codec, width, height, extra = {}) =>
  ({ url: 'https://cdn.example/' + name, codec, quality: Math.min(width, height) + 'p', width, height,
    contentKey: '00112233445566778899aabbccddeeff', ...extra });
// Level 3 ladder of a series with ByteVC2: <=720p ByteVC2, 1080p H.265.
const mixed = [v('1080', 'hevc', 1080, 1920), v('720', 'bytevc2', 720, 1280),
  v('720b', 'bytevc2', 720, 1280), v('480', 'bytevc2', 480, 854)];
// A series without ByteVC2 falls back to H.265 everywhere.
const hevcOnly = [v('h1080', 'hevc', 1080, 1920), v('h720', 'hevc', 720, 1280), v('h480', 'hevc', 480, 854)];
const name = choice => choice.source?.url.split('/').pop();

test('device level follows the output: H.265 asks level 1, everything else level 3', () => {
  assert.equal(downloadDeviceLevel('hevc'), 1);
  for (const mode of ['vvc', 'h264', 'av1', 'original', 'copy']) assert.equal(downloadDeviceLevel(mode), 3);
});

test('VVC copies ByteVC2: the chosen quality when it exists, else the best', () => {
  // ByteVC2 never comes at 1080p, so 1080p + VVC copies 720p.
  for (const quality of ['auto', '1080p']) {
    const choice = downloadRendition(mixed, { mode: 'vvc', quality });
    assert.equal(name(choice), '720');
    assert.equal(choice.copy, true);
    assert.equal(choice.size, null);
  }
  assert.equal(name(downloadRendition(mixed, { mode: 'vvc', quality: '480p' })), '480');
  // Retries rotate among the same rendition's CDN URLs only.
  assert.equal(name(downloadRendition(mixed, { mode: 'vvc', attempt: 1 })), '720b');
  assert.equal(name(downloadRendition(mixed, { mode: 'vvc', attempt: 2 })), '720');
});

test('H.265 (the original codec) copies the chosen H.265 tier; a missing key is never chosen', () => {
  assert.equal(name(downloadRendition(hevcOnly, { mode: 'hevc', quality: '480p' })), 'h480');
  assert.equal(name(downloadRendition(hevcOnly, { mode: 'hevc' })), 'h1080');
  assert.equal(name(downloadRendition(hevcOnly, { mode: 'hevc', quality: '540p' })), 'h1080');
  const keyless = [{ ...hevcOnly[0], keyMissing: true }, ...hevcOnly.slice(1)];
  assert.equal(name(downloadRendition(keyless, { mode: 'hevc' })), 'h720');
  assert.deepEqual(copyableRenditions(mixed, 'h264'), []);
});

test('an episode with nothing to copy is re-encoded at the batch size', () => {
  const reference = { width: 720, height: 1280 };
  const choice = downloadRendition(hevcOnly, { mode: 'vvc', quality: '1080p', reference });
  assert.equal(name(choice), 'h720', 'a source of the batch size needs no scaling');
  assert.equal(choice.copy, false);
  assert.equal(choice.size, null);
  const scaled = downloadRendition([hevcOnly[0]], { mode: 'vvc', reference });
  assert.equal(name(scaled), 'h1080');
  assert.deepEqual(scaled.size, reference);
});

test('without copied episodes, the quality choice and Auto use the player ranking', () => {
  assert.equal(name(downloadRendition(hevcOnly, { mode: 'vvc' })), 'h1080');
  assert.equal(name(downloadRendition(hevcOnly, { mode: 'vvc', quality: '480p' })), 'h480');
  // An absent tier falls back to Auto rather than failing.
  assert.equal(name(downloadRendition(hevcOnly, { mode: 'av1', quality: '540p' })), 'h1080');
  // Player ranking: highest quality first, H.264 before H.265 before ByteVC2.
  assert.equal(name(downloadRendition(mixed, { mode: 'h264' })), '1080');
  const tie = [v('b720', 'bytevc2', 720, 1280), v('x720', 'hevc', 720, 1280)];
  assert.equal(name(downloadRendition(tie, { mode: 'h264' })), 'x720');
});

test('original codec keeps the selected tier', () => {
  const choice = downloadRendition(mixed, { mode: 'original', quality: '480p' });
  assert.equal(name(choice), '480');
  assert.equal(choice.quality, '480p');
});

test('the batch size comes from the first episode that can be copied', async () => {
  const sources = { e1: hevcOnly, e2: null, e3: mixed };
  const calls = [];
  const sourceFor = async member => {
    calls.push(member.vid);
    if (!sources[member.vid]) throw new Error('source failed');
    return { variants: sources[member.vid] };
  };
  const members = [{ vid: 'e1' }, { vid: 'e2' }, { vid: 'e3' }, { vid: 'e4' }];
  assert.deepEqual(await batchReference(members, { mode: 'vvc', sourceFor }), { width: 720, height: 1280 });
  assert.deepEqual(calls, ['e1', 'e2', 'e3']);
  assert.deepEqual(await batchReference(members.slice(2), { mode: 'vvc', quality: '480p', sourceFor }),
    { width: 480, height: 854 });
  assert.deepEqual(await batchReference(members.slice(0, 1), { mode: 'vvc', sourceFor }), null);
  assert.equal(await batchReference(members, { mode: 'h264', sourceFor }), null);
});
