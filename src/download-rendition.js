// SPDX-License-Identifier: GPL-3.0-only
// Download-mode source choice for each queued episode (issue #35).
//
// The App's device_level only picks codecs: level 1 returns an all-H.265
// (bytevc1) ladder, levels 2/3 return ByteVC2 at <=720p where the series has
// it, H.265 otherwise, and 1080p is always H.265. So:
//  - H.265 output asks for level 1 (H.265 at every quality, copied);
//  - VVC and every other output ask for level 3 (ByteVC2 is H.266 syntax
//    and is re-muxed to VVC without re-encoding).
// H.265 output is also the "original codec" choice: at level 1 every
// rendition is H.265, so every episode is copied (decrypted and muxed only).
// An episode with a rendition the media core can copy for the selected
// output uses the chosen quality when it can be copied at that quality,
// otherwise its best copyable one (e.g. 1080p + VVC copies 720p ByteVC2,
// since ByteVC2 never comes at 1080p). Other episodes are
// re-encoded; inside one batch they take the copied episodes' resolution so
// the queue's lossless MP4 merge can join them.
import { candidateRenditions, codecId, qualityId, renditionForAttempt, reconcileRendition }
  from './source-options.js';
import { isEncodingMode } from './encoder-tradeoff.js';
import { DEFAULT_DEVICE_LEVEL } from './episode-source-store.js';

export function downloadDeviceLevel(mode) {
  return mode === 'hevc' ? 1 : DEFAULT_DEVICE_LEVEL;
}

// Source codecs whose packets the core keeps for an output (transcoder.c:
// same codec, or ByteVC2 -> VVC).
const COPYABLE = Object.freeze({ h264: ['h264'], hevc: ['hevc'], vvc: ['bytevc2', 'vvc'], av1: ['av1'] });
function sourceCodec(variant) {
  const raw = String(variant?.codec || '').toLowerCase();
  return codecId(raw) || (['vvc', 'vvc1', 'h266'].includes(raw) ? 'vvc'
    : ['av1', 'av01'].includes(raw) ? 'av1' : '');
}
const usable = variant => Boolean(variant?.url) && !variant.keyMissing;

/** Copyable renditions for an output, best first (the player's ranking). */
export function copyableRenditions(variants, mode) {
  const codecs = COPYABLE[mode] || [];
  return candidateRenditions((variants || []).filter(v => usable(v) && codecs.includes(sourceCodec(v))));
}

// The chosen tier when the pool has it, else the whole pool (best first).
const atQuality = (pool, quality) => {
  if (!quality || quality === 'auto') return pool;
  const exact = pool.filter(v => qualityId(v) === quality);
  return exact.length ? exact : pool;
};
const sameRendition = (a, b) => qualityId(a) === qualityId(b) && sourceCodec(a) === sourceCodec(b);
const sizeOf = variant => Number(variant?.width) > 0 && Number(variant?.height) > 0
  ? { width: Number(variant.width), height: Number(variant.height) } : null;
const sameSize = (variant, size) => Number(variant?.width) === size.width &&
  Number(variant?.height) === size.height;
// Retries walk the CDN URLs of the one chosen rendition.
const pick = (pool, attempt) => {
  const group = pool.filter(v => sameRendition(v, pool[0]));
  return group[Math.max(0, attempt) % group.length];
};

/**
 * The rendition one download job uses.
 * reference: { width, height } of the batch's copied episodes, or null.
 * Returns { source, copy, size, quality, codec }: size is the picture size
 * to encode (null keeps the source's); quality/codec are what the job shows.
 */
export function downloadRendition(variants, { mode, quality = 'auto', codec = 'auto', attempt = 0,
  reference = null } = {}) {
  if (!isEncodingMode(mode)) {
    // Original codec: the selected tier, as before.
    const effective = reconcileRendition(variants, { quality, codec });
    return { source: renditionForAttempt(variants, effective, attempt), copy: false, size: null,
      quality: effective.quality, codec: effective.codec };
  }
  const copyable = copyableRenditions(variants, mode);
  if (copyable.length) {
    const source = pick(atQuality(copyable, quality), attempt);
    return { source, copy: true, size: null, quality, codec: 'auto' };
  }
  const pool = (variants || []).filter(usable);
  let ranked;
  if (reference) {
    // Prefer a source that already has the batch's size (no scaling).
    const exact = pool.filter(v => sameSize(v, reference));
    ranked = candidateRenditions(exact.length ? exact : pool);
  } else {
    const effective = reconcileRendition(pool, { quality, codec: 'auto' });
    ranked = candidateRenditions(pool, { quality: effective.quality, codec: 'auto' });
  }
  if (!ranked.length) return { source: null, copy: false, size: null, quality, codec: 'auto' };
  const source = pick(ranked, attempt);
  const size = reference && !sameSize(source, reference) ? reference : null;
  return { source, copy: false, size, quality, codec: 'auto' };
}

/**
 * Resolution the re-encoded episodes of a batch should match: that of the
 * rendition copied from the first episode (in queue order) that has one. Episodes whose source fails to load are skipped.
 */
export async function batchReference(members, { mode, quality = 'auto', sourceFor, signal }) {
  if (!['hevc', 'vvc'].includes(mode)) return null;
  for (const member of members) {
    if (signal?.aborted) return null;
    let variants;
    try { variants = (await sourceFor(member, signal))?.variants; } catch { continue; }
    const best = atQuality(copyableRenditions(variants, mode), quality)[0];
    const size = sizeOf(best);
    if (size) return size;
  }
  return null;
}
