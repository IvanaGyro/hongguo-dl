// Player rendition selection uses actual metadata returned by /api/source.
// In particular the 60-episode Nova source exposes 1080p HEVC and several
// lower-resolution ByteVC2 variants; do not infer audio/subtitle/bitrate tracks.
export function codecId(value) {
  const v = String(value || '').toLowerCase();
  if (['h264', 'avc', 'avc1'].includes(v)) return 'h264';
  if (['h265', 'hevc', 'hvc1', 'hev1', 'bytevc1'].includes(v)) return 'hevc';
  if (['bytevc2', 'bvc2'].includes(v)) return 'bytevc2';
  return '';
}
// Number App rows that share a codec and encoded size (e.g. a "1080p" row
// encoded at 720p next to the real 720p one), best first: server tier
// (quality_type), then bitrate. Each URL of a row carries the Worker's `row`
// key; a row alone in its group, or a Worker without row keys, gets none.
export function numberSameSizeRows(variants) {
  const rows = new Map();
  for (const [index, variant] of (variants || []).entries()) {
    if (variant?.row == null) continue;
    const row = rows.get(variant.row) || { index, variant, members: [] };
    row.members.push(variant);
    rows.set(variant.row, row);
  }
  const groups = new Map();
  for (const row of rows.values()) {
    const group = (codecId(row.variant.codec) || String(row.variant.codec)) + ':' + baseQualityId(row.variant);
    groups.set(group, [...(groups.get(group) || []), row]);
  }
  const tiers = new Map();
  const rank = value => Number.isFinite(Number(value)) && value !== null ? Number(value) : Infinity;
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort((a, b) => (rank(a.variant.qualityType) - rank(b.variant.qualityType) || 0) ||
      (Number(b.variant.bitrate) || 0) - (Number(a.variant.bitrate) || 0) || a.index - b.index)
      .forEach((row, i) => tiers.set(row.variant.row, i + 1));
  }
  return (variants || []).map(variant => {
    const { tier, ...rest } = variant || {};
    return tiers.has(variant?.row) ? { ...rest, tier: tiers.get(variant.row) } : rest;
  });
}
// numberSameSizeRows() sets `tier` on same-size rows. The second and later keep a "#n" suffix so they stay
// separate choices; parseInt() of the id is still the height.
export function qualityId(variant) {
  const base = baseQualityId(variant);
  const tier = Number(variant?.tier);
  return base && Number.isInteger(tier) && tier > 1 ? base + '#' + tier : base;
}
export const qualityHeight = quality => Number.parseInt(quality, 10) || 0;
export const baseQuality = quality => String(quality || '').replace(/#\d+$/, '');
function baseQualityId(variant) {
  const q = String(variant?.quality || '').toLowerCase();
  const match = /(\d{3,4})p/.exec(q);
  const dimension = Math.min(Number(variant?.width), Number(variant?.height));
  // Some upstream 720p requests return a 1920x1080 rendition mislabelled 720p.
  // Allow small tier/dimension differences (e.g. 540p is commonly 1024x576).
  if (match) {
    const labelled = Number(match[1]);
    if (Number.isFinite(dimension) && dimension >= 200 &&
        Math.abs(dimension - labelled) >= 180) return Math.round(dimension) + 'p';
    return match[1] + 'p';
  }
  return Number.isFinite(dimension) && dimension >= 200
    ? Math.round(dimension) + 'p' : '';
}
export function availableRenditions(variants) {
  const codecs = new Set(), qualities = new Set();
  for (const variant of variants || []) {
    const codec = codecId(variant.codec);
    const quality = qualityId(variant);
    if (codec) codecs.add(codec);
    if (quality) qualities.add(quality);
  }
  return {
    codecs: [...codecs],
    qualities: [...qualities].sort((a, b) => parseInt(b, 10) - parseInt(a, 10))
  };
}
export function candidateRenditions(variants, { quality = 'auto', codec = 'auto' } = {}) {
  if (!Array.isArray(variants) || !variants.length) return [];
  let candidates = variants.filter(v => codec === 'auto' || codecId(v.codec) === codec);
  if (quality !== 'auto') {
    const exact = candidates.filter(v => qualityId(v) === quality);
    // Unknown-quality public URLs remain allowed, but a known wrong tier is not.
    candidates = exact.length ? exact : candidates.filter(v => !qualityId(v));
  }
  return candidates.sort((a, b) =>
    (qualityHeight(qualityId(b)) - qualityHeight(qualityId(a))) ||
    ((Number(a.tier) || 0) - (Number(b.tier) || 0)) ||
    (['h264', 'hevc', 'bytevc2'].indexOf(codecId(a.codec)) -
     ['h264', 'hevc', 'bytevc2'].indexOf(codecId(b.codec))));
}
export function renditionForAttempt(variants, preferences = {}, attempt = 0) {
  const candidates = candidateRenditions(variants, preferences);
  return candidates.length ? candidates[Math.max(0, attempt) % candidates.length] : null;
}
export function chooseRendition(variants, preferences = {}) {
  return renditionForAttempt(variants, preferences);
}


// A quality tier does not imply a codec. For example Nova episode 30 has
// encrypted HEVC at 1080p, but encrypted ByteVC2/VVC at 720p and below.
export function codecsAtQuality(variants, quality = 'auto') {
  return availableRenditions((variants || []).filter(v =>
    quality === 'auto' || qualityId(v) === quality)).codecs;
}

// Preliminary probes only: the actual encrypted track's hvcC must still be
// parsed with bounded Range requests before creating a SourceBuffer.
const HEVC_MSE_PROBES = [
  'video/mp4; codecs="hvc1.1.6.L120.90, mp4a.40.2"',
  'video/mp4; codecs="hev1.1.6.L120.90, mp4a.40.2"',
  // Observed in a real 1080p Main 8-bit hvcC; level is not the resolution.
  'video/mp4; codecs="hvc1.1.6.L186, mp4a.40.2"',
  'video/mp4; codecs="hev1.1.6.L186, mp4a.40.2"',
  'video/mp4; codecs="hvc1.1.6.L93, mp4a.40.2"',
  'video/mp4; codecs="hev1.1.6.L93, mp4a.40.2"',
  'video/mp4; codecs="hvc1.2.4.L120.90, mp4a.40.2"',
  'video/mp4; codecs="hev1.2.4.L120.90, mp4a.40.2"'
];
export function browserCanPlayVariant(variant, canPlayType, canTranscodeBvc2 = false,
  isMseTypeSupported = null) {
  const codec = codecId(variant?.codec);
  // ByteVC2 is not interchangeable with ISO VVC. A native vvc1 capability
  // says nothing about this proprietary bitstream.
  // The Worker passes every rendition through; one whose decryption key the App
  // API omitted cannot be played, and an unrecognised named codec has no decoder.
  if (variant?.keyMissing) return false;
  if (codec === 'bytevc2') return !!canTranscodeBvc2;
  if (!codec) return !variant?.contentKey && ['', 'unknown'].includes(String(variant?.codec || '').toLowerCase());
  const codecs = {
    h264: 'video/mp4; codecs="avc1.42E01E"',
    hevc: 'video/mp4; codecs="hvc1"',
    bytevc2: 'video/mp4; codecs="vvc1"'
  };
  if (canPlayType?.(codecs[codec])) return true;
  if (codec !== 'hevc') return false;
  // Some browsers reject bare hvc1 via canPlayType but accept a complete
  // Main/Main10 MIME via MSE. Only encrypted renditions can use the remux
  // path; a support declaration does not prove that a frame can be decoded.
  return HEVC_MSE_PROBES.some(mime => Boolean(canPlayType?.(mime)) ||
    Boolean(variant?.contentKey && isMseTypeSupported?.(mime)));
}

// Player menus and Auto use the same supported pool. Download menus must keep
// using the unfiltered metadata because output conversion is independent.
export function playableVariants(variants, canPlayType, canTranscodeBvc2 = false, isMseTypeSupported = null) {
  return (variants || []).filter(variant => browserCanPlayVariant(variant,
    canPlayType, canTranscodeBvc2, isMseTypeSupported));
}

// Preserve an explicitly selected, advertised quality tier, even when its
// only codec is unsupported (e.g. 720p encrypted ByteVC2). Do not silently
// switch to another resolution; the UI must report the unavailable codec.
// A fallback remains possible only when the requested tier does not exist.
export function playbackRendition(variants, preferences = {}, canPlayType, attempt = 0,
  canTranscodeBvc2 = false, isMseTypeSupported = null) {
  const requestedQuality = preferences.quality || 'auto';
  const requestedCodec = preferences.codec || 'auto';
  const playable = source => browserCanPlayVariant(source, canPlayType,
    canTranscodeBvc2, isMseTypeSupported);
  const exact = candidateRenditions(variants, { quality: requestedQuality, codec: requestedCodec })
    .filter(playable);
  if (exact.length) return { source: exact[Math.max(0, attempt) % exact.length], fallback: false };
  if (requestedQuality === 'auto' || requestedCodec !== 'auto' ||
      (variants || []).some(variant => qualityId(variant) === requestedQuality))
    return { source: null, fallback: false };
  const requestedHeight = parseInt(requestedQuality, 10);
  const alternatives = candidateRenditions(variants, { quality: 'auto', codec: 'auto' })
    .filter(playable)
    .sort((a, b) => {
      const aHeight = parseInt(qualityId(a), 10) || 9999;
      const bHeight = parseInt(qualityId(b), 10) || 9999;
      const delta = Math.abs(aHeight - requestedHeight) - Math.abs(bHeight - requestedHeight);
      return delta || bHeight - aHeight;
    });
  return alternatives.length
    ? { source: alternatives[Math.max(0, attempt) % alternatives.length], fallback: true }
    : { source: null, fallback: false };
}


// Worker source responses are always unfiltered; the browser owns the quality
// and codec decisions. The App/Web race still avoids the legacy serial probe.
// A late second channel can insert higher-quality variants before the first
// source in sorting order. Retry an untried URL, not an index in a new list.
export function untriedPlaybackRendition(variants, preferences, canPlayType,
  triedUrls, canTranscodeBvc2 = false, isMseTypeSupported = null) {
  const candidates = (variants || []).filter(variant =>
    variant?.url && !triedUrls?.has(variant.url));
  if (!candidates.length) return null;
  return playbackRendition(candidates, preferences, canPlayType, 0,
    canTranscodeBvc2, isMseTypeSupported);
}

// One option per advertised quality/codec pair; duplicate CDN URLs are not
// separate choices. Codec labels are useful only for ambiguous quality tiers.
// Same-size rows of one codec (Worker `tier`) are separate options labelled
// by bitrate, or by the tier the server claimed when no bitrate is known.
export function renditionOptions(variants = []) {
  const names = { h264: 'H.264', hevc: 'HEVC', bytevc2: 'ByteVC2' };
  const pairs = new Map();
  for (const variant of variants) {
    const quality = qualityId(variant), codec = codecId(variant.codec) || 'auto';
    if (!quality) continue;
    const value = renditionValue(quality, codec);
    if (!pairs.has(value)) pairs.set(value, { value, quality, codec, tier: Number(variant.tier) || 0,
      bitrate: Number(variant.bitrate) || 0, declared: variant.declared || '' });
  }
  const all = [...pairs.values()];
  const order = ['h264', 'hevc', 'bytevc2', 'auto'];
  return all.sort((a, b) =>
    qualityHeight(b.quality) - qualityHeight(a.quality) ||
    order.indexOf(a.codec) - order.indexOf(b.codec) || a.tier - b.tier)
    .map(({ value, quality, codec, tier, bitrate, declared }) => {
      const base = baseQuality(quality);
      const codecs = new Set(all.filter(item => baseQuality(item.quality) === base).map(item => item.codec));
      const details = [codecs.size > 1 && (names[codec] || '自動'),
        tier && (bitrate ? (bitrate / 1e6).toFixed(bitrate >= 1e7 ? 0 : 1) + ' Mbps'
          : declared ? '標示 ' + declared : '#' + tier)].filter(Boolean);
      return { value, quality, codec, label: base + (details.length ? '（' + details.join(' · ') + '）' : '') };
    });
}
export function renditionValue(quality = 'auto', codec = 'auto') {
  return quality === 'auto' && codec === 'auto' ? 'auto' : quality + '|' + codec;
}
export function parseRenditionValue(value = 'auto') {
  const [quality, codec = 'auto'] = String(value || 'auto').split('|');
  return { quality, codec };
}
// Keep the exact pair when a late channel adds another codec. Across episodes,
// retain the quality and use the first available codec if the old one vanished.
export function matchingRenditionValue(options, selection = {}) {
  const exact = renditionValue(selection.quality, selection.codec);
  return options.find(option => option.value === exact)?.value ||
    options.find(option => option.quality === selection.quality)?.value ||
    // Another episode may number its same-size rows differently.
    (selection.quality !== baseQuality(selection.quality) &&
      options.find(option => option.quality === baseQuality(selection.quality))?.value) || null;
}

// Episode changes carry a quality, not an old codec constraint. Within an
// episode keep an explicit pair when available; absent quality means Auto.
export function reconcileRendition(variants, { quality = 'auto', codec = 'auto' } = {}) {
  if (quality === 'auto') return { quality: 'auto', codec: 'auto' };
  const options = renditionOptions(variants);
  const value = matchingRenditionValue(options, { quality, codec });
  return value ? parseRenditionValue(value) : { quality: 'auto', codec: 'auto' };
}
