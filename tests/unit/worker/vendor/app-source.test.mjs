// SPDX-License-Identifier: GPL-3.0-only
// Independent test vectors from N3urda/hongguoTV (GPL-3.0-only):
// kotlin-tv/core/src/test/resources/signing-v5-{f13,carrier}.json
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import source from '../../../../worker/vendor/app-source.js';
import f13 from '../../../fixtures/signing-v5-f13.json' with { type: 'json' };
import carriers from '../../../fixtures/signing-v5-carrier.json' with { type: 'json' };

test('v5 Medusa F13 matches all 32 independent SDK digest fixtures', () => {
  assert.equal(f13.length, 32);
  for (const [index, fixture] of f13.entries()) {
    const timestamp = Buffer.alloc(4);
    timestamp.writeUInt32LE(fixture.ts);
    const digest = source.hashF13(Buffer.from(fixture.query, 'hex'),
      Buffer.from(fixture.body, 'hex'), timestamp, fixture.ts, true);
    assert.equal(digest.length, 20);
    assert.equal(digest.subarray(0, 16).toString('hex'), fixture.digest,
      'F13 timestamp class ' + index);
    assert.equal(digest[16] & 0x24, 0x24);
  }
});

test('v5 Medusa carrier matches independent timestamp-variant fixtures', () => {
  assert.equal(carriers.length, 4);
  for (const [index, fixture] of carriers.entries()) {
    const carrier = new source.AesV3(Buffer.from(fixture.key, 'hex'), fixture.ts, true)
      .encrypt(Buffer.from(fixture.source, 'hex'), Buffer.from(fixture.iv, 'hex'));
    assert.equal(carrier.toString('hex'), fixture.encrypted, 'carrier variant ' + index);
  }
});

test('v5 player signs the final gzip body and registered identity with the minimal official player header set', () => {
  const identity = { device_id: '1234567890123456', iid: '2345678901234567',
    cdid: '0c6c7f17-b3b7-4d3b-bf66-5cb2b1d400d5' };
  for (const level of [1, 2, 3]) {
    const payload = JSON.stringify({
      biz_param: { device_level: level, need_all_video_definition: true },
      mixed_video_id_map: { '1004': ['7703906910138813464'] }, dr_scene: 'player',
    });
    const signed = source.playbackRequest(payload, identity, source.VIDEO_HOSTS[level % 2]);
    const url = new URL(signed.url);
    assert.equal(url.origin, source.VIDEO_HOSTS[level % 2]);
    assert.equal(url.pathname, '/novel/player/multi_video_model/v1/');
    assert.equal(url.searchParams.get('device_id'), identity.device_id);
    assert.equal(url.searchParams.get('iid'), identity.iid);
    assert.equal(url.searchParams.get('cdid'), identity.cdid);
    assert.equal(url.searchParams.get('ts'), null);
    assert.equal(signed.method, 'POST');
    assert.equal(JSON.parse(gunzipSync(signed.body)).biz_param.device_level, level);
    assert.equal(signed.headers['x-ss-stub'],
      crypto.createHash('md5').update(signed.body).digest('hex').toUpperCase());
    assert.equal(source.v5Branch(url.search.slice(1), signed.body,
      Number(signed.headers['x-khronos'])), 12);
    assert.ok(signed.headers['x-helios']);
    assert.ok(signed.headers['x-medusa']);
    // The official-app player POST (mobile v5) carries only Khronos/Helios/Medusa
    // plus the body SS-STUB; the TTNet Argus/Ladon/Gorgon/Dt headers are not sent.
    for (const name of ['x-argus', 'x-ladon', 'x-gorgon', 'x-tt-dt', 'x-ss-req-ticket'])
      assert.equal(signed.headers[name], undefined, name);
  }
});

const identity = { device_id: '1234567890123456', iid: '2345678901234567',
  cdid: '0c6c7f17-b3b7-4d3b-bf66-5cb2b1d400d5' };
const VID = '7703906910138813464';

test('v5 player hosts are the primary and backup official hosts; others are refused', () => {
  assert.deepEqual(source.VIDEO_HOSTS, ['https://api5-normal-sinfonlinea.fqnovel.com',
    'https://api5-normal-sinfonlineb.fqnovel.com']);
  assert.throws(() => source.playbackRequest('{}', identity, 'https://example.com'), TypeError);
});

test('video_tab recovery is a bodyless v5 GET signed over an empty-body digest', () => {
  const signed = source.videoTabRequest(VID, identity, 3);
  const url = new URL(signed.url);
  assert.equal(signed.method, 'GET');
  assert.equal(signed.body, null);
  assert.equal(url.origin, 'https://api5-normal-sinfonlineb.fqnovel.com');
  assert.equal(url.pathname, '/reading/bookapi/video_tab/multi_video_model/v1/');
  for (const [key, value] of Object.entries({ video_id: VID, video_id_type: '0', device_level: '3',
    need_all_video_definition: '1', video_platform: '1024', device_id: identity.device_id,
    iid: identity.iid, cdid: identity.cdid })) assert.equal(url.searchParams.get(key), value, key);
  // _rticket is the final signed field, so branch selection covers every parameter.
  assert.equal([...url.searchParams.keys()].pop(), '_rticket');
  const khronos = Number(signed.headers['x-khronos']);
  assert.equal(source.v5Branch(url.search.slice(1), Buffer.alloc(0), khronos), 12);
  assert.ok(signed.headers['x-helios'] && signed.headers['x-medusa']);
  for (const name of ['x-ss-stub', 'Content-Type', 'Content-Encoding', 'x-ss-req-ticket', 'x-argus', 'x-ladon', 'x-gorgon'])
    assert.equal(signed.headers[name], undefined, name);
});

// --- Full episode directory recovery (hongguoTV 615b0c5). ---
const SERIES = '7704261228037671998';
const directoryBody = (ids) => ({ code: 0, message: 'SUCCESS',
  data: { item_data_list: ids.map(id => ({ item_id: id })) } });

test('directory request is a bodyless v5 GET over book_id with the minimal header set', () => {
  const signed = source.directoryRequest(SERIES, identity, source.VIDEO_HOSTS[0]);
  const url = new URL(signed.url);
  assert.equal(signed.method, 'GET');
  assert.equal(signed.body, null);
  assert.equal(url.origin, source.VIDEO_HOSTS[0]);
  assert.equal(url.pathname, '/reading/bookapi/directory/all_items/v/');
  assert.equal(url.searchParams.get('book_id'), SERIES);
  assert.equal(url.searchParams.get('need_version'), 'true');
  for (const key of ['device_id', 'iid', 'cdid']) assert.equal(url.searchParams.get(key), identity[key]);
  assert.equal([...url.searchParams.keys()].pop(), '_rticket');
  // Signed by the mobile-v5 player signer (same envelope the live directory accepts).
  assert.ok(signed.headers['x-khronos'] && signed.headers['x-helios'] && signed.headers['x-medusa']);
  for (const name of ['x-ss-stub', 'Content-Type', 'Content-Encoding', 'x-argus', 'x-ladon', 'x-gorgon'])
    assert.equal(signed.headers[name], undefined, name);
  assert.throws(() => source.directoryRequest(SERIES, identity, 'https://example.com'), TypeError);
});

test('directory parsing keeps upstream order and rejects obfuscated or incomplete lists', () => {
  const ids = ['7704261238552792088', '7704261238661860376', '7704261238791867416'];
  assert.deepEqual(source.parseDirectory(directoryBody(ids), 3), ids);
  assert.deepEqual(source.parseDirectory(directoryBody([...ids].reverse()), 3), [...ids].reverse());
  // Fewer IDs than the website's episode_cnt means the directory is still truncated.
  assert.throws(() => source.parseDirectory(directoryBody(ids), 4), e => e.code === 'INVALID_DIRECTORY');
  // Obfuscated v1_ preview IDs are not a usable numeric directory.
  assert.throws(() => source.parseDirectory(directoryBody(['v1_abc', 'v1_def']), 0), e => e.code === 'INVALID_DIRECTORY');
  assert.throws(() => source.parseDirectory(directoryBody(['111', '111']), 0), e => e.code === 'INVALID_DIRECTORY');
  assert.throws(() => source.parseDirectory({ code: 0, data: {} }, 0), e => e.code === 'MISSING_DIRECTORY');
  assert.throws(() => source.parseDirectory({ code: 5, data: { item_data_list: [] } }, 0), e => e.code === 'BUSINESS_REJECTED');
});

test('episode directory falls back to the backup host and returns the full ordered list', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => String(7704261238552792088n + BigInt(i)));
  await withFetch((i, u) => {
    assert.equal(u.pathname, '/reading/bookapi/directory/all_items/v/');
    return i === 0 ? emptyOk() : json(directoryBody(ids));
  }, async calls => {
    const result = await source.fetchEpisodeDirectory(SERIES, { identity, expectedCount: 12 });
    assert.deepEqual(result, ids);
    assert.deepEqual(calls.map(c => c.host), source.VIDEO_HOSTS.map(h => new URL(h).hostname));
    for (const call of calls) for (const key of ['device_id', 'iid', 'cdid'])
      assert.equal(call.query.get(key), identity[key]);
  });
});

// --- Mocked transport: recovery ordering and boundaries (no network). ---
function model(vid) {
  return { code: 0, data: { [vid]: { video_model: JSON.stringify({ video_list: { v1: {
    codec_type: 'h264', vwidth: 1080, vheight: 1920, encrypt: false,
    main_url: 'https://v1.qznovelvod.com/sample.mp4' } } }) } } };
}
async function withFetch(handler, run) {
  const native = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ host: u.hostname, path: u.pathname, method: init.method || 'GET', headers: init.headers,
      body: init.body, query: u.searchParams });
    return handler(calls.length - 1, u, init);
  };
  try { return await run(calls); } finally { globalThis.fetch = native; }
}
const emptyOk = (headers) => new Response('', { status: 200, headers });
const json = (value) => new Response(JSON.stringify(value), { status: 200 });

test('empty primary and backup POSTs recover through signed video_tab with the same identity', async () => {
  await withFetch((i) => i < 2 ? emptyOk() : json(model(VID)), async calls => {
    const result = await source.fetchAppPlayUrl(VID, { identity });
    assert.equal(result.url, 'https://v1.qznovelvod.com/sample.mp4');
    assert.deepEqual(calls.map(c => `${c.method} ${c.host}`), [
      'POST api5-normal-sinfonlinea.fqnovel.com', 'POST api5-normal-sinfonlineb.fqnovel.com',
      'GET api5-normal-sinfonlineb.fqnovel.com']);
    assert.equal(calls[2].path, '/reading/bookapi/video_tab/multi_video_model/v1/');
    assert.equal(calls[2].body, undefined);
    assert.equal(calls[2].query.get('video_id'), VID);
    for (const call of calls) for (const key of ['device_id', 'iid', 'cdid'])
      assert.equal(call.query.get(key), identity[key]);
    // Every request is signed on its own; nothing is replayed.
    assert.equal(new Set(calls.map(c => c.headers['x-medusa'])).size, 3);
    assert.equal(calls[1].headers['x-ss-stub'], crypto.createHash('md5').update(calls[1].body).digest('hex').toUpperCase());
  });
});

test('a non-empty primary response does not touch the backup host or video_tab', async () => {
  await withFetch(() => json(model(VID)), async calls => {
    await source.fetchAppPlayUrl(VID, { identity });
    assert.equal(calls.length, 1);
  });
});

test('backup host success stops before video_tab', async () => {
  await withFetch((i) => i === 0 ? emptyOk() : json(model(VID)), async calls => {
    await source.fetchAppPlayUrl(VID, { identity });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].host, 'api5-normal-sinfonlineb.fqnovel.com');
  });
});

test('video_tab must return the exact requested episode', async () => {
  await withFetch((i) => i < 2 ? emptyOk() : json(model('7000000000000000001')), async calls => {
    await assert.rejects(source.fetchAppPlayUrl(VID, { identity }), e => e.code === 'MISSING_MODEL');
    assert.equal(calls.length, 3);
  });
});

test('Retry-After on an empty body ends recovery and exposes the backoff', async () => {
  await withFetch(() => emptyOk({ 'Retry-After': '7' }), async calls => {
    await assert.rejects(source.fetchAppPlayUrl(VID, { identity }),
      e => e.code === 'EMPTY_RESPONSE' && e.retryAfterMs === 7000 && e.emptyResponseCount === 1);
    assert.equal(calls.length, 1);
  });
});

test('three empty bodies report the bounded empty count; refusals are not retried', async () => {
  await withFetch(() => emptyOk(), async calls => {
    await assert.rejects(source.fetchAppPlayUrl(VID, { identity }),
      e => e.code === 'EMPTY_RESPONSE' && e.emptyResponseCount === 3 && e.upstreamStatus === 200);
    assert.equal(calls.length, 3);
  });
  for (const status of [403, 429]) await withFetch(() => new Response('', { status }), async calls => {
    await assert.rejects(source.fetchAppPlayUrl(VID, { identity }), e => e.status === status);
    assert.equal(calls.length, 1, String(status));
  });
});

test('cancellation during recovery stops before the next signed request', async () => {
  const controller = new AbortController();
  await withFetch((i) => { if (i === 1) controller.abort(); return emptyOk(); }, async calls => {
    await assert.rejects(source.fetchAppPlayUrl(VID, { identity, signal: controller.signal }),
      e => e.code === 'ERR_CANCELED');
    assert.equal(calls.length, 2);
  });
});

test('every rendition is passed through: unknown codec, sizeless ByteVC2 and missing keys', async () => {
  const body = { code: 0, data: { [VID]: { video_model: JSON.stringify({ video_list: {
    a: { codec_type: 'h264', vwidth: 720, vheight: 1280, encrypt: false, main_url: 'https://v1.qznovelvod.com/a.mp4' },
    b: { codec_type: 'vp9', definition: '480p', encrypt: false, main_url: 'https://v1.qznovelvod.com/b.mp4' },
    c: { codec_type: 'bytevc2', definition: '720p', encrypt: false, main_url: 'https://v1.qznovelvod.com/c.mp4' },
    d: { codec_type: 'hevc', definition: '1080p', main_url: 'https://v1.qznovelvod.com/d.mp4' },
  } }) } } };
  await withFetch(() => json(body), async () => {
    const { variants } = await source.fetchAppPlayUrl(VID, { identity });
    const byName = Object.fromEntries(variants.map(v => [v.url.split('/').pop(), v]));
    assert.deepEqual(Object.keys(byName).sort(), ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4']);
    assert.equal(byName['b.mp4'].codec, 'vp9');
    assert.equal(byName['c.mp4'].width, undefined);
    assert.equal(byName['a.mp4'].width, 720);
    // No key and no explicit "clear" flag on an inline row: kept, but flagged.
    assert.equal(byName['d.mp4'].keyMissing, true);
    assert.equal(byName['d.mp4'].contentKey, null);
    assert.equal(byName['a.mp4'].keyMissing, undefined);
  });
});

test('an inline row without a key is completed from fallback_api when it is the same episode', async () => {
  const inline = { code: 0, data: { [VID]: { video_model: JSON.stringify({ video_id: 'v', video_duration: 10,
    fallback_api: 'https://vod.fqnovel.com/fallback?x=1',
    video_list: { d: { codec_type: 'hevc', definition: '1080p', main_url: 'https://v1.qznovelvod.com/d.mp4' } } }) } } };
  const fallback = { code: 0, video_info: { code: 0, data: { video_id: 'v', video_duration: 10, video_list: {
    e: { codec_type: 'hevc', definition: '1080p', encrypt: false, main_url: 'https://v1.qznovelvod.com/e.mp4' } } } } };
  await withFetch(i => json(i === 0 ? inline : fallback), async calls => {
    const { variants } = await source.fetchAppPlayUrl(VID, { identity });
    assert.equal(calls.length, 2);
    assert.deepEqual(variants.map(v => [v.url.split('/').pop(), Boolean(v.keyMissing)]), [['e.mp4', false]]);
  });
  // A mismatching fallback is ignored; the flagged inline row is still returned.
  const other = { code: 0, video_info: { code: 0, data: { ...fallback.video_info.data, video_id: 'other' } } };
  await withFetch(i => json(i === 0 ? inline : other), async () => {
    const { variants } = await source.fetchAppPlayUrl(VID, { identity });
    assert.deepEqual(variants.map(v => [v.url.split('/').pop(), v.keyMissing]), [['d.mp4', true]]);
  });
});

test('renditions sort by quality_type, then encoded size, then bitrate; labels come from the encoded size', async () => {
  const row = (name, fields, meta) => ({ codec_type: 'bytevc2', encrypt: false,
    main_url: `https://v1.qznovelvod.com/${name}.mp4`, ...fields, video_meta: meta });
  const body = { code: 0, data: { [VID]: { video_model: JSON.stringify({ video_id: 'v', video_duration: 50, video_list: {
    // Listed worst-first on purpose; the server's own order must not matter.
    low: row('low', { definition: '360p', quality_type: 40 }, { vwidth: 640, vheight: 360, bitrate: 200000 }),
    real720: row('real720', { definition: '720p', quality_type: 10 }, { vwidth: 1280, vheight: 720, bitrate: 900000 }),
    // Same quality_type: the larger frame wins, then the higher bitrate.
    tie_small: row('tie_small', { definition: '540p', quality_type: 20 }, { vwidth: 960, vheight: 540, bitrate: 900000 }),
    tie_big_slow: row('tie_big_slow', { definition: '540p', quality_type: 20 }, { vwidth: 1024, vheight: 576, bitrate: 500000 }),
    tie_big_fast: row('tie_big_fast', { definition: '540p', quality_type: 20 }, { vwidth: 1024, vheight: 576, real_bitrate: 700000 }),
    // Inflated: claims 1080p and the best tier, but is encoded at 1280x720.
    inflated: row('inflated', { definition: '1080p', quality_type: 1 }, { vwidth: 1280, vheight: 720, bitrate: 1199790 }),
    // No size: keeps the server label.
    sizeless: row('sizeless', { definition: '480p', quality_type: 30 }, {}),
  } }) } } };
  await withFetch(() => json(body), async () => {
    const { variants } = await source.fetchAppPlayUrl(VID, { identity });
    assert.deepEqual(variants.map(v => [v.url.split('/').pop(), v.quality]), [
      ['inflated.mp4', '720p'], ['real720.mp4', '720p'],
      ['tie_big_fast.mp4', '576p'], ['tie_big_slow.mp4', '576p'], ['tie_small.mp4', '540p'],
      ['sizeless.mp4', '480p'], ['low.mp4', '360p']]);
    // Rows sharing codec and encoded size are numbered best-first and keep
    // their bitrate and the server's claim so the page can tell them apart.
    const fields = Object.fromEntries(variants.map(v => [v.url.split('/').pop(),
      [v.tier, v.bitrate, v.declared]]));
    assert.deepEqual(fields['inflated.mp4'], [1, 1199790, '1080p']);
    assert.deepEqual(fields['real720.mp4'], [2, 900000, undefined]);
    assert.deepEqual(fields['tie_big_fast.mp4'], [1, 700000, '540p']);
    assert.deepEqual(fields['tie_big_slow.mp4'], [2, 500000, '540p']);
    assert.deepEqual(fields['tie_small.mp4'], [undefined, 900000, undefined]);
    assert.deepEqual(fields['low.mp4'], [undefined, 200000, undefined]);
  });
});
