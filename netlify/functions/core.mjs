import { createHash } from 'node:crypto';
import { GoogleAuth } from 'google-auth-library';
import { getStore } from '@netlify/blobs';

const DEFAULTS = {
  APIFY_ACTOR: 'data-slayer/instagram-search-reels',
  APIFY_TEMPLATE: '{"query":"{{keyword}}","maxPages":2}',
  APIFY_MAPPING: JSON.stringify({
    url: 'https://www.instagram.com/reel/{code}/',
    caption: 'caption',
    creator: 'user.username',
    thumbnail: 'thumbnail_url',
    video: 'video_url',
    followers: 'user.follower_count',
    views: 'play_count',
    likes: 'like_count',
    comments: 'comment_count',
    shares: 'share_count'
  })
};

const SHORTS_MAX_SECONDS = 120;
const IG_MAX_LIMIT = 100;
const IG_PROFILE_CACHE_SECONDS = 6 * 60 * 60;
const MAX_INLINE_VIDEO_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 48 * 1024 * 1024;
const CORR_TAB = 'AI Corrections';
const ACC_TAB = 'AI Accuracy';
const MANUAL_TAB = 'Manual Ranks';
const CORR_HEADERS = ['Date', 'Reviewer', 'MCAT', 'Platform', 'Video link', 'Video title',
  'AI Production', 'Team Production', 'AI Hook', 'Team Hook', 'AI USP', 'Team USP',
  'AI Product', 'Team Product', 'Scores matched (of 4)', 'Team reason', 'What AI saw', 'Source'];
const ACC_HEADERS = ['Week starting', 'Videos reviewed', 'Scores compared', 'Scores matched', 'Match %'];
const MANUAL_HEADERS = ['Video link', 'MCAT', 'Production (1/3/5)', 'Hook (1/3/5)', 'USP (1/3/5)', 'Product (1/3/5)', 'Reason (optional)'];
const SCORE_KEYS = ['production_quality', 'hook_strength', 'message_usp_clarity', 'product_quality'];
const SCORE_NAMES = ['Production', 'Hook', 'Message/USP', 'Product'];
const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_FALLBACK_DEFAULT = 'gemini-3.1-flash-lite';

const SCORE_PROMPT = [
  'You are a strict reviewer of short product videos for IndiaMART, a B2B marketplace.',
  'We want videos that make a business buyer want to enquire about the product.',
  'Watch the full video, including audio and on-screen text.',
  '',
  'FIRST write "observations": what you actually saw and heard - camera (tripod or handheld, shake), lighting, focus, audio (clear voice, background noise, music only), framing and edits; what happens in the first 3 seconds; which product facts are stated (price, capacity, output, material, warranty, use case, contact); whether the product is shown working.',
  'THEN score each item 1, 3 or 5 only, based on those observations:',
  '',
  'production_quality:',
  '  5 = ALL of these: steady shot (tripod/gimbal or very steady hands), bright even lighting, sharp focus throughout, clear voice with little background noise, clean framing with deliberate edits or text overlays. Looks professionally shot.',
  '  3 = a normal phone video that is watchable but has at least ONE issue: handheld shake, uneven or dim lighting, some blur, factory/background noise or music-only audio, cluttered background, no edits.',
  '  1 = hard to watch: very shaky, dark, out of focus, or audio you cannot understand; or two or more serious issues.',
  '  Most factory and shop videos shot on a phone are a 3. Do not give 5 just because the video is clear.',
  'hook_strength (judge ONLY the first 3-5 seconds):',
  '  5 = the product working, a strong claim, a price or a question in the first 2 seconds.',
  '  3 = the product is visible early but nothing makes you stay.',
  '  1 = slow intro, logo, greeting, or unrelated talk.',
  'message_usp_clarity:',
  '  5 = clearly says what it is, who it is for, AND at least two concrete facts (price, capacity, output, material, warranty, use case).',
  '  3 = the product is clear but benefits are vague or only one fact is given.',
  '  1 = unclear what is being sold.',
  'product_quality:',
  '  5 = looks well-built AND is shown working or in use.',
  '  3 = shown clearly but not working, or shown working but looks average.',
  '  1 = not shown clearly, or looks poorly made.',
  '',
  'Rules: when unsure between two scores, choose the LOWER one. Views, likes and followers are scored separately - ignore popularity. Voiceovers are often in Hindi or Hinglish; the USP may only be spoken.',
  '',
  'banned_category: "yes" if the video shows or promotes narcotics, weapons, adult content, gambling, protected wildlife, counterfeit currency, explosives, alcohol, banned pesticides, or tobacco/vapes. Otherwise "no".',
  'mcat_match: "yes" if the product in the video matches the MCAT below, otherwise "no".',
  'reason: one short line per score, e.g. "Production: handheld, factory noise. Hook: machine running at 1s. ..."'
].join('\n');

const SCORE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    observations: { type: 'STRING' },
    production_quality: { type: 'STRING', enum: ['1', '3', '5'] },
    hook_strength: { type: 'STRING', enum: ['1', '3', '5'] },
    message_usp_clarity: { type: 'STRING', enum: ['1', '3', '5'] },
    product_quality: { type: 'STRING', enum: ['1', '3', '5'] },
    banned_category: { type: 'STRING', enum: ['yes', 'no'] },
    mcat_match: { type: 'STRING', enum: ['yes', 'no'] },
    reason: { type: 'STRING' }
  },
  required: ['observations', 'production_quality', 'hook_strength', 'message_usp_clarity',
    'product_quality', 'banned_category', 'mcat_match', 'reason'],
  propertyOrdering: ['observations', 'production_quality', 'hook_strength', 'message_usp_clarity',
    'product_quality', 'banned_category', 'mcat_match', 'reason']
};

export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AppError';
    this.status = status;
  }
}

function config() {
  return {
    yt: process.env.YOUTUBE_API_KEY || '',
    apifyToken: process.env.APIFY_TOKEN || '',
    gemini: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL,
    geminiFallback: process.env.GEMINI_FALLBACK_MODEL || GEMINI_FALLBACK_DEFAULT,
    aiGuide: (process.env.AI_GUIDE || '').slice(0, 4000),
    apifyActor: process.env.APIFY_ACTOR || DEFAULTS.APIFY_ACTOR,
    apifyTemplate: process.env.APIFY_TEMPLATE || DEFAULTS.APIFY_TEMPLATE,
    apifyMapping: process.env.APIFY_MAPPING || DEFAULTS.APIFY_MAPPING,
    profileActor: process.env.IG_PROFILE_ACTOR || 'apify/instagram-profile-scraper'
  };
}

export function score135(value) {
  if (value === '' || value === null || value === undefined) return '';
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return '';
  return number <= 2 ? 1 : number >= 4 ? 5 : 3;
}

export function isoDurationToSeconds(value) {
  if (!value) return null;
  const match = String(value).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

export function validateVideoUrl(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    throw new AppError('No valid video file URL was provided.');
  }
  const host = url.hostname.toLowerCase();
  const allowed = host.endsWith('.cdninstagram.com') || host.endsWith('.fbcdn.net');
  if (url.protocol !== 'https:' || !allowed || url.username || url.password) {
    throw new AppError('The Instagram video URL is not on an approved Instagram video host.');
  }
  return url.href;
}

async function fetchResponse(url, options = {}, timeoutMs = 25000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new AppError(`Unexpected response (HTTP ${response.status}): ${text.slice(0, 180)}`, 502);
  }
  if (!response.ok) {
    const message = data?.error?.message || data?.error?.type || text.slice(0, 180) || response.statusText;
    throw new AppError(`${message} (HTTP ${response.status})`, 502);
  }
  return data;
}

async function fetchJson(url, options = {}, timeoutMs) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetchResponse(url, { ...options, headers }, timeoutMs);
}

function requireServiceKey(key, label) {
  if (!key) throw new AppError(`${label} is not configured. The app owner must add it in Netlify environment variables.`, 503);
}

function clampLimit(value, fallback = 20) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.max(1, Math.min(n, 100)) : fallback;
}

export async function getStatus() {
  const c = config();
  return {
    hasYt: !!c.yt,
    hasIgToken: !!c.apifyToken,
    hasIg: !!(c.apifyToken && c.apifyActor),
    hasGemini: !!c.gemini,
    geminiModel: c.geminiModel,
    apifyActor: c.apifyActor,
    apifyTemplate: c.apifyTemplate,
    apifyMapping: c.apifyMapping,
    aiGuide: '',
    isAdmin: false,
    correctionsUrl: process.env.GOOGLE_SHEETS_ID
      ? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(process.env.GOOGLE_SHEETS_ID)}/edit`
      : '',
    reviewer: process.env.REVIEWER_LABEL || 'Public visitor',
    userEmail: ''
  };
}

export async function youtubeSearch(query, limit, indiaPref, pageToken) {
  const key = config().yt;
  if (!key) return { items: [], skipped: true };
  const q = String(query || '').trim().slice(0, 200);
  if (!q) throw new AppError('Enter a search term.');
  const maxItems = clampLimit(limit);
  const maxPages = 4;
  let token = String(pageToken || '').slice(0, 1000);
  let pages = 0;
  const items = [];
  do {
    const params = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      videoDuration: 'short',
      maxResults: '50',
      q,
      key
    });
    if (indiaPref) params.set('regionCode', 'IN');
    if (token) params.set('pageToken', token);
    const result = await fetchJson(`https://www.googleapis.com/youtube/v3/search?${params}`);
    token = result.nextPageToken || '';
    pages++;
    const ids = (result.items || []).map((item) => item?.id?.videoId).filter(Boolean);
    if (ids.length) items.push(...await youtubeDetails(ids, key));
  } while (items.length < maxItems && token && pages < maxPages);
  return { items, nextPageToken: token };
}

async function youtubeDetails(ids, key) {
  const params = new URLSearchParams({
    part: 'snippet,statistics,contentDetails',
    id: ids.join(','),
    key
  });
  const data = await fetchJson(`https://www.googleapis.com/youtube/v3/videos?${params}`);
  const videos = data.items || [];
  const channelIds = [...new Set(videos.map((video) => video?.snippet?.channelId).filter(Boolean))];
  const countries = {};
  const subscribers = {};
  if (channelIds.length) {
    try {
      const channelsParams = new URLSearchParams({
        part: 'snippet,statistics',
        id: channelIds.slice(0, 50).join(','),
        key
      });
      const channels = await fetchJson(`https://www.googleapis.com/youtube/v3/channels?${channelsParams}`);
      for (const channel of channels.items || []) {
        countries[channel.id] = channel.snippet?.country || '';
        const stats = channel.statistics || {};
        if (!stats.hiddenSubscriberCount && stats.subscriberCount !== undefined) {
          subscribers[channel.id] = Number(stats.subscriberCount);
        }
      }
    } catch (error) {
      console.warn('Optional YouTube channel metadata was unavailable:', error.message);
    }
  }
  return videos.map((video) => {
    const channelId = video.snippet?.channelId;
    const thumbnails = video.snippet?.thumbnails || {};
    const numberOrNull = (value) => value !== undefined ? Number(value) : null;
    return {
      platform: 'yt',
      country: countries[channelId] || '',
      url: `https://www.youtube.com/shorts/${video.id}`,
      title: video.snippet?.title || '',
      creator: video.snippet?.channelTitle || '',
      followers: subscribers[channelId] ?? null,
      thumbnail: (thumbnails.medium || thumbnails.default || {}).url || '',
      views: numberOrNull(video.statistics?.viewCount),
      likes: numberOrNull(video.statistics?.likeCount),
      comments: numberOrNull(video.statistics?.commentCount),
      durationSecs: isoDurationToSeconds(video.contentDetails?.duration),
      raw: video
    };
  }).filter((video) => video.durationSecs !== null && video.durationSecs <= SHORTS_MAX_SECONDS);
}

async function startApifyActor(actorId, input, token) {
  const actor = String(actorId || '').replace(/\//g, '~');
  const data = await fetchJson(`https://api.apify.com/v2/acts/${encodeURIComponent(actor)}/runs?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    body: JSON.stringify(input)
  });
  if (!data.data?.id || !data.data?.defaultDatasetId) {
    throw new AppError('Apify did not return a run and dataset ID.', 502);
  }
  return { runId: data.data.id, datasetId: data.data.defaultDatasetId };
}

export async function instagramStart(query, limit) {
  const c = config();
  requireServiceKey(c.apifyToken, 'Instagram');
  const safeQuery = JSON.stringify(String(query || '').slice(0, 200)).slice(1, -1);
  const template = c.apifyTemplate
    .replace(/\{\{keyword\}\}/g, () => safeQuery)
    .replace(/\{\{limit\}\}/g, () => String(Math.min(clampLimit(limit), IG_MAX_LIMIT)));
  let input;
  try {
    input = JSON.parse(template);
  } catch {
    throw new AppError('The Instagram input template is invalid JSON. Ask the app owner to fix APIFY_TEMPLATE.');
  }
  return startApifyActor(c.apifyActor, input, c.apifyToken);
}

export async function instagramPoll(runId) {
  const token = config().apifyToken;
  requireServiceKey(token, 'Instagram');
  const id = String(runId || '').slice(0, 200);
  if (!id) throw new AppError('The Apify run ID is missing.');
  const result = await fetchJson(`https://api.apify.com/v2/actor-runs/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`);
  return { status: result.data?.status || 'UNKNOWN' };
}

export async function instagramItems(datasetId) {
  const token = config().apifyToken;
  requireServiceKey(token, 'Instagram');
  const id = String(datasetId || '').slice(0, 200);
  if (!id) throw new AppError('The Apify dataset ID is missing.');
  return fetchJson(`https://api.apify.com/v2/datasets/${encodeURIComponent(id)}/items?clean=true&format=json&limit=200&token=${encodeURIComponent(token)}`);
}

function profileCacheKey(username) {
  const hash = createHash('sha256').update(username).digest('hex');
  return `ig-profile:${hash}`;
}

export async function instagramFollowersStart(usernames) {
  const c = config();
  requireServiceKey(c.apifyToken, 'Instagram');
  const names = [...new Set((Array.isArray(usernames) ? usernames : [])
    .map((name) => String(name || '').trim().replace(/^@/, '').toLowerCase())
    .filter((name) => /^[a-z0-9._]{1,30}$/.test(name)))].slice(0, 200);
  const cache = getStore('content-scout-profile-cache');
  const found = {};
  const missing = [];
  const cachedProfiles = await Promise.all(names.map((name) => cache.get(profileCacheKey(name))));
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    const value = cachedProfiles[index];
    if (!value) {
      missing.push(name);
      continue;
    }
    try {
      const parsed = JSON.parse(value);
      if (Date.now() - parsed.cachedAt < IG_PROFILE_CACHE_SECONDS * 1000) {
        found[name] = parsed.profile;
      } else {
        missing.push(name);
      }
    } catch {
      missing.push(name);
    }
  }
  if (!missing.length) return { found, runId: '', datasetId: '' };
  const run = await startApifyActor(c.profileActor, { usernames: missing }, c.apifyToken);
  return { found, ...run };
}

export async function instagramFollowersResult(datasetId) {
  const rows = await instagramItems(datasetId);
  const out = {};
  const cache = getStore('content-scout-profile-cache');
  const cacheWrites = [];
  for (const row of rows || []) {
    const username = String(row.username || row.userName || '').toLowerCase();
    const followers = Number(row.followersCount ?? row.followers_count ?? row.followers);
    if (!/^[a-z0-9._]{1,30}$/.test(username) || !Number.isFinite(followers)) continue;
    const profile = {
      followers,
      fullName: String(row.fullName || row.full_name || '').slice(0, 200),
      biography: String(row.biography || '').slice(0, 1000)
    };
    out[username] = profile;
    cacheWrites.push(cache.set(profileCacheKey(username), JSON.stringify({ cachedAt: Date.now(), profile })));
  }
  await Promise.all(cacheWrites);
  return out;
}

function youtubeVideoId(url) {
  const match = String(url || '').match(/(?:shorts\/|[?&]v=|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
  if (!match) throw new AppError('Could not read the YouTube video ID from the link.');
  return match[1];
}

async function downloadReel(videoUrl) {
  let url = validateVideoUrl(videoUrl);
  let response;
  for (let redirects = 0; redirects <= 4; redirects++) {
    response = await fetch(url, { signal: AbortSignal.timeout(60000), redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    if (!location) throw new AppError('Instagram returned a redirect without a video URL.', 502);
    if (redirects === 4) throw new AppError('Instagram redirected the video too many times.', 502);
    url = validateVideoUrl(new URL(location, url).href);
  }
  if (!response.ok) throw new AppError(`Could not download the reel (HTTP ${response.status}). The link may have expired; search again.`, 502);
  const contentType = (response.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
  const length = Number(response.headers.get('content-length') || 0);
  if (length > MAX_VIDEO_BYTES) throw new AppError(`Reel file is too large to score (${Math.round(length / 1048576)} MB).`);
  if (contentType.startsWith('text/') || contentType.includes('html') || contentType.includes('json')) {
    throw new AppError('Instagram returned a web page instead of the video file. The link may have expired or be blocked.');
  }
  if (!response.body) throw new AppError('Instagram returned an empty video response.', 502);
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_VIDEO_BYTES) {
      await reader.cancel();
      throw new AppError(`Reel file is too large to score (over ${Math.round(MAX_VIDEO_BYTES / 1048576)} MB).`);
    }
    chunks.push(Buffer.from(value));
  }
  if (totalBytes < 10000) throw new AppError(`Downloaded reel is empty or broken (${totalBytes} bytes).`);
  return { bytes: Buffer.concat(chunks, totalBytes), type: contentType.startsWith('video/') ? contentType : 'video/mp4' };
}

async function uploadToGemini(video, key) {
  const response = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(video.bytes.length),
      'X-Goog-Upload-Header-Content-Type': video.type
    },
    body: JSON.stringify({ file: { display_name: 'content-scout-reel' } }),
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new AppError(`Gemini file upload could not start (HTTP ${response.status}): ${(await response.text()).slice(0, 180)}`, 502);
  const uploadUrl = response.headers.get('x-goog-upload-url');
  if (!uploadUrl) throw new AppError('Gemini did not return an upload link.', 502);
  const upload = await fetchJson(uploadUrl, {
    method: 'POST',
    headers: {
      'content-type': video.type,
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize'
    },
    body: video.bytes
  }, 60000);
  let file = upload.file;
  if (!file?.name) throw new AppError('Gemini file upload did not return a file.', 502);
  const deadline = Date.now() + 90 * 1000;
  while (file.state === 'PROCESSING') {
    if (Date.now() > deadline) throw new AppError('Gemini took too long to process the reel.', 504);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    file = await fetchJson(`https://generativelanguage.googleapis.com/v1beta/${file.name}`, {
      headers: { 'x-goog-api-key': key }
    });
  }
  if (file.state === 'FAILED') throw new AppError('Gemini could not process this reel file.', 502);
  return { name: file.name, uri: file.uri, mimeType: file.mimeType || video.type };
}

async function deleteGeminiFile(name, key) {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/${name}`, {
    method: 'DELETE',
    headers: { 'x-goog-api-key': key },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) console.warn(`Gemini temporary video cleanup returned HTTP ${response.status}.`);
}

function sheetsEnvironment() {
  const id = process.env.GOOGLE_SHEETS_ID;
  const serviceAccount = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!id || !serviceAccount) {
    throw new AppError('Google Sheets is not configured. The app owner must set GOOGLE_SHEETS_ID and GOOGLE_SERVICE_ACCOUNT_JSON in Netlify.', 503);
  }
  return { id, serviceAccount };
}

let sheetsClientPromise;
async function getSheetsClient() {
  const { id, serviceAccount } = sheetsEnvironment();
  if (!sheetsClientPromise) {
    sheetsClientPromise = (async () => {
      let credentials;
      try {
        credentials = JSON.parse(serviceAccount);
      } catch {
        throw new AppError('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.', 503);
      }
      if (!credentials.client_email || !credentials.private_key) {
        throw new AppError('GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.', 503);
      }
      const auth = new GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/spreadsheets']
      });
      const client = await auth.getClient();
      const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}`;
      return {
        id,
        request: async (path, options = {}) => {
          const access = await client.getAccessToken();
          const token = typeof access === 'string' ? access : access?.token;
          if (!token) throw new AppError('Google did not issue an access token for the Sheets service account.', 503);
          const headers = new Headers(options.headers || {});
          headers.set('authorization', `Bearer ${token}`);
          return fetchJson(`${base}${path}`, { ...options, headers });
        }
      };
    })().catch((error) => {
      sheetsClientPromise = undefined;
      throw error;
    });
  }
  return sheetsClientPromise;
}

let sheetSetupPromise;
async function ensureSheetsTabs() {
  if (!sheetSetupPromise) {
    sheetSetupPromise = (async () => {
      const { id, request } = await getSheetsClient();
      const query = new URLSearchParams({ fields: 'sheets.properties(sheetId,title)' });
      const current = await request(`?${query}`);
      const existing = new Set((current.sheets || []).map((sheet) => sheet.properties.title));
      const specs = [[CORR_TAB, CORR_HEADERS], [ACC_TAB, ACC_HEADERS], [MANUAL_TAB, MANUAL_HEADERS]];
      const missing = specs.filter(([title]) => !existing.has(title));
      if (missing.length) {
        await request(':batchUpdate', {
          method: 'POST',
          body: JSON.stringify({
            requests: missing.map(([title]) => ({ addSheet: { properties: { title } } }))
          })
        });
      }
      for (const [title, headers] of specs) {
        if (existing.has(title)) continue;
        const range = encodeURIComponent(`'${title}'!A1`);
        await request(`/values/${range}?valueInputOption=RAW`, {
          method: 'PUT',
          body: JSON.stringify({ values: [headers] })
        });
      }
      return { id, request };
    })().catch((error) => {
      sheetSetupPromise = undefined;
      throw error;
    });
  }
  return sheetSetupPromise;
}

async function readSheet(range) {
  const { request } = await ensureSheetsTabs();
  const query = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
  const result = await request(`/values/${encodeURIComponent(range)}?${query}`);
  return result.values || [];
}

async function writeSheet(range, values) {
  const { request } = await ensureSheetsTabs();
  await request(`/values/${encodeURIComponent(range)}?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values })
  });
}

function correctionsUrl() {
  if (!process.env.GOOGLE_SHEETS_ID) return '';
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(process.env.GOOGLE_SHEETS_ID)}/edit`;
}

async function correctionRows() {
  const values = await readSheet(`'${CORR_TAB}'!A:R`);
  return values.length > 1 ? values.slice(1) : [];
}

function weeklyAccuracy(rows) {
  const weeks = new Map();
  for (const row of rows) {
    const date = sheetDate(row[0]);
    if (!Number.isFinite(date.getTime())) continue;
    const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const key = monday.toISOString().slice(0, 10);
    const week = weeks.get(key) || { videos: 0, matched: 0 };
    week.videos++;
    week.matched += Number(row[14]) || 0;
    weeks.set(key, week);
  }
  return [...weeks.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([week, value]) => [week, value.videos, value.videos * 4, value.matched,
      value.videos ? Math.round(value.matched / (value.videos * 4) * 100) / 100 : 0]);
}

function sheetDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(Date.UTC(1899, 11, 30) + value * 864e5);
  }
  return new Date(value);
}

async function updateAccuracy(rows) {
  const weeklyRows = weeklyAccuracy(rows);
  const { request } = await ensureSheetsTabs();
  const clearRange = encodeURIComponent(`'${ACC_TAB}'!A2:E`);
  await request(`/values/${clearRange}:clear`, {
    method: 'POST',
    body: '{}'
  });
  await writeSheet(`'${ACC_TAB}'!A1:E${Math.max(1, weeklyRows.length + 1)}`,
    [ACC_HEADERS, ...weeklyRows]);
  return weeklyRows;
}

export async function saveCorrection(correction = {}) {
  const ai = correction.ai || {};
  const team = correction.team || {};
  const aiScores = SCORE_KEYS.map((key) => score135(ai[key]));
  const teamScores = SCORE_KEYS.map((key) => score135(team[key]));
  if (teamScores.some((value) => value === '')) {
    throw new AppError('Pick a team score (1, 3 or 5) for all four.');
  }
  const matched = SCORE_KEYS.filter((_, index) => aiScores[index] === teamScores[index]).length;
  const date = new Date().toISOString();
  const row = [
    date,
    String(correction.reviewer || process.env.REVIEWER_LABEL || 'Public visitor').slice(0, 100),
    String(correction.mcat || '').slice(0, 200),
    correction.platform === 'ig' ? 'Instagram' : 'YouTube',
    String(correction.url || '').slice(0, 1000),
    String(correction.title || '').slice(0, 200),
    aiScores[0], teamScores[0], aiScores[1], teamScores[1], aiScores[2], teamScores[2],
    aiScores[3], teamScores[3], matched,
    String(correction.reason || '').slice(0, 500),
    String(ai.observations || '').slice(0, 1000),
    String(correction.source || 'Card').slice(0, 100)
  ];
  const { request } = await ensureSheetsTabs();
  const range = encodeURIComponent(`'${CORR_TAB}'!A:R`);
  const query = new URLSearchParams({ valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' });
  await request(`/values/${range}:append?${query}`, {
    method: 'POST',
    body: JSON.stringify({ values: [row] })
  });
  try {
    const rows = await correctionRows();
    await updateAccuracy(rows);
  } catch (error) {
    throw new AppError(`Correction was saved, but the AI Accuracy summary could not be refreshed: ${error.message}`, 502);
  }
  return { matched, accuracy: await getAccuracy() };
}

export async function getAccuracy() {
  if (!process.env.GOOGLE_SHEETS_ID) return { all: null, last7: null, url: '' };
  const rows = await correctionRows();
  const since = Date.now() - 7 * 864e5;
  const summarize = (items) => {
    const scores = items.length * 4;
    const matched = items.reduce((total, row) => total + (Number(row[14]) || 0), 0);
    return scores ? { pct: Math.round(matched / scores * 100), scores, videos: items.length } : null;
  };
  return {
    all: summarize(rows),
    last7: summarize(rows.filter((row) => sheetDate(row[0]).getTime() >= since)),
    url: correctionsUrl()
  };
}

async function correctionExamples() {
  if (!process.env.GOOGLE_SHEETS_ID) return '';
  const cache = getStore('content-scout-correction-cache');
  const cached = await cache.get('examples');
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Date.now() - parsed.cachedAt < 5 * 60 * 1000) return parsed.text;
    } catch {
      await cache.delete('examples');
    }
  }
  const rows = (await correctionRows()).reverse();
  const lines = [];
  for (const row of rows) {
    if (lines.length >= 25) break;
    const differences = [];
    for (let index = 0; index < 4; index++) {
      const ai = row[6 + index * 2];
      const team = row[7 + index * 2];
      if (ai !== '' && team !== '' && Number(ai) !== Number(team)) {
        differences.push(`${SCORE_NAMES[index]}: you gave ${ai}, team says ${team}`);
      }
    }
    if (!differences.length) continue;
    let line = `- ${row[2]} (${row[3]}): ${differences.join('; ')}.`;
    if (row[15]) line += ` Team reason: "${String(row[15]).slice(0, 160)}".`;
    if (row[16]) line += ` You had noted: "${String(row[16]).slice(0, 160)}".`;
    lines.push(line);
  }
  const text = lines.join('\n').slice(0, 6000);
  await cache.set('examples', JSON.stringify({ cachedAt: Date.now(), text }));
  return text;
}

export async function getManualRanks() {
  const rows = await readSheet(`'${MANUAL_TAB}'!A:G`);
  return {
    url: correctionsUrl(),
    rows: rows.slice(1).map((row) => {
      const url = String(row[0] || '').trim();
      return {
        url,
        mcat: String(row[1] || '').trim(),
        platform: /instagram\.com/i.test(url) ? 'ig' : 'yt',
        team: {
          production_quality: score135(row[2]),
          hook_strength: score135(row[3]),
          message_usp_clarity: score135(row[4]),
          product_quality: score135(row[5])
        },
        reason: String(row[6] || '')
      };
    }).filter((row) => /youtube\.com|youtu\.be/i.test(row.url)
      && Object.values(row.team).every((score) => score !== ''))
  };
}

export async function aiScore(item = {}) {
  const c = config();
  requireServiceKey(c.gemini, 'Gemini');
  let videoPart;
  let uploaded;
  if (item.platform === 'yt') {
    const id = youtubeVideoId(item.url);
    videoPart = { file_data: { file_uri: `https://www.youtube.com/watch?v=${id}` } };
  } else if (item.platform === 'ig') {
    const video = await downloadReel(item.videoUrl);
    if (video.bytes.length <= MAX_INLINE_VIDEO_BYTES) {
      videoPart = { inline_data: { mime_type: video.type, data: video.bytes.toString('base64') } };
    } else {
      uploaded = await uploadToGemini(video, c.gemini);
      videoPart = { file_data: { mime_type: uploaded.mimeType, file_uri: uploaded.uri } };
    }
  } else {
    throw new AppError('Unknown platform for AI ranking.');
  }

  const examples = await correctionExamples();
  const context = `\n\nMCAT: ${String(item.mcat || '').slice(0, 200)}`
    + `\nPlatform: ${item.platform === 'yt' ? 'YouTube Shorts' : 'Instagram Reels'}`
    + `\nTitle/caption: ${String(item.title || '').slice(0, 1500)}`
    + (c.aiGuide ? `\n\nTEAM SCORING NOTES (from our manual ranking - follow these closely):\n${c.aiGuide}` : '')
    + (examples ? `\n\nPAST CORRECTIONS FROM OUR TEAM (you scored these differently from us; learn from them and score similar videos the way the team did):\n${examples}` : '');
  const body = {
    contents: [{ role: 'user', parts: [videoPart, { text: SCORE_PROMPT + context }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCORE_SCHEMA, temperature: 0 }
  };

  let data;
  try {
    const callModel = (model) => fetchJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { method: 'POST', headers: { 'x-goog-api-key': c.gemini }, body: JSON.stringify(body) },
      120000
    );
    try {
      data = await callModel(c.geminiModel);
    } catch (error) {
      if (!/503|overloaded|high demand|UNAVAILABLE/i.test(error.message)
        || !c.geminiFallback || c.geminiFallback === c.geminiModel) throw error;
      data = await callModel(c.geminiFallback);
      data._usedModel = c.geminiFallback;
    }
  } finally {
    if (uploaded) {
      try {
        await deleteGeminiFile(uploaded.name, c.gemini);
      } catch (error) {
        console.warn('Could not remove temporary Gemini video:', error.message);
      }
    }
  }

  const candidate = data.candidates?.[0];
  if (!candidate) {
    const reason = data.promptFeedback?.blockReason;
    throw new AppError(reason
      ? `Gemini would not review this video (${reason}).`
      : 'Gemini returned no answer for this video.', 502);
  }
  const text = (candidate.content?.parts || []).filter((part) => !part.thought)
    .map((part) => part.text || '').join('').trim()
    .replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  if (!text) throw new AppError(`Gemini returned an empty answer (${candidate.finishReason || 'no reason given'}).`, 502);
  let scores;
  try {
    scores = JSON.parse(text);
  } catch {
    throw new AppError('Gemini answer was not valid JSON.', 502);
  }
  const result = {};
  for (const key of SCORE_KEYS) {
    const number = Math.round(Number(scores[key]));
    if (!Number.isFinite(number)) throw new AppError(`Gemini did not return a score for ${key}.`, 502);
    result[key] = number <= 2 ? 1 : number >= 4 ? 5 : 3;
  }
  result.banned_category = scores.banned_category === 'yes' ? 'yes' : 'no';
  result.mcat_match = scores.mcat_match === 'no' ? 'no' : 'yes';
  result.reason = String(scores.reason || '').slice(0, 600);
  result.tokens = data.usageMetadata?.totalTokenCount || 0;
  result.model = data._usedModel || c.geminiModel;
  result.observations = String(scores.observations || '').slice(0, 1500);
  return result;
}

function getNetlifyStore(name) {
  try {
    return getStore(name);
  } catch (error) {
    throw new AppError(`Netlify storage is unavailable: ${error.message}. Link this project to Netlify for local development.`, 503);
  }
}

export async function enforceRateLimit(category, ip) {
  if (process.env.NETLIFY !== 'true') return;
  const names = {
    search: ['RATE_LIMIT_SEARCH_REQUESTS_PER_HOUR', 40],
    ai: ['RATE_LIMIT_AI_REQUESTS_PER_HOUR', 120],
    correction: ['RATE_LIMIT_CORRECTION_REQUESTS_PER_HOUR', 40],
    read: ['RATE_LIMIT_READ_REQUESTS_PER_HOUR', 1200]
  };
  const [envName, defaultLimit] = names[category] || names.search;
  const configured = Number(process.env[envName]);
  const limit = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : defaultLimit;
  const bucket = Math.floor(Date.now() / 3600000);
  const digest = createHash('sha256')
    .update(`${process.env.NETLIFY_SITE_ID || ''}:${ip || 'unknown'}:${category}`)
    .digest('hex');
  const store = getNetlifyStore('content-scout-rate-limits');
  let current = null;
  try {
    current = JSON.parse(await store.get(digest) || 'null');
  } catch {
    current = null;
  }
  const count = current?.bucket === bucket ? Number(current.count) || 0 : 0;
  if (count >= limit) {
    throw new AppError(`This network has reached its hourly ${category} limit (${limit}). Try again later.`, 429);
  }
  await store.set(digest, JSON.stringify({ bucket, count: count + 1 }));
}

export async function getAiScoreStatus(jobId) {
  const id = String(jobId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError('Invalid AI job ID.');
  const store = getNetlifyStore('content-scout-ai-jobs');
  const value = await store.get(id);
  if (!value) return { status: 'pending' };
  let job;
  try {
    job = JSON.parse(value);
  } catch {
    throw new AppError('The AI scoring result could not be read.', 500);
  }
  if (Date.now() - Number(job.createdAt || 0) > 20 * 60 * 1000) {
    await store.delete(id);
    return { status: 'expired' };
  }
  if (job.status === 'done' || job.status === 'error') await store.delete(id);
  return job;
}

export async function persistAiJob(jobId, status, result) {
  const id = String(jobId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError('Invalid AI job ID.');
  const store = getNetlifyStore('content-scout-ai-jobs');
  await store.set(id, JSON.stringify({
    status,
    createdAt: Date.now(),
    ...(status === 'done' ? { result } : {}),
    ...(status === 'error' ? { error: String(result || 'AI scoring failed.') } : {})
  }));
}

export async function dispatch(action, args = [], context = {}) {
  if (!Array.isArray(args)) throw new AppError('Invalid function arguments.');
  switch (action) {
    case 'getStatus':
      return getStatus();
    case 'ytSearch':
      await enforceRateLimit('search', context.ip);
      return youtubeSearch(args[0], args[1], args[2], args[3]);
    case 'igStart':
      await enforceRateLimit('search', context.ip);
      return instagramStart(args[0], args[1]);
    case 'igPoll':
      await enforceRateLimit('read', context.ip);
      return instagramPoll(args[0]);
    case 'igItems':
      await enforceRateLimit('read', context.ip);
      return instagramItems(args[0]);
    case 'igFollowersStart':
      await enforceRateLimit('search', context.ip);
      return instagramFollowersStart(args[0]);
    case 'igFollowersResult':
      await enforceRateLimit('read', context.ip);
      return instagramFollowersResult(args[0]);
    case 'aiScoreStatus':
      await enforceRateLimit('read', context.ip);
      return getAiScoreStatus(args[0]);
    case 'saveCorrection':
      await enforceRateLimit('correction', context.ip);
      return saveCorrection(args[0]);
    case 'getAccuracy':
      await enforceRateLimit('read', context.ip);
      return getAccuracy();
    case 'getManualRanks':
      await enforceRateLimit('read', context.ip);
      return getManualRanks();
    case 'saveSettings':
      throw new AppError('API keys and shared settings are configured privately in Netlify, not in the app.', 403);
    default:
      throw new AppError('Unknown API operation.');
  }
}
