import { createPlaybackAttempts } from './playback-attempts.js';
// SPDX-License-Identifier: GPL-3.0-only
// Keep source metadata for the active browser session without guessing expiry.
// Signed URLs are never persisted to localStorage, logs or IndexedDB.
// In-flight fetches are shared across quality changes, playback and downloads.
const canceled = () => Object.assign(new Error('Canceled'), { code: 'CANCELED' });
function abortable(task, signal) {
  if (!signal) return task;
  if (signal.aborted) return Promise.reject(canceled());
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(canceled()); };
    signal.addEventListener('abort', abort, { once: true });
    task.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
// Each App device level (biz_param.device_level) returns its own codec
// ladder (issue #35), so a level other than the default 3 is its own entry.
export const DEFAULT_DEVICE_LEVEL = 3;
export function createEpisodeSourceStore(fetchSource, onUpdate = () => {}, limit = 32) {
  const entries = new Map(), controllers = new Set(), attempts = new Map();
  const levelOf = level => [1, 2, 3].includes(Number(level)) ? Number(level) : DEFAULT_DEVICE_LEVEL;
  const keyFor = (sid, vid, level) => String(sid) + ':' + String(vid) +
    (levelOf(level) === DEFAULT_DEVICE_LEVEL ? '' : '@' + levelOf(level));
  const get = async (sid, vid, { signal, refresh = false, complete = false, onStage = () => {},
    deviceLevel = DEFAULT_DEVICE_LEVEL } = {}) => {
    const level = levelOf(deviceLevel);
    const key = keyFor(sid, vid, level);
    if (refresh) entries.delete(key);
    let entry = entries.get(key);
    const fromCache = Boolean(entry?.resolved), shared = Boolean(entry && !entry.resolved);
    if (!entry) {
      if (!attempts.has(key)) attempts.set(key, createPlaybackAttempts());
      entry = { variants: [], later: Promise.resolve([]), channel: '', controller: new AbortController(),
        attempts: attempts.get(key), listeners: new Set(), progress: null };
      entry.onStage = (stage, fields) => {
        entry.progress = [stage, fields];
        for (const listener of entry.listeners) listener(stage, fields);
      };
      controllers.add(entry.controller);
      entries.set(key, entry);
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      const active = entry;
      entry.first = Promise.resolve().then(() => fetchSource(sid, vid, { signal: active.controller.signal, onStage: active.onStage, attempts: active.attempts,
          ...(level === DEFAULT_DEVICE_LEVEL ? {} : { deviceLevel: level }) }))
        .then(data => {
          active.resolved = true;
          active.channel = data.sourceChannel || '';
          active.winnerVariants = [...(data.variants || [])];
          active.variants = [...active.winnerVariants];
          const merge = extras => {
            if (entries.get(key) !== active) return [];
            const seen = new Set(active.variants.map(v => v.url));
            const added = [];
            for (const v of extras || []) {
              if (!v?.url || seen.has(v.url)) continue;
              seen.add(v.url);
              active.variants.push(v); added.push(v);
            }
            if (added.length) onUpdate(sid, vid, [...active.variants], level);
            return added;
          };
          active.later = Promise.resolve(data.lateVariants || []).then(merge, () => [])
            .finally(() => controllers.delete(active.controller));
          if (entries.get(key) === active) onUpdate(sid, vid, [...active.variants], level);
          return active;
        }, error => {
          controllers.delete(active.controller);
          if (entries.get(key) === active) entries.delete(key);
          throw error;
        });
    }
    const subscribed = entry;
    subscribed.listeners.add(onStage);
    if (subscribed.progress && !subscribed.resolved) onStage(...subscribed.progress);
    try {
      entry = await abortable(entry.first, signal);
      if (complete) await abortable(entry.later, signal);
      return { attempts: entry.attempts, variants: [...entry.variants], winnerVariants: [...entry.winnerVariants],
        sourceChannel: entry.channel, fromCache, shared,
        lateVariants: complete ? null : entry.later };
    } finally { subscribed.listeners.delete(onStage); }
  };
  return { get, abortAll() { for (const controller of controllers) controller.abort(); controllers.clear(); entries.clear(); attempts.clear(); }, invalidate(sid, vid, level) { entries.delete(keyFor(sid, vid, level)); },
    peek(sid, vid, level) { return entries.get(keyFor(sid, vid, level))?.variants || null; } };
}
