import { createPlaybackDeviceStore } from './playback-device.js';
import { createSourceDeviceRecovery } from './source-device-recovery.js';
// Video.js 10 HTML preset and composable native UI components.
import '@videojs/html/video/player';
import '@videojs/html/ui/container';
import '@videojs/html/ui/controls';
import '@videojs/html/ui/controls-content';
import '@videojs/html/ui/play-button';
import '@videojs/html/ui/mute-button';
import '@videojs/html/ui/fullscreen-button';
import '@videojs/html/ui/time-slider';
import '@videojs/html/ui/slider-track';
import '@videojs/html/ui/slider-buffer';
import '@videojs/html/ui/slider-fill';
import '@videojs/html/ui/slider-thumb';
import '@videojs/html/ui/time';
import '@videojs/html/ui/time-group';
import '@videojs/html/ui/time-separator';
import '@videojs/html/ui/gesture';
import '@videojs/html/ui/hotkey';
import '@videojs/html/ui/status-announcer';
import '@fontsource-variable/chiron-goround-tc/wght.css';
import './styles.css';
import { safeName, mediaProxyUrl, apiUrl, normalizeWorkerOrigin, chooseWorkerOrigin, formatBytes, classifyError, errorWith, assertSupportedMediaUrl, displayStatus } from './logic.js';
import { convertBytes, mediaCoreAvailable, MEDIA_CORE_MISSING } from './media-convert.js';
import { MediaCache, episodeCacheKey } from './media-cache.js';
import { recentSeries, rememberSeries, watchRecords, playbackKey } from './library.js';
import { createPlayer } from './player.js';
import { createPlaybackDiagnostics } from './playback-diagnostics.js';
import { createMediaTransportForSource } from './media-transport.js';
import { createEpisodeSourceStore } from './episode-source-store.js';
import { initialDownloadQualityEpisode } from './download-quality-options.js';
import { downloadDeviceLevel, downloadRendition, batchReference } from './download-rendition.js';
import { ENCODER_TRADEOFFS, ENCODER_NAMES, DEFAULT_TRADEOFFS, encoderTradeoff, tradeoffIndex,
  tradeoffSuffix, isEncodingMode, jobTradeoffIndex } from './encoder-tradeoff.js';
import { exportQueue, orderQueueSelection } from './queue-export.js';
import { readDownload, storeDownload, removeDownload } from './download-store.js';
import { episodeFileName, originalExtension, filenameExtension, episodeDisplayTitle } from './naming.js';
import { idsFromUrl, urlForSeriesIds } from './deep-link.js';
import { startCrossOriginIsolation } from './cross-origin-isolation.js';
import { triggerArchiveDownload } from './archive-download.js';
import { recordFailure } from './retry.js';
import { isSearchKeyword, searchRoute, searchCardsHtml, mergeSearchItems } from './series-search.js';
import { interruptQueueOnPageHide } from './queue-lifecycle.js';
import { renditionOptions, numberSameSizeRows, parseRenditionValue, matchingRenditionValue, codecId } from './source-options.js';
import { readMediaBody } from './media-body.js';
import { createMediaDownload } from './media-download.js';
import { inspectCodecCapabilities } from './codec-diagnostics.js';
import { defineBvc2Video } from './bvc2-video.js';

const $ = id => {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing required UI control #' + id);
  return element;
};
// After the Video.js player element above, so <bvc2-video> registers with it.
defineBvc2Video();
const STORE = 'hongguo-dl-queue-v1';
const API_STORE = 'hongguo-dl-worker-origin-v1';
const EXPORT_STORE = 'hongguo-dl-queue-selected-v1';
const H264_TRADEOFF_STORE = 'hongguo-dl-h264-tradeoff-v1';
// One remembered slider position per encoder; H.264 keeps its v1 key.
const tradeoffStore = mode => mode === 'h264' ? H264_TRADEOFF_STORE : 'hongguo-dl-' + mode + '-tradeoff-v1';
// Older queues stored only the H.264 profile.
const jobTradeoff = jobTradeoffIndex;
// A deployment URL in .env must not bypass Vite's local /api proxy in dev.
// Explicit per-browser overrides remain available through the API settings.
const defaultWorkerOrigin = chooseWorkerOrigin('', import.meta.env.DEV ? '' : import.meta.env.VITE_API_ORIGIN || '');
let workerOrigin = defaultWorkerOrigin;
try { workerOrigin = chooseWorkerOrigin(localStorage.getItem(API_STORE), defaultWorkerOrigin); }
catch { /* localStorage can be blocked; use the site-provided PROXY default */ }
function requireWorkerOrigin() {
  if (!workerOrigin && location.hostname.endsWith('.github.io'))
    throw errorWith('WORKER_NOT_CONFIGURED', '請先在「Cloudflare Worker API 設定」填入已部署的 Worker 網址');
  return workerOrigin;
}
function apiRoute(path) { return apiUrl(path, requireWorkerOrigin()); }
function updateApiSettings() {
  $('worker-origin').value = workerOrigin;
  $('worker-status').textContent = workerOrigin
    ? (workerOrigin === defaultWorkerOrigin ? '網站預設 API：' : '自訂 API：') + workerOrigin
    : location.hostname.endsWith('.github.io') ? '尚未設定 Cloudflare Worker 網址' : '同源 API：/api/';
  $('reset-worker-origin').hidden = !defaultWorkerOrigin || workerOrigin === defaultWorkerOrigin;
}
function saveApiSettings(event) {
  event.preventDefault();
  try {
    const value = normalizeWorkerOrigin($('worker-origin').value);
    if (!value && location.hostname.endsWith('.github.io')) throw new Error('GitHub Pages 必須填入 Cloudflare Worker 網址');
    workerOrigin = value;
    localStorage.setItem(API_STORE, workerOrigin);
    $('api-settings-error').hidden = true;
    updateApiSettings();
  } catch (error) {
    $('api-settings-error').textContent = error.message;
    $('api-settings-error').hidden = false;
  }
}
function resetApiSettings() {
  workerOrigin = defaultWorkerOrigin;
  try { localStorage.removeItem(API_STORE); } catch { /* privacy/storage restrictions */ }
  $('api-settings-error').hidden = true;
  updateApiSettings();
}
const MAX_BROWSER_BLOB = 300 * 1024 * 1024;
let series = null;
let selected = new Set();
const EPISODES_PER_PAGE = 100;
let episodePage = 0;
let lastFollowedEpisode = null;
let directory = null;
let jobs = restoreJobs();
const JOBS_PER_PAGE = 100;
let queuePage = 0;
const active = new Map();
let paintScheduled = false;
let lastPersisted = 0;
let currentMode = 'play';
let pageSuspended = false;
let player = null;
let bulkController = null;
let loadingDeepLinks = false;
let lookupSequence = 0;
let exportSelected = new Set();
try { exportSelected = new Set(JSON.parse(localStorage.getItem(EXPORT_STORE) || '[]')); }
catch { /* browser restrictions */ }
const mediaCache = new MediaCache();
let downloadQualitySeriesId = null, downloadQualitySampleVid = null, sampleRequestToken = 0;
const sourceStore = createEpisodeSourceStore((sid, vid, { signal, onStage, attempts, deviceLevel }) =>
  resolveSourceFromNetwork(sid, vid, signal, onStage, attempts, deviceLevel), (sid, vid, variants, level) => {
    if (String(series?.seriesId) === String(sid) && vid === downloadQualitySampleVid &&
        level === downloadDeviceLevel($('output-mode').value))
      renderDownloadQualityChoices(variants);
  });
function persistExportSelection() {
  try { localStorage.setItem(EXPORT_STORE, JSON.stringify([...exportSelected])); }
  catch { /* no persistent selection */ }
}
const retryTimers = new Map();

function restoreJobs() {
  try {
    // Recover the series length for queue entries created before this field existed.
    const totals = new Map(recentSeries(localStorage).map(item => [String(item.seriesId), item.total]));
    return (JSON.parse(localStorage.getItem(STORE) || '[]')).slice(0, 2000).map(item => ({
      ...item, seriesTotal: item.seriesTotal ?? totals.get(String(item.seriesId)) ?? null,
      directUrl: null, progress: null, controller: null,
      status: ['queued', 'resolving', 'downloading', 'processing', 'retrying'].includes(item.status) ? 'failed' : item.status,
      errorCode: ['queued', 'resolving', 'downloading', 'processing', 'retrying'].includes(item.status) ? 'INTERRUPTED' : item.errorCode,
      error: ['queued', 'resolving', 'downloading', 'processing', 'retrying'].includes(item.status) ?
        '頁面已重新開啟；瀏覽器無法繼續未完成的串流，請重試本集' : item.error
    }));
  } catch { return []; }
}
function saveJobs() {
  lastPersisted = Date.now();
  try {
    localStorage.setItem(STORE, JSON.stringify(jobs.map(({ id, seriesId, vid, index, title,
      quality, codec, mode, tradeoffIndex: jobTradeoffIndex, h264TradeoffIndex: legacyTradeoff, status, bytes, totalBytes, error, errorCode, attempts, sourceCodec,
      lastErrorKey, errorStreak, failureAttempts, fileName, seriesTitle, seriesTotal,
      sourceWidth, sourceHeight, stored, onDisk, keptSource, groupId, sourceQuality }) => ({
      id, seriesId, vid, index, title, quality, codec, mode,
      tradeoffIndex: jobTradeoffIndex ?? legacyTradeoff ?? null, status, bytes, totalBytes, error, errorCode,
      attempts, sourceCodec, lastErrorKey, errorStreak, failureAttempts,
      fileName, seriesTitle, seriesTotal, sourceWidth, sourceHeight, stored, onDisk, keptSource,
      groupId, sourceQuality
    }))));
  } catch { /* Browser storage may be disabled. */ }
}
function update(job, fields) {
  if (fields.status === 'processing' && job.status !== 'processing') job.processingStarted = Date.now();
  Object.assign(job, fields);
  schedulePaint();
  if (Date.now() - lastPersisted > 900 || ['completed', 'failed', 'canceled'].includes(fields.status)) saveJobs();
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function schedulePaint() {
  if (paintScheduled) return;
  paintScheduled = true;
  requestAnimationFrame(() => { paintScheduled = false; renderQueue(); });
}
function formatTime(seconds) {
  const n = Math.max(0, Math.floor(Number(seconds) || 0));
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
}
function renderQueue() {
  // Queue selections are independent of the currently opened series.
  const selectedJobs = jobs.filter(job => exportSelected.has(job.id));
  const running = jobs.filter(job =>
    ['queued', 'resolving', 'downloading', 'processing', 'retrying'].includes(job.status)).length;
  const complete = jobs.filter(job => job.status === 'completed').length;
  const failed = jobs.filter(job => job.status === 'failed').length;
  $('queue-summary').textContent = jobs.length
    ? [jobs.length + ' 集', running && running + ' 進行中',
      complete && complete + ' 完成', failed && failed + ' 失敗'].filter(Boolean).join(' · ')
    : '';
  $('queue-selected-count').textContent = selectedJobs.length
    ? '已選 ' + selectedJobs.length + ' 集' : '尚未選取集數';
  $('bulk-zip').disabled = !selectedJobs.length || !!bulkController;
  $('bulk-concat').disabled = !selectedJobs.length || !!bulkController;
  $('retry-failed').disabled = !failed;
  $('clear-finished').disabled = !!bulkController ||
    !jobs.some(job => FINISHED.includes(job.status));
  $('queue-select-all').disabled = !jobs.length;
  $('queue-select-none').disabled = !selectedJobs.length;
  const pages = Math.max(1, Math.ceil(jobs.length / JOBS_PER_PAGE));
  queuePage = Math.max(0, Math.min(queuePage, pages - 1));
  const pageStart = queuePage * JOBS_PER_PAGE;
  $('queue-navigation').hidden = pages <= 1;
  $('queue-range').textContent = (pageStart + 1) + '–' +
    Math.min(pageStart + JOBS_PER_PAGE, jobs.length) +
    ' / ' + jobs.length + ' 筆';
  $('queue-prev-range').disabled = queuePage === 0;
  $('queue-next-range').disabled = queuePage === pages - 1;
  if (!jobs.length) {
    $('queue').innerHTML = '<div class="empty">尚無下載項目</div>';
    return;
  }
  $('queue').innerHTML = orderQueueSelection(jobs).slice(pageStart, pageStart + JOBS_PER_PAGE).map(job => {
    const busy = ['queued', 'resolving', 'downloading', 'processing', 'retrying'].includes(job.status);
    const chosen = exportSelected.has(job.id);
    const progress = job.status === 'completed' ? 100 :
      job.status === 'processing' ? (Number.isFinite(job.progress) ? Math.min(99, Math.round(job.progress * 100)) : 0) :
      job.totalBytes > 0 ? Math.min(100, Math.round(100 * (job.bytes || 0) / job.totalBytes)) : 0;
    const retryDetail = job.status === 'retrying'
      ? '連續失敗 ' + (job.errorStreak || 1) + '/3' : '';
    const bytesDetail = ['downloading', 'processing'].includes(job.status) && job.bytes > 0
      ? formatBytes(job.bytes) + (job.totalBytes ? ' / ' + formatBytes(job.totalBytes) : '') : '';
    const progressDetail = job.status === 'processing' && Number.isFinite(job.progress)
      ? '處理 ' + Math.round(job.progress * 100) + '%' : '';
    const elapsed = job.status === 'processing' && job.processingStarted
      ? Math.round((Date.now() - job.processingStarted) / 1000) : 0;
    const timeDetail = elapsed > 0 ? '已處理 ' + elapsed + ' 秒' +
      (job.progress > 0.02 && job.progress < 0.99
        ? '，估計剩餘 ' + Math.round(elapsed * (1 - job.progress) / job.progress) + ' 秒' : '') : '';
    const detail = [retryDetail, bytesDetail, progressDetail, timeDetail].filter(Boolean).join(' · ');
    const selectedOptions = [
      job.quality !== 'auto' && job.quality,
      job.codec !== 'auto' && job.codec?.toUpperCase(),
      isEncodingMode(job.mode) && job.keptSource ? ENCODER_NAMES[job.mode] +
        (job.sourceQuality ? ' ' + job.sourceQuality : '') + ' · 來源可直接保留，未重新編碼' :
      isEncodingMode(job.mode) ? '轉 ' + ENCODER_NAMES[job.mode] + ' · ' +
        encoderTradeoff(job.mode, jobTradeoff(job)).label :
        (({ copy: '無損封裝' })[job.mode] || '')
    ].filter(Boolean);
    const displayTitle = episodeDisplayTitle(job);
    let action = '';
    if (job.status === 'completed')
      action = '<button class="save-one" data-action="save" data-id="' + escapeHtml(job.id) +
        '" title="將這一集儲存至裝置">' + (job.onDisk ? '另存' : '↓ 儲存') + '</button>';
    else if (busy)
      action = '<button data-action="cancel" data-id="' + escapeHtml(job.id) + '">取消</button>';
    else if (job.status === 'failed' || job.status === 'canceled')
      action = '<button data-action="retry" data-id="' + escapeHtml(job.id) + '"' +
        (job.vid === 'direct' && !job.directUrl ? ' disabled' : '') + '>重試</button>';
    if (!busy) action += '<button class="remove-one" data-action="remove" data-id="' +
      escapeHtml(job.id) + '" aria-label="從佇列移除' + escapeHtml(displayTitle) +
      '" title="從佇列移除">移除</button>';
    return '<article class="job ' + (chosen ? 'selected' : '') +
      '" role="listitem"><div class="job-layout"><input class="job-select" type="checkbox" ' +
      'data-export-id="' + escapeHtml(job.id) + '" aria-label="選取' + escapeHtml(displayTitle) +
      '以匯出"' + (chosen ? ' checked' : '') + '><div class="job-body">' +
      '<div class="job-topline"><div><b>' + escapeHtml(displayTitle) +
      '</b>' + (selectedOptions.length ? '<div class="job-meta">' +
        escapeHtml(selectedOptions.join(' · ')) + '</div>' : '') +
      '</div><div class="job-controls"><span class="status s-' + escapeHtml(job.status) +
      '">' + escapeHtml(job.status === 'completed'
        ? (job.onDisk ? '已儲存' : '可匯出') : displayStatus(job.status)) +
      '</span>' + action + '</div></div>' +
      '<div class="progress-track"><div class="progress-bar" style="width:' + progress +
      '%"></div></div>' +
      (detail ? '<div class="job-meta">' + escapeHtml(detail) + '</div>' : '') +
      (job.error && job.status !== 'canceled' ? '<div class="job-error">' +
        escapeHtml(job.error) + '</div>' : '') +
      '</div></div></article>';
  }).join('');
}
function renderEpisodes() {
  if (!series) return;
  const watch = watchRecords(localStorage);
  const current = player?.current()?.vid;
  if (currentMode === 'play' && current !== lastFollowedEpisode) {
    lastFollowedEpisode = current;
    const index = series.episodes.findIndex(ep => ep.vid === current);
    if (index >= 0) episodePage = Math.floor(index / EPISODES_PER_PAGE);
  }
  const pages = Math.max(1, Math.ceil(series.episodes.length / EPISODES_PER_PAGE));
  episodePage = Math.max(0, Math.min(episodePage, pages - 1));
  const start = episodePage * EPISODES_PER_PAGE;
  const visibleEpisodes = series.episodes.slice(start, start + EPISODES_PER_PAGE);
  $('episode-navigation').hidden = pages <= 1;
  $('episode-range').textContent = (start + 1) + '–' +
    Math.min(start + EPISODES_PER_PAGE, series.episodes.length) +
    ' / ' + series.episodes.length + ' 集';
  $('episode-prev-range').disabled = episodePage === 0;
  $('episode-next-range').disabled = episodePage === pages - 1;
  $('episode-jump').max = String(Math.max(...series.episodes.map(ep => Number(ep.index) || 0), 1));
  $('episodes').innerHTML = visibleEpisodes.map(ep => {
    const record = watch[playbackKey(series.seriesId, ep.vid)];
    const watched = !!record?.completed;
    const seconds = Number(record?.seconds) || 0;
    const duration = Number(record?.duration) || 0;
    const percent = watched ? 100 : duration > 0 ?
      Math.min(100, Math.max(0, Math.round(100 * seconds / duration))) : 0;
    if (currentMode === 'play') {
      const label = '第 ' + ep.index + ' 集' +
        (watched ? '，已看完' : percent ? '，已看 ' + percent + '%' : '') +
        (ep.available === false ? '，可能受限制' : '');
      return '<button type="button" class="episode play-episode ' +
        (watched ? 'watched ' : seconds > 0.5 ? 'in-progress ' : '') +
        (ep.vid === current ? 'current' : '') +
        '" data-play-vid="' + escapeHtml(ep.vid) + '" aria-label="' +
        escapeHtml(label) + '" data-watch-percent="' + percent +
        '"' + (ep.vid === current ? ' aria-current="true"' : '') +
        ' style="--watch-progress:' + percent + '%"><span>' +
        (series.kind === 'direct' ? '媒體直連' : ep.index) +
        '</span>' +
        (watched ? '<span class="watched-check" aria-hidden="true">✓</span>' : '') +
        '</button>';
    }
    const checked = selected.has(ep.vid);
    return '<label class="episode ' + (checked ? 'selected' : '') +
      '"><input type="checkbox" data-vid="' + escapeHtml(ep.vid) +
      '" aria-label="' + escapeHtml('第 ' + ep.index + ' 集' +
        (ep.available === false ? '，可能受限制' : '')) +
      '"' + (checked ? ' checked' : '') + '><span>' +
      (series.kind === 'direct' ? '媒體直連' : ep.index) + '</span></label>';
  }).join('');
  const finished = series.episodes.filter(ep =>
    watch[playbackKey(series.seriesId, ep.vid)]?.completed).length;
  const restricted = series.episodes.filter(ep => ep.available === false).length;
  const restrictionNote = restricted ? ' · ' + restricted + ' 集可能受限制' : '';
  $('series-count').textContent = currentMode === 'play'
    ? series.total + ' 集 · 已看完 ' + finished + ' 集' + restrictionNote
    : series.total + ' 集 · 已選 ' + selected.size + ' 集' + restrictionNote;
  $('add-queue').disabled = !selected.size;
  $('select-all').hidden = currentMode === 'play';
  $('select-none').hidden = currentMode === 'play';
}
function renderRecentSeries() {
  const items = recentSeries(localStorage);
  $('recent-series').innerHTML = items.length
    ? '<h3>最近開啟</h3><div class="recent-list">' +
      items.map(item => '<button type="button" data-recent-id="' +
        escapeHtml(item.seriesId) + '">' + escapeHtml(item.title) + ' · ' +
        item.total + ' 集</button>').join('') + '</div>'
    : '';
}
// Opening a series keeps the current mode: in watch mode it plays, in
// download mode the episode list stays ready to queue.
// Series downloads offer H.265 (the original codec, copied) and re-encodes.
// A direct media link can be any format: there "keep the file" is offered.
function updateOutputChoices() {
  const select = $('output-mode'), direct = series?.kind === 'direct';
  const original = select.querySelector('option[value="original"]');
  original.hidden = original.disabled = !direct;
  if (direct) select.value = 'original';
  else if (select.value === 'original') select.value = 'hevc';
  select.dispatchEvent(new Event('change'));
}
function showSeries(result) {
  player?.stop();
  series = { ...result, episodes: result.episodes.map(x => ({ ...x, url: x.url || null })) };
  selected = new Set(series.episodes.filter(ep => ep.available !== false).map(ep => ep.vid));
  episodePage = 0;
  lastFollowedEpisode = null;
  downloadQualityLoaded = null;
  updateOutputChoices();
  $('series-title').textContent = series.title || '未命名短劇';
  document.title = (series.title || '短劇') + ' · Hongguo DL';
  $('series').hidden = false;
  document.body.dataset.hasSeries = 'true';
  if (series.kind === 'series') {
    rememberSeries(localStorage, series);
    showSeriesInAddressBar(series.seriesId);
  }
  renderRecentSeries();
  renderEpisodes();
  setMode(currentMode);
}
function setMode(mode) {
  currentMode = mode === 'play' ? 'play' : 'download';
  document.body.dataset.mode = currentMode;
  $('mode-download').classList.toggle('selected', currentMode === 'download');
  $('mode-play').classList.toggle('selected', currentMode === 'play');
  $('mode-download').setAttribute('aria-pressed', String(currentMode === 'download'));
  $('mode-play').setAttribute('aria-pressed', String(currentMode === 'play'));
  $('queue-panel').hidden = currentMode === 'play';
  $('download-controls').hidden = currentMode === 'play';
  $('player-panel').hidden = currentMode !== 'play' || !series;
  if (series) renderEpisodes();
  // The download menu's sample source (at the download device level) is
  // only fetched once download mode is open, never while watching.
  if (currentMode === 'download' && series) ensureDownloadQualitySample();
  if (currentMode === 'play' && series) player?.activate();
  else player?.deactivate();
}
const playbackDevices = createPlaybackDeviceStore({ onEvent: (phase, fields) => playbackDiagnostics.log('device.lifecycle', { phase, ...fields }), storage: (() => { try { return localStorage; } catch { return null; } })() });
const sourceDeviceRecovery = createSourceDeviceRecovery({ devices: playbackDevices,
  storage: (() => { try { return localStorage; } catch { return null; } })(),
  onEvent: (phase, fields) => playbackDiagnostics.log('device.lifecycle', { phase, ...fields }) });
async function apiJson(route, signal, onWait = () => 0) {
  let stepAttempt = 0;
  const sourcePhase = "source-app";
  const headers = { Accept: 'application/json' };
  if (route.startsWith('/api/search?')) {
    // Search signs with this browser's installation but never rotates it or
    // retries: an empty search is reported, not recovered.
    await supportsIndependentSourceChannels();
    const capabilities = await sourceChannelProbe;
    if (capabilities?.deviceSessions === true && typeof capabilities.deviceProfile === 'string')
      return request(await playbackDevices.ensure(apiRoute(route), capabilities.deviceProfile));
    return request();
  }
  if (route.startsWith('/api/source?')) {
    await supportsIndependentSourceChannels();
    const capabilities = await sourceChannelProbe;
    if (capabilities?.deviceSessions === true && typeof capabilities.deviceProfile === 'string') {
      return sourceDeviceRecovery.request({ apiUrl: apiRoute(route), profile: capabilities.deviceProfile,
        signal, onWait, run: identity => request(identity) });
    }
  }
  return request();
  async function request(identity) {
    if (identity) headers['X-Playback-Device'] = JSON.stringify(identity);
    if (route.startsWith('/api/source?')) stepAttempt = onWait(sourcePhase);
    const response = await fetch(apiRoute(route), { headers, signal }).catch(error => {
      if (route.startsWith('/api/source?')) Object.assign(error, { stage: 'source-api', retryStep: sourcePhase, stepAttempt });
      throw error;
    });
    const apiError = (code, message) => Object.assign(errorWith(code, message), {
      status: response.status,
      ...(route.startsWith('/api/source?') ? { stage: 'source-api', retryStep: sourcePhase, stepAttempt } : {})
    });
    let data;
    try { data = await response.json(); } catch { throw apiError('INVALID_JSON', 'Worker 沒有回傳有效 JSON'); }
    if (!response.ok) throw Object.assign(apiError(data?.error?.code || 'HTTP_' + response.status,
      data?.error?.message || '請求失敗（HTTP ' + response.status + '）'),
      { ...(Number.isFinite(data?.error?.retryAfterMs) ? { retryAfterMs: data.error.retryAfterMs } : {}),
        ...(data?.error?.upstreamStatus === 200 ? { upstreamStatus: 200, emptyResponseCount: data.error.emptyResponseCount } : {}) });
    return data;
  }
}
// Old production Workers may not have the independent web/App channels yet.
// Check the versioned health flag once per Worker origin instead of doubling
// slow legacy /api/source requests. Warm this up as early as possible.
let sourceChannelProbeOrigin = '';
let sourceChannelProbe = null;
function supportsIndependentSourceChannels() {
  let url;
  try { url = apiRoute('/api/health'); }
  catch { return Promise.resolve(false); }
  if (url !== sourceChannelProbeOrigin || !sourceChannelProbe) {
    sourceChannelProbeOrigin = url;
    sourceChannelProbe = fetch(url, { headers: { Accept: 'application/json' } })
      .then(response => response.ok ? response.json() : null)
      .then(data => data || {})
      .catch(() => ({}));
  }
  return sourceChannelProbe.then(data => data?.sourceChannels === true);
}
let sourceRequestSequence = 0;
async function resolveSourceFromNetwork(seriesId, vid, signal = new AbortController().signal, onStage = () => {}, attempts,
  deviceLevel = null) {
  const requestId = ++sourceRequestSequence;
  const episode = String(series?.seriesId) === String(seriesId)
    ? Number(series.episodes?.find(item => String(item.vid) === String(vid))?.index || 0) : 0;
  const trace = (event, fields = {}) => playbackDiagnostics.log(event, { requestId, episode, ...fields });
  const tasks = new Map();
  const updateWait = (channel, phase, fields = {}) => {
    if (!phase) tasks.delete(channel);
    else if (tasks.get(channel)?.phase !== phase || fields.attempt && tasks.get(channel)?.attempt !== fields.attempt || fields.remainingSeconds) {
      const attempt = phase.startsWith('source-') ? attempts?.begin(phase) || 1 : fields.attempt || 0;
      tasks.set(channel, { phase, ...fields, attempt });
      trace('source.wait', { channel, phase, attempt });
    }
    if (!signal.aborted) onStage('source.wait', { tasks: [...tasks.values()] });
    return tasks.get(channel)?.attempt || 0;
  };
  updateWait('health', 'worker-capabilities');
  const started = performance.now();
  trace('source.api.request', { seriesId: String(seriesId), vid: String(vid) });
  // Expose slow Worker/API resolution while the promise is still pending.
  const heartbeat = setInterval(() => {
    if (signal?.aborted) return;
    trace('source.api.waiting', {
      elapsedMs: performance.now() - started
    });
  }, 2000);
  // /api/source takes only sid and vid; every rendition is
  // returned and quality/codec are selected locally.
  // Downloads may ask another App device level, which changes the codec
  // ladder (issue #35); playback keeps the Worker's default.
  const endpoint = '/api/source?sid=' + encodeURIComponent(seriesId) +
    '&vid=' + encodeURIComponent(vid) + (deviceLevel ? '&device_level=' + deviceLevel : '');
  const requestApp = async channel => {
    const begin = performance.now();
    trace('source.channel.request', { channel });
    try {
      const data = await apiJson(endpoint, signal, (phase, fields) => updateWait(channel, phase, fields));
      trace('source.channel.ready', {
        channel, elapsedMs: performance.now() - begin,
        variants: data?.variants?.length || 0
      });
      return data;
    } catch (error) {
      if (!signal?.aborted) trace('source.channel.failed', {
        channel, elapsedMs: performance.now() - begin,
        code: error?.code || 'SOURCE_UNAVAILABLE', status: error?.status
      });
      throw error;
    } finally { updateWait(channel, null); }
  };
  try {
    // The worker returns all variants; quality and codec are selected locally.
    {
      const supported = await supportsIndependentSourceChannels();
      updateWait('health', null);
      if (signal?.aborted) throw errorWith('CANCELED', '已切換影片');
      trace('source.api.independent', { supported });
      const data = await requestApp();
      // Tell same-size App rows apart here, not in the Worker.
      if (Array.isArray(data?.variants)) data.variants = numberSameSizeRows(data.variants);
      trace('source.api.response', {
        elapsedMs: performance.now() - started,
        channel: 'app', variants: data?.variants?.length || 0
      });
      return data;
    }
  } catch (error) {
    trace('source.api.failed', {
      elapsedMs: performance.now() - started, code: error?.code || 'UNKNOWN', status: error?.status
    });
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}
// Sources are always fetched unfiltered; quality and codec are chosen locally.
async function getSource(seriesId, vid, signal, { refresh = false, complete = false, onStage, deviceLevel } = {}) {
  return sourceStore.get(seriesId, vid, { signal, refresh, complete, onStage, deviceLevel });
}
function renderDownloadQualityChoices(variants) {
  const select = $('quality');
  const previous = { ...parseRenditionValue(select.value), codec: 'auto' };
  // A re-encoding output picks its source codec itself: offer qualities only.
  const encoding = isEncodingMode($('output-mode').value);
  const choices = renditionOptions(encoding
    ? (variants || []).map(variant => ({ ...variant, codec: 'auto' })) : variants);
  select.replaceChildren(new Option('最佳可取得', 'auto'),
    ...choices.map(option => new Option(option.label, option.value)));
  select.value = matchingRenditionValue(choices, previous) || 'auto';
  if (downloadQualitySeriesId === String(series?.seriesId))
    select.title = choices.length ? '以一集取得可用畫質；其他集數優先匹配畫質，缺少時改用自動最佳'
      : '這個集數尚未提供可辨識的畫質';
}
let downloadQualityLoaded = null;
function ensureDownloadQualitySample() {
  const key = series.seriesId + ':' + downloadDeviceLevel($('output-mode').value);
  if (downloadQualityLoaded === key) return;
  downloadQualityLoaded = key;
  void loadDownloadQualitySample(series);
}
async function loadDownloadQualitySample(target) {
  const sequence = ++sampleRequestToken;
  downloadQualitySeriesId = String(target.seriesId || '');
  const episode = target.kind === 'series'
    ? initialDownloadQualityEpisode(target.episodes) : null;
  downloadQualitySampleVid = episode?.vid || null;
  $('quality').replaceChildren(new Option('最佳可取得', 'auto'));
  if (!episode) return;
  try {
    const data = await getSource(target.seriesId, episode.vid, undefined,
      { deviceLevel: downloadDeviceLevel($('output-mode').value) });
    if (sequence !== sampleRequestToken || series?.seriesId !== target.seriesId) return;
    renderDownloadQualityChoices(data.variants);
  } catch {
    // No quality is invented when the sample episode has no source.
  }
}
async function lookupIds(ids, { play = false } = {}) {
  const list = [...new Set(ids)].slice(0, 20);
  const currentRequest = ++lookupSequence;
  loadingDeepLinks = true;
  $('lookup-button').disabled = true;
  $('lookup-error').hidden = true;
  const area = $('linked-series');
  area.hidden = false;
  area.innerHTML = '<span class="subtle">讀取 ' + list.length + ' 部影集的分集列表（/api/series）…</span>';
  const results = [];
  let shown = false;
  for (const [index, id] of list.entries()) {
    if (currentRequest !== lookupSequence) break;
    try {
      const result = await apiJson('/api/series?input=' + encodeURIComponent(id));
      if (result.kind !== 'series') throw errorWith('INVALID_SERIES', '無法辨識影集');
      rememberSeries(localStorage, result);
      results.push({ id, title: result.title, ok: true });
      if (!shown) {
        $('input-url').value = id;
        showSeries(result);
        shown = true;
      } else renderRecentSeries();
    } catch (error) {
      results.push({ id, title: classifyError(error).message, ok: false });
    }
    area.innerHTML = results.map(record => record.ok
      ? '<button type="button" class="series-chip" data-linked-id="' +
        escapeHtml(record.id) + '">✓ ' + escapeHtml(record.title) + '</button>'
      : '<span class="series-chip error" title="' + escapeHtml(record.title) +
        '">✕ ' + escapeHtml(record.id) + '</span>').join('');
  }
  loadingDeepLinks = false;
  $('lookup-button').disabled = false;
  area.hidden = !results.length;
  if (!shown) {
    $('lookup-error').textContent = '無法載入網址中的影集，請檢查 ID 或 Worker 連線';
    $('lookup-error').hidden = false;
  }
}
async function lookup(event) {
  event.preventDefault();
  const input = $('input-url').value.trim();
  if (!input) return;
  const ids = /^\d+(?:[\s,;，、]+\d+)+$/.test(input)
    ? input.split(/[\s,;，、]+/) : null;
  if (isSearchKeyword(input)) return searchSeries(input);
  // An ID or URL replaces any earlier search results.
  if (search) { search.token++; search = null; }
  $('search-results').hidden = true;
  if (ids?.length) return lookupIds(ids, { play: true });
  return openSeriesInput(input);
}
async function openSeriesInput(input) {
  ++lookupSequence;
  $('linked-series').hidden = true;
  $('lookup-button').disabled = true;
  $('lookup-error').hidden = true;
  $('lookup-button').textContent = '查詢分集列表…';
  try {
    // A pasted HLS playlist is rejected before any API or media request.
    assertSupportedMediaUrl(input);
    const response = await apiJson('/api/series?input=' + encodeURIComponent(input));
    showSeries(response);
    if (currentMode === 'play') $('player-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    $('lookup-error').textContent = classifyError(error).message;
    $('lookup-error').hidden = false;
  } finally { $('lookup-button').disabled = false; $('lookup-button').textContent = '尋找影集'; }
}
// Search results accumulate page by page; a new query or a newer request wins.
let search = null;
async function searchSeries(query, more = false) {
  const state = more && search?.query === query ? search
    : { query, items: [], page: 0, cursor: null, hasMore: false, token: (search?.token || 0) + 1 };
  search = state;
  const token = ++state.token;
  ++lookupSequence;
  $('linked-series').hidden = true;
  $('lookup-error').hidden = true;
  $('search-results').hidden = false;
  $('search-more').hidden = true;
  $('lookup-button').disabled = true;
  if (!more) {
    $('search-list').innerHTML = '';
    $('search-heading').textContent = '搜尋「' + query + '」…';
  } else $('search-more').disabled = true;
  try {
    const data = await apiJson(searchRoute(query, state.page + 1, state.cursor));
    if (search !== state || token !== state.token) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    state.page = data.page || state.page + 1;
    state.cursor = data.cursor || null;
    state.hasMore = data.hasMore === true && !!state.cursor;
    const added = mergeSearchItems(state.items, items).slice(state.items.length);
    state.items.push(...added);
    $('search-list').insertAdjacentHTML('beforeend', searchCardsHtml(added));
    $('search-heading').textContent = state.items.length
      ? '「' + query + '」的搜尋結果 · ' + state.items.length + ' 部'
      : state.hasMore ? '這一頁沒有「' + query + '」的短劇，可再載入更多'
      : '找不到「' + query + '」相關的短劇';
    // An upstream page can hold only unrelated cells; it still advances the cursor.
    $('search-more').hidden = !state.hasMore;
  } catch (error) {
    if (search !== state || token !== state.token) return;
    if (!state.items.length) $('search-results').hidden = true;
    else $('search-more').hidden = !state.hasMore;
    $('lookup-error').textContent = '搜尋失敗：' + classifyError(error).message;
    $('lookup-error').hidden = false;
  } finally {
    if (search === state && token === state.token) {
      $('lookup-button').disabled = false;
      $('search-more').disabled = false;
    }
  }
}
async function chooseFolder() {
  try {
    if (!window.showDirectoryPicker) throw errorWith('NO_DIRECTORY', '此瀏覽器沒有資料夾存取 API');
    directory = await window.showDirectoryPicker({ mode: 'readwrite' });
    $('folder-status').textContent = '✓ ' + directory.name;
    $('browser-note').hidden = true;
  } catch (e) {
    if (e.name !== 'AbortError') {
      $('browser-note').textContent = classifyError(e).message;
      $('browser-note').hidden = false;
    }
  }
}
function storedTradeoff(mode) {
  try { return tradeoffIndex(mode, localStorage.getItem(tradeoffStore(mode))); }
  catch { return DEFAULT_TRADEOFFS[mode]; }
}
const encoderDetail = (mode, profile) => mode === 'av1' ? 'SVT-AV1 preset ' + profile.preset + ' · CRF ' + profile.quality
  : mode === 'vvc' ? 'VVenC ' + profile.preset + ' · QP ' + profile.quality
  : (mode === 'hevc' ? 'x265 ' : 'x264 ') + profile.preset + ' · CRF ' + profile.quality;
// The slider shows the selected encoder's stops; switching output restores
// that encoder's own remembered position.
let tradeoffMode = null;
function updateEncodeTradeoff() {
  const mode = $('output-mode').value, slider = $('encode-speed-size');
  $('encode-tradeoff').hidden = !isEncodingMode(mode);
  if (!isEncodingMode(mode)) { tradeoffMode = null; return; }
  if (tradeoffMode !== mode) {
    slider.max = String(ENCODER_TRADEOFFS[mode].length - 1);
    slider.value = String(storedTradeoff(mode));
    slider.setAttribute('aria-label', ENCODER_NAMES[mode] + ' 下載速度與檔案大小，向右移動可縮小檔案');
    tradeoffMode = mode;
  }
  const index = tradeoffIndex(mode, slider.value);
  slider.value = String(index);
  const profile = encoderTradeoff(mode, index);
  $('encode-speed-size-name').textContent = profile.label;
  $('encode-tradeoff-detail').textContent = encoderDetail(mode, profile) +
    (mode === 'vvc' ? ' · 來源已是 ' + ENCODER_NAMES[mode] + ' 或 ByteVC2 時直接保留，不重新編碼'
      : ' · 來源已是 ' + ENCODER_NAMES[mode] + ' 時直接保留，不重新編碼');
}
function queueSelected() {
  if (!series || !selected.size) return;
  const { quality, codec } = parseRenditionValue($('quality').value);
  const mode = $('output-mode').value;
  const tradeoff = isEncodingMode(mode) ? tradeoffIndex(mode, $('encode-speed-size').value) : null;
  // Episodes queued together are one batch: re-encoded ones match the size
  // of the batch's copied ones so the MP4 merge can join them.
  const groupId = crypto.randomUUID();
  for (const ep of series.episodes.filter(e => selected.has(e.vid))) {
    const same = jobs.find(j => j.seriesId === series.seriesId && j.vid === ep.vid &&
      j.mode === mode && j.codec === codec && j.quality === quality &&
      (!isEncodingMode(mode) || tradeoffIndex(mode, jobTradeoff(j)) === tradeoff) &&
      !['failed', 'canceled'].includes(j.status));
    if (same) {
      same.seriesTotal = series.total;
      exportSelected.add(same.id);
      continue;
    }
    const name = series.kind === 'direct' ? '媒體直連' :
      series.title + ' · 第 ' + ep.index + ' 集';
    const job = { id: crypto.randomUUID(), seriesId: series.seriesId || null,
      seriesTitle: series.title || '影集', seriesTotal: series.total, vid: ep.vid,
      directUrl: ep.url, index: ep.index, title: name, codec, quality, mode,
      tradeoffIndex: tradeoff, groupId, status: 'queued',
      bytes: 0, totalBytes: 0, attempts: 0, error: '', errorCode: '', progress: null,
      lastErrorKey: '', errorStreak: 0, failureAttempts: 0, stored: false, onDisk: false };
    jobs.push(job);
    exportSelected.add(job.id);
  }
  persistExportSelection();
  saveJobs(); schedulePaint(); pump();
}
function queueRetry(job) {
  if (active.has(job.id)) return;
  if (job.vid === 'direct' && !job.directUrl) {
    update(job, { status: 'failed', errorCode: 'DIRECT_URL_EXPIRED',
      error: '重新載入後不會保留媒體直連網址；請重新輸入網址加入新工作' });
    return;
  }
  const timer = retryTimers.get(job.id);
  if (timer) { clearTimeout(timer); retryTimers.delete(job.id); }
  update(job, { status: 'queued', bytes: 0, totalBytes: 0, progress: null,
    error: '', errorCode: '', lastErrorKey: '', errorStreak: 0, failureAttempts: 0,
    fileName: null, stored: false, onDisk: false });
  pump();
}
function cancel(job) {
  const timer = retryTimers.get(job.id);
  if (timer) { clearTimeout(timer); retryTimers.delete(job.id); }
  if (active.has(job.id)) active.get(job.id).abort();
  else if (['queued', 'retrying'].includes(job.status))
    update(job, { status: 'canceled', error: '使用者取消', errorCode: 'CANCELED' });
}
function pump() {
  // A suspended BFCache page must never start a new queued network download
  // from an aborted job's finally callback.
  if (pageSuspended) return;
  const concurrency = Number($('concurrency').value) || 2;
  while (active.size < concurrency) {
    const job = orderQueueSelection(jobs).find(j => j.status === 'queued' && !active.has(j.id));
    if (!job) break;
    const controller = new AbortController();
    active.set(job.id, controller);
    runJob(job, controller.signal).finally(() => {
      active.delete(job.id);
      saveJobs(); schedulePaint(); pump();
    });
  }
}
function outputFileName(job, source, processed, keptSource = false) {
  const name = episodeFileName(job, processed ? '.mp4' : originalExtension(source.url));
  // A preset suffix only names files that were actually re-encoded.
  if (!isEncodingMode(job.mode) || !processed || keptSource) return name;
  return name.replace(/\.mp4$/i, tradeoffSuffix(job.mode, jobTradeoff(job)) + '.mp4');
}
function triggerSave(bytes, name) {
  const blob = bytes instanceof Blob ? bytes :
    new Blob(Array.isArray(bytes) ? bytes : [bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = name;
  document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function saveProcessed(bytes, name, job = null, source = null) {
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes], { type: 'video/mp4' });
  if (!directory && blob.size > MAX_BROWSER_BLOB)
    throw errorWith('MEMORY_LIMIT', '單集超過 300 MiB，請改用支援資料夾儲存的瀏覽器');
  if (directory) {
    const file = await directory.getFileHandle(name, { create: true });
    const stream = await file.createWritable();
    try { await stream.write(blob); await stream.close(); }
    catch (error) { await stream.abort().catch(() => {}); throw error; }
  } else if (!job) {
    // Explicit export action: one user gesture produces one Save dialog.
    triggerSave(blob, name);
  } else {
    // Ordinary queued download: *no* dialog. Firefox stores completed
    // episodes in IndexedDB until the user chooses Save or ZIP/MP4 export.
    try {
      await storeDownload(job.id, name, blob, {
        codec: source?.codec || job.sourceCodec,
        width: source?.width, height: source?.height, seriesId: job.seriesId
      });
    } catch (error) {
      throw errorWith('STORAGE_QUOTA', '瀏覽器儲存空間不足或不可用：' +
        (error.message || '請清除舊佇列，或選擇儲存資料夾'));
    }
  }
  if (job) update(job, {
    fileName: name, stored: !directory, onDisk: !!directory,
    sourceCodec: source?.codec || job.sourceCodec,
    sourceWidth: source?.width || null, sourceHeight: source?.height || null
  });
}
async function readQueuedFile(jobId) {
  const entry = await readDownload(jobId).catch(() => null);
  if (entry?.blob) return entry;
  const job = jobs.find(j => j.id === jobId);
  if (directory && job?.onDisk && job.fileName) {
    try {
      const handle = await directory.getFileHandle(job.fileName);
      const blob = await handle.getFile();
      return { id: job.id, filename: job.fileName, blob,
        codec: job.sourceCodec, width: job.sourceWidth, height: job.sourceHeight };
    } catch { /* directory permission was revoked */ }
  }
  return null;
}
async function saveOne(job) {
  if (job.status !== 'completed') return;
  const file = await readQueuedFile(job.id);
  if (!file?.blob) {
    update(job, { status: 'failed', stored: false,
      error: '瀏覽器暫存已失效；請按「重試」重新下載此集', errorCode: 'STORAGE_MISSING' });
    return;
  }
  triggerSave(file.blob, isEncodingMode(job.mode) && (file.filename || job.fileName)
    ? (file.filename || job.fileName) : episodeFileName(job, filenameExtension(file.filename || job.fileName)));
}
function assertOk(response) {
  if (!response.ok) return response.json().catch(() => null).then(data => {
    throw errorWith(data?.error?.code || 'HTTP_' + response.status,
      data?.error?.message || '媒體來源 HTTP ' + response.status);
  });
}
// Whole-file download jobs read through the media Worker's source and byte
// cache, the same layer playback uses, never a separate main-thread fetch.
const queueDownload = createMediaDownload({ getWorkerOrigin: () => requireWorkerOrigin() });
async function readWholeSource(job, source, signal, maxBytes) {
  try {
    return await queueDownload.whole(source, { signal, maxBytes,
      onProgress: (received, total) => update(job, { bytes: received, totalBytes: total }) });
  } catch (error) {
    // Keep the queue's existing retry policy: a CDN refusal is retried with
    // a refreshed source list, as for the former main-thread download.
    if (error?.code === 'CENC_SOURCE_FORBIDDEN')
      throw Object.assign(errorWith('MEDIA_SOURCE_FORBIDDEN', '媒體來源回傳 HTTP 403'), { status: 403 });
    throw error;
  }
}
async function streamToDestination(job, source, signal) {
  const transport = createMediaTransportForSource(source.url,
    source.source === 'app' ? 'app' : 'web', requireWorkerOrigin(), fetch, undefined, source.userAgent);
  const res = await transport.fetch(source.url, { signal,
    ...(source.source === 'app' ? { headers: { Range: 'bytes=0-' } } : {}) });
  if (!res.ok) { await assertOk(res); }
  if (!res.body) throw errorWith('EMPTY_MEDIA', '伺服器沒有回傳影片串流');
  let length = 0;
  const name = outputFileName(job, source, false);
  const writer = directory ? await (await directory.getFileHandle(name, { create: true })).createWritable() : null;
  const chunks = [];
  let bytes = 0, complete = false;
  try {
    for await (const { bytes: value, total } of readMediaBody(res, {
      fetchImpl: transport.fetch, url: source.url, signal,
      maxBytes: writer ? Number.MAX_SAFE_INTEGER : MAX_BROWSER_BLOB,
      onTotal: total => { length = total; }
    })) {
      bytes += value.length;
      if (writer) await writer.write(value);
      else chunks.push(value);
      update(job, { bytes, totalBytes: total });
    }
    if (!bytes) throw errorWith('EMPTY_MEDIA', '影片回傳零位元組');
    if (writer) {
      await writer.close();
      update(job, { fileName: name, stored: false, onDisk: true,
        sourceCodec: source.codec, sourceWidth: source.width, sourceHeight: source.height });
    } else {
      const blob = new Blob(chunks, { type: 'application/octet-stream' });
      try {
        await storeDownload(job.id, name, blob, {
          codec: source.codec, width: source.width, height: source.height, seriesId: job.seriesId
        });
      } catch (error) {
        throw errorWith('STORAGE_QUOTA', '瀏覽器暫存空間不足：' + error.message);
      }
      if (/\.mp4$/i.test(name) && ['original', 'copy'].includes(job.mode) &&
          codecId(source.codec) !== 'bytevc2')
        mediaCache.put(episodeCacheKey(job.seriesId, job.vid, job.quality, job.codec), blob);
      update(job, { fileName: name, stored: true, onDisk: false,
        sourceCodec: source.codec, sourceWidth: source.width, sourceHeight: source.height });
    }
    complete = true;
  } finally {
    if (writer && !complete) await writer.abort().catch(() => {});
  }
}
// Resolution of a batch's copied episodes (see download-rendition.js), found
// once per batch through the shared source cache.
const batchSizes = new Map();
function batchSize(job) {
  if (!job.groupId) return Promise.resolve(null);
  const key = job.groupId + ':' + job.mode + ':' + job.quality;
  if (!batchSizes.has(key)) {
    const members = orderQueueSelection(jobs.filter(j => j.groupId === job.groupId &&
      j.mode === job.mode && j.vid !== 'direct'));
    const deviceLevel = downloadDeviceLevel(job.mode);
    batchSizes.set(key, batchReference(members, { mode: job.mode, quality: job.quality,
      sourceFor: member => getSource(member.seriesId, member.vid, undefined, { complete: true, deviceLevel }) }));
  }
  return batchSizes.get(key);
}
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(errorWith('CANCELED', '使用者取消'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
const qualityLabel = source => {
  const width = Number(source?.width), height = Number(source?.height);
  return width && height ? Math.min(width, height) + 'p' : String(source?.quality || '');
};
async function runJob(job, signal) {
  const mediaFailed = /^(?:MEDIA_|CENC_SOURCE_FORBIDDEN|CENC_RANGE_HTTP|CENC_RATE_LIMITED|CENC_RANGE_INVALID)/.test(job.errorCode || '');
  update(job, { status: 'resolving', attempts: job.attempts + 1, bytes: 0, totalBytes: 0, error: '', errorCode: '' });
  try {
    const cachedEntry = ['original', 'copy'].includes(job.mode)
      ? mediaCache.getEntry(episodeCacheKey(job.seriesId, job.vid, job.quality, job.codec)) : null;
    // A playback transcode must never satisfy an original-codec download.
    const cached = cachedEntry?.source?.outputCodec ? null : cachedEntry?.blob;
    if (cached) {
      update(job, { status: 'downloading', bytes: cached.size, totalBytes: cached.size });
      await saveProcessed(cached, episodeFileName(job, '.mp4'), job);
      if (signal.aborted) throw errorWith('CANCELED', '使用者取消');
      update(job, { status: 'completed', error: '', errorCode: '', progress: 1 });
      return;
    }
    const deviceLevel = downloadDeviceLevel(job.mode);
    const data = job.vid === 'direct'
      ? { variants: [{ url: job.directUrl, source: 'web', codec: 'unknown', contentKey: null }] }
      : await getSource(job.seriesId, job.vid, signal,
        { complete: true, refresh: mediaFailed, deviceLevel });
    if (signal.aborted) throw errorWith('CANCELED', '使用者取消');
    const choose = reference => downloadRendition(data.variants, { mode: job.mode,
      quality: job.quality, codec: job.codec, attempt: job.attempts - 1, reference });
    // Retry with another advertised URL while preserving the selected tier.
    let choice = choose(null);
    if (isEncodingMode(job.mode) && !choice.copy && job.vid !== 'direct') {
      const reference = await abortable(batchSize(job), signal);
      if (reference) choice = choose(reference);
    }
    const source = choice.source;
    if (!source?.url) throw errorWith('SOURCE_UNAVAILABLE', '沒有可用來源');
    update(job, { status: 'downloading', quality: choice.quality, codec: choice.codec,
      sourceCodec: source.codec || 'unknown', sourceQuality: qualityLabel(source) });
    assertSupportedMediaUrl(source.url);
    const requiresFfmpeg = !!source.contentKey || job.mode !== 'original';
    if (!requiresFfmpeg) {
      await streamToDestination(job, source, signal);
    } else {
      if (!await mediaCoreAvailable())
        throw errorWith('MEDIA_CORE_UNAVAILABLE', MEDIA_CORE_MISSING);
      const bvc2 = codecId(source.codec) === 'bytevc2';
      const bytes = await readWholeSource(job, source, signal, (bvc2 ? 260 : 320) * 1024 * 1024);
      update(job, { status: 'processing', progress: bvc2 ? null : 0, keptSource: false });
      // A source that already is the selected codec (and ByteVC2 -> VVC) is
      // copied by the media core, not re-encoded; the core reports it.
      let keptSource = false;
      const out = await convertBytes(bytes, {
        mode: isEncodingMode(job.mode) ? job.mode : 'copy', contentKey: source.contentKey, signal,
        tradeoffIndex: isEncodingMode(job.mode) ? jobTradeoff(job) : null,
        size: choice.size,
        progress: progress => update(job, { progress }),
        onResult: result => { keptSource = isEncodingMode(job.mode) && result.remuxed; }
      });
      if (keptSource) update(job, { keptSource: true });
      if (signal.aborted) throw errorWith('CANCELED', '使用者取消');
      if (['original', 'copy'].includes(job.mode) && !bvc2) {
        mediaCache.put(episodeCacheKey(job.seriesId, job.vid, job.quality, job.codec),
          new Blob([out], { type: 'video/mp4' }));
      }
      await saveProcessed(out, outputFileName(job, source, true, keptSource), job,
        { ...source, ...(choice.size || {}),
          codec: ['original', 'copy'].includes(job.mode) ? source.codec : job.mode });
    }
    if (signal.aborted) throw errorWith('CANCELED', '使用者取消');
    update(job, { status: 'completed', error: '', errorCode: '', progress: 1 });
  } catch (error) {
    // pagehide already persisted an INTERRUPTED result. A late reject from
    // the aborted download must not overwrite it with 'user canceled'.
    if (job.status === 'failed' && job.errorCode === 'INTERRUPTED') return;
    const result = classifyError(error);
    if (result.code === 'CANCELED' || signal.aborted) {
      update(job, { status: 'canceled', errorCode: 'CANCELED', error: '使用者已取消' });
      return;
    }
    const failure = recordFailure({
      key: job.lastErrorKey, streak: job.errorStreak || 0, attempts: job.failureAttempts || 0
    }, result, 3);
    update(job, { status: failure.retry ? 'retrying' : 'failed',
      errorCode: result.code, error: result.message,
      lastErrorKey: failure.key, errorStreak: failure.streak, failureAttempts: failure.attempts });
    if (failure.retry) {
      const timer = setTimeout(() => {
        retryTimers.delete(job.id);
        if (job.status === 'retrying') {
          update(job, { status: 'queued' });
          pump();
        }
      }, failure.delay);
      retryTimers.set(job.id, timer);
    }
  }
}

async function startBulk(type) {
  if (bulkController) return;
  const items = jobs.filter(job => exportSelected.has(job.id));
  if (!items.length) return;
  bulkController = new AbortController();
  const signal = bulkController.signal;
  $('bulk-cancel').hidden = false;
  renderQueue();
  $('bulk-status').textContent = type === 'zip'
    ? '正在建立 ZIP 下載…' : '正在準備已選擇的 MP4…';
  try {
    await exportQueue({
      type, jobs: items,
      readFile: readQueuedFile,
      currentStatus: id => jobs.find(j => j.id === id)?.status || 'missing',
      signal,
      saveArchive: (stream, filename) => triggerArchiveDownload(stream, filename, {
        signal,
        onFallback: () => {
          $('bulk-status').textContent = '改用記憶體 ZIP 模式（上限 240 MiB）';
        }
      }),
      saveMp4: (bytes, filename) => saveProcessed(bytes, filename),
      onStatus: text => { $('bulk-status').textContent = text; }
    });
  } catch (error) {
    const failure = classifyError(error);
    $('bulk-status').textContent = (signal.aborted ? '已取消' : '無法匯出') +
      ' · ' + failure.message;
  } finally {
    bulkController = null;
    $('bulk-cancel').hidden = true;
    renderQueue();
  }
}
const playbackDiagnostics = createPlaybackDiagnostics({
  output: $('playback-log'), copyButton: $('playback-log-copy'),
  clearButton: $('playback-log-clear')
});
let latestCodecDiagnostics = '';
$('codec-diag-run').addEventListener('click', async () => {
  const button = $('codec-diag-run');
  button.disabled = true;
  $('codec-diag-results').textContent = '正在查詢本機瀏覽器的媒體能力…';
  $('codec-diag-copy').hidden = true;
  latestCodecDiagnostics = '';
  try {
    const report = await inspectCodecCapabilities();
    latestCodecDiagnostics = JSON.stringify(report, null, 2);
    $('codec-diag-results').textContent = latestCodecDiagnostics;
    $('codec-diag-copy').hidden = false;
  } catch {
    $('codec-diag-results').textContent = '無法讀取此瀏覽器的媒體能力宣告。';
  } finally {
    button.disabled = false;
  }
});
$('codec-diag-copy').addEventListener('click', async () => {
  if (!latestCodecDiagnostics) return;
  try {
    await navigator.clipboard.writeText(latestCodecDiagnostics);
    $('codec-diag-copy').textContent = '✓ 已複製';
  } catch {
    $('codec-diag-copy').textContent = '無法複製；請手動選取';
  }
});
$('api-settings-form').addEventListener('submit', saveApiSettings);
$('reset-worker-origin').addEventListener('click', resetApiSettings);
updateApiSettings();
void supportsIndependentSourceChannels().catch(() => {});
// The player follows the source aspect ratio rather than forcing portrait dramas into 16:9.
const playbackVideo = $('player-video');
// <bvc2-video> reports directly rendered ByteVC2 picture sizes as well.
const playbackMedia = $('player-media');
const playbackStage = $('player-stage');
function syncPlaybackAspectRatio() {
  const width = playbackMedia.videoWidth ?? playbackVideo.videoWidth;
  const height = playbackMedia.videoHeight ?? playbackVideo.videoHeight;
  const isPortrait = width > 0 && height > width;
  playbackStage.dataset.orientation = isPortrait ? 'portrait' : 'landscape';
  if (width > 0 && height > 0)
    playbackStage.style.setProperty('--media-aspect', width + ' / ' + height);
  else playbackStage.style.removeProperty('--media-aspect');
}
for (const event of ['loadedmetadata', 'resize', 'emptied'])
  playbackVideo.addEventListener(event, syncPlaybackAspectRatio);
syncPlaybackAspectRatio();
player = createPlayer({
  video: $('player-video'), mediaElement: playbackMedia, status: $('player-status'), label: $('player-episode'),
  prevButton: $('player-prev'), nextButton: $('player-next'),
  qualitySelect: $('player-quality'),
  speedSelect: $('player-speed'),
  settingsToggle: $('player-settings-toggle'), settingsMenu: $('player-settings'),
  settingsClose: $('player-settings-close'), sourceInfo: $('player-source-info'),
  getSeries: () => series, sourceFor: getSource,
  getWorkerOrigin: requireWorkerOrigin,
  cache: mediaCache, storage: localStorage,
  diagnostics: playbackDiagnostics.log,
  onProgress: () => { if (series && currentMode === 'play') renderEpisodes(); }
});
$('mode-download').addEventListener('click', () => setMode('download'));
$('mode-play').addEventListener('click', () => setMode('play'));
$('bulk-zip').addEventListener('click', () => { void startBulk('zip'); });
$('bulk-concat').addEventListener('click', () => { void startBulk('mp4'); });
$('bulk-cancel').addEventListener('click', () => {
  if (bulkController) bulkController.abort();
});
$('recent-series').addEventListener('click', event => {
  const button = event.target.closest('button[data-recent-id]');
  if (!button) return;
  const record = recentSeries(localStorage).find(r => r.seriesId === button.dataset.recentId);
  if (!record) return;
  $('input-url').value = record.seriesId;
  showSeries(record);
});
$('linked-series').addEventListener('click', event => {
  const button = event.target.closest('button[data-linked-id]');
  if (!button) return;
  const entry = recentSeries(localStorage).find(x => x.seriesId === button.dataset.linkedId);
  if (entry) showSeries(entry);
});
// The address bar names the open series (shareable, reload-safe) without
// navigating: history.replaceState never reloads or adds a Back entry.
function showSeriesInAddressBar(seriesId) {
  try {
    const url = urlForSeriesIds(location.href, [seriesId]);
    if (url !== location.href) history.replaceState(history.state, '', url);
  } catch { /* sandboxed frames may refuse URL changes */ }
}
$('share-series').addEventListener('click', async () => {
  if (!series?.seriesId) return;
  const url = urlForSeriesIds(location.href, [series.seriesId]);
  try {
    await navigator.clipboard.writeText(url);
    $('share-series').textContent = '✓ 已複製';
    setTimeout(() => { $('share-series').textContent = '分享連結'; }, 2200);
  } catch {
    $('share-series').textContent = '複製失敗';
  }
});
// Cross-origin isolation enables the multi-thread media core (see module).
void startCrossOriginIsolation({ base: import.meta.env.BASE_URL });
renderRecentSeries();
$('lookup-form').addEventListener('submit', lookup);
$('search-more').addEventListener('click', () => { if (search) void searchSeries(search.query, true); });
$('search-list').addEventListener('click', event => {
  const id = event.target.closest('[data-search-id]')?.dataset.searchId;
  if (!id) return;
  // Opening a series supersedes a "load more" still in flight; the results stay.
  if (search) {
    search.token++;
    $('search-more').disabled = false;
    $('search-more').hidden = !search.hasMore;
  }
  $('input-url').value = id;
  void openSeriesInput(id);
});
$('choose-folder').addEventListener('click', chooseFolder);
$('add-queue').addEventListener('click', queueSelected);
$('encode-speed-size').addEventListener('input', () => {
  updateEncodeTradeoff();
  try { if (tradeoffMode) localStorage.setItem(tradeoffStore(tradeoffMode), $('encode-speed-size').value); }
  catch { /* Storage may be disabled. */ }
});
let qualityMenuLevel = downloadDeviceLevel($('output-mode').value);
let qualityMenuEncoding = isEncodingMode($('output-mode').value);
$('output-mode').addEventListener('change', () => {
  updateEncodeTradeoff();
  const mode = $('output-mode').value;
  const level = downloadDeviceLevel(mode), encoding = isEncodingMode(mode);
  if (series && currentMode === 'download' && (level !== qualityMenuLevel || encoding !== qualityMenuEncoding)) {
    const cached = downloadQualitySampleVid &&
      sourceStore.peek(series.seriesId, downloadQualitySampleVid, level);
    if (cached) {
      downloadQualityLoaded = series.seriesId + ':' + level;
      renderDownloadQualityChoices(cached);
    } else ensureDownloadQualitySample();
  }
  qualityMenuLevel = level; qualityMenuEncoding = encoding;
});
updateEncodeTradeoff();
$('select-all').addEventListener('click', () => {
  if (!series) return;
  selected = new Set(series.episodes.map(e => e.vid)); renderEpisodes();
});
$('select-none').addEventListener('click', () => { selected.clear(); if (series) renderEpisodes(); });
$('episode-prev-range').addEventListener('click', () => {
  if (!series || episodePage === 0) return;
  episodePage--; renderEpisodes();
});
$('episode-next-range').addEventListener('click', () => {
  if (!series || (episodePage + 1) * EPISODES_PER_PAGE >= series.episodes.length) return;
  episodePage++; renderEpisodes();
});
$('episode-jump').addEventListener('input', () => $('episode-jump').setCustomValidity(''));
$('episode-jump-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!series) return;
  const index = Number($('episode-jump').value);
  const found = Number.isInteger(index) ?
    series.episodes.findIndex(ep => Number(ep.index) === index) : -1;
  if (found < 0) {
    $('episode-jump').setCustomValidity('這部影集沒有這個集數');
    $('episode-jump').reportValidity();
    return;
  }
  episodePage = Math.floor(found / EPISODES_PER_PAGE);
  renderEpisodes();
  const target = $('episodes').querySelectorAll('.episode')[found % EPISODES_PER_PAGE];
  target?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  if (target?.matches('button')) target.focus({ preventScroll: true });
  $('episode-jump').value = '';
});
$('episodes').addEventListener('click', e => {
  if (currentMode !== 'play' || !series) return;
  const control = e.target.closest('button[data-play-vid]');
  if (!control) return;
  const ep = series.episodes.find(item => item.vid === control.dataset.playVid);
  if (ep) player.open(ep);
});
$('episodes').addEventListener('change', e => {
  if (currentMode !== 'download') return;
  const checkbox = e.target.closest('input[data-vid]');
  if (!checkbox) return;
  if (checkbox.checked) selected.add(checkbox.dataset.vid);
  else selected.delete(checkbox.dataset.vid);
  renderEpisodes();
});
$('queue-prev-range').addEventListener('click', () => {
  if (queuePage > 0) { queuePage--; renderQueue(); }
});
$('queue-next-range').addEventListener('click', () => {
  if ((queuePage + 1) * JOBS_PER_PAGE < jobs.length) {
    queuePage++; renderQueue();
  }
});
$('queue').addEventListener('change', event => {
  const box = event.target.closest('input[data-export-id]');
  if (!box) return;
  if (box.checked) exportSelected.add(box.dataset.exportId);
  else exportSelected.delete(box.dataset.exportId);
  persistExportSelection();
  renderQueue();
});
$('queue-select-all').addEventListener('click', () => {
  exportSelected = new Set(jobs.map(job => job.id));
  persistExportSelection(); renderQueue();
});
$('queue-select-none').addEventListener('click', () => {
  exportSelected.clear();
  persistExportSelection(); renderQueue();
});
$('queue').addEventListener('click', e => {
  const button = e.target.closest('button[data-action]');
  if (!button) return;
  const job = jobs.find(j => j.id === button.dataset.id);
  if (!job) return;
  if (button.dataset.action === 'retry') queueRetry(job);
  if (button.dataset.action === 'cancel') cancel(job);
  if (button.dataset.action === 'remove') {
    if (job.status === 'completed' && !job.onDisk && !window.confirm('移除這一集？尚未另存的影片也會一起刪除。')) return;
    removeJobs([job]);
  }
  if (button.dataset.action === 'save')
    void saveOne(job).catch(error => update(job, {
      errorCode: 'SAVE_ERROR', error: error.message || '儲存失敗'
    }));
});
$('retry-failed').addEventListener('click', () => {
  for (const job of jobs.filter(j => j.status === 'failed' && j.vid !== 'direct')) queueRetry(job);
});
// Finished items, failed ones included, can leave the queue; running ones
// must be canceled first.
const FINISHED = ['completed', 'canceled', 'failed'];
function removeJobs(remove) {
  const gone = new Set(remove.filter(job => FINISHED.includes(job.status) && !active.has(job.id)));
  if (!gone.size) return;
  jobs = jobs.filter(j => !gone.has(j));
  for (const job of gone) {
    const timer = retryTimers.get(job.id);
    if (timer) { clearTimeout(timer); retryTimers.delete(job.id); }
    exportSelected.delete(job.id);
    void removeDownload(job.id).catch(() => {});
  }
  persistExportSelection(); saveJobs(); schedulePaint();
}
$('clear-finished').addEventListener('click', () => {
  const remove = jobs.filter(j => FINISHED.includes(j.status));
  if (!remove.length) return;
  if (!window.confirm('清除 ' + remove.length +
    ' 個已完成、已取消或失敗的佇列項目？尚未另存的影片也會一起刪除；已儲存到資料夾的影片不受影響。')) return;
  removeJobs(remove);
});
$('concurrency').addEventListener('change', pump);
// BFCache keeps the document and its JavaScript environment alive. Explicitly
// stop downloading, retries and archive export instead of relying on unload.
window.addEventListener('pagehide', () => {
  pageSuspended = true;
  interruptQueueOnPageHide({
    active, retryTimers, jobs, bulkController,
    onInterrupted: job => update(job, {
      status: 'failed', errorCode: 'INTERRUPTED',
      error: '頁面已離開；請手動重試未完成的下載'
    })
  });
  saveJobs();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  pageSuspended = false;
  // Intentionally do not pump(): interrupted work requires manual retry.
  renderQueue();
});
$('browser-note').hidden = true;
if (!window.showDirectoryPicker) {
  $('choose-folder').hidden = true;
  $('folder-status').hidden = true;
}
renderQueue();
// The app opens in watch mode. Browser suites written against a download-mode
// start set this flag before load.
setMode(globalThis.__HONGGUO_START_MODE === 'download' ? 'download' : 'play');
const initialIds = idsFromUrl(new URL(location.href));
if (initialIds.length) {
  $('input-url').value = initialIds.join(', ');
  void lookupIds(initialIds);
}

window.addEventListener('pagehide', () => sourceStore.abortAll());
