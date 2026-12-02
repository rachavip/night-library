/*
 * Subsonic-compatible client (Navidrome / Airsonic / Subsonic / Gonic ...).
 * The browser never talks to the music server directly: this module proxies
 * it, which avoids CORS and keeps credentials inside the container.
 */
const crypto = require('crypto');

function normalizeBase(raw) {
  let url = String(raw || '').trim();
  if (!url) throw new Error('还没有填写音乐服务地址');
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  let parsed;
  try { parsed = new URL(url); } catch (e) { throw new Error('音乐服务地址格式不对：' + url); }
  if (!parsed.hostname) throw new Error('音乐服务地址缺少主机名或 IP');
  return parsed.origin + parsed.pathname.replace(/\/$/, '');
}

function authParams(music) {
  const params = { u: music.user || 'admin', v: '1.16.1', c: 'NightLibrary', f: 'json' };
  if (music.password) {
    const salt = crypto.randomBytes(8).toString('hex');
    params.s = salt;
    params.t = crypto.createHash('md5').update(music.password + salt).digest('hex');
  } else if (music.token) {
    params.s = music.salt || '';
    params.t = music.token;
  }
  return params;
}

function buildUrl(music, endpoint, extra) {
  const base = normalizeBase(music.url);
  const query = new URLSearchParams({ ...authParams(music), ...(extra || {}) });
  return base + '/rest/' + endpoint + '.view?' + query.toString();
}

async function call(music, endpoint, extra) {
  const url = buildUrl(music, endpoint, extra);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error('音乐服务返回 HTTP ' + res.status);
    const data = await res.json();
    const payload = data['subsonic-response'];
    if (!payload) throw new Error('响应不是 Subsonic 格式');
    if (payload.status === 'failed') {
      throw new Error((payload.error && payload.error.message) || '音乐服务拒绝了请求');
    }
    return payload;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('连接音乐服务超时');
    if (e instanceof TypeError) throw new Error('连不上音乐服务，请检查 IP、端口和容器网络');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function ping(music) {
  const payload = await call(music, 'ping');
  return { ok: true, version: payload.version || '', type: payload.type || 'Subsonic' };
}

function normalizeSong(song) {
  return {
    id: String(song.id || ''),
    title: String(song.title || '未命名曲目'),
    artist: String(song.artist || '未知艺术家'),
    album: String(song.album || ''),
    coverId: song.coverArt != null ? String(song.coverArt) : '',
    duration: Number(song.duration) || 0
  };
}

async function randomSongs(music, size) {
  const payload = await call(music, 'getRandomSongs', { size: String(size || 40) });
  const list = (payload.randomSongs && payload.randomSongs.song) || [];
  return list.map(normalizeSong).filter(song => song.id);
}

function streamUrl(music, id) {
  return buildUrl(music, 'stream', { id: String(id) });
}

function coverUrl(music, id, size) {
  return buildUrl(music, 'getCoverArt', { id: String(id), size: String(size || 160) });
}

/* ---------- embedded web player reachability ---------- */

function getHeader(headers, name) {
  if (headers && typeof headers.get === 'function') return headers.get(name) || '';
  return (headers && headers[name]) || '';
}

// The server cannot run the browser's frame policy, but response headers give
// a reliable early warning. We report it instead of hard-blocking the iframe:
// a reverse proxy may still let the page through.
function inspectFramePolicy(headers) {
  const xfo = String(getHeader(headers, 'x-frame-options')).trim().toLowerCase();
  if (xfo === 'deny' || xfo === 'sameorigin' || xfo === 'same-origin') {
    return { embeddable: false, blockReason: 'x-frame-options' };
  }
  const csp = String(getHeader(headers, 'content-security-policy'));
  const m = csp.match(/frame-ancestors\s+([^;]+)/i);
  if (m && !/(^|\s)\*(\s|$)/.test(m[1])) {
    return { embeddable: false, blockReason: 'csp' };
  }
  return { embeddable: true, blockReason: null };
}

function embedHint(embeddable, loginRequired) {
  if (!embeddable && loginRequired) return '这个站点限制了嵌入，也可能要求登录。点「新窗口打开」登录后照常播放最稳。';
  if (!embeddable) return '站点设置了嵌入限制。如果下方空白，点「新窗口打开」照常播放。';
  if (loginRequired) return '服务可能要求登录。打开登录页登录后，回来点「重新加载」即可带上登录状态。';
  return '已连接，可以直接听歌。';
}

/* Generic reachability check for embedded web players (AnyListen etc.). */
async function probe(rawUrl) {
  const url = normalizeBase(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (res.status >= 400 && res.status !== 401 && res.status !== 403) {
      throw new Error('网页播放器返回 HTTP ' + res.status);
    }
    const html = await res.text();
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = m ? m[1].trim().slice(0, 80) : '网页播放器';
    const policy = inspectFramePolicy(res.headers);
    const head = html.slice(0, 20000);
    const looksLikeLogin = /(login|sign\s*in|登录|登錄)/i.test(title) ||
      /<input[^>]+type=["']password["']/i.test(head);
    const loginRequired = res.status === 401 || res.status === 403 || looksLikeLogin;
    return {
      ok: true, type: 'embed', url, title, status: res.status,
      embeddable: policy.embeddable,
      blockReason: policy.blockReason,
      loginRequired: Boolean(loginRequired),
      hint: embedHint(policy.embeddable, Boolean(loginRequired))
    };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('连接超时，请检查 IP 和端口');
    if (e instanceof TypeError) throw new Error('连不上这个地址，请检查 IP、端口和容器网络');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- AnyListen auto-login ----------
 *
 * AnyListen（web server 版）在设了 LOGIN_PWD 后，网页播放器要先用密码握手
 * 才能连上它的 IPC 通道。协议（从它前端 view-main.ipc 模块逆向，实测通过）：
 *   1. GET  /api/ipc/id  -> "OjppZDo6-<serverId>"，拿到服务实例 id
 *   2. POST /api/ipc/ah  请求头 m = sha256hex(密码+盐)、s = 盐
 *      -> 200，响应体 "Hello~::^-^::~v1~\n<服务名>"，响应头 token = JWT
 *   3. 之后所有 IPC 请求（含 /api/ipc/socket?m=<token>）都带这个 token
 *
 * 播放器前端把凭证存在 localStorage 的 IPC_CLIENT_KEY_<serverId> 里。
 * /music-proxy 让 iframe 和夜读同源，所以服务端握手拿到的 token 只要写进
 * 这份 localStorage，播放器页面一加载就带着登录态，免手动输密码。
 */

const ANYLISTEN_ID_PREFIX = 'OjppZDo6-';
const ANYLISTEN_HELLO = 'Hello~::^-^::~v1~';

function fetchWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function anyListenAuth(rawUrl, password) {
  const base = normalizeBase(rawUrl);
  const idRes = await fetchWithTimeout(base + '/api/ipc/id', {}, 8000);
  const idText = (await idRes.text()).trim();
  if (idRes.status !== 200 || !idText.startsWith(ANYLISTEN_ID_PREFIX)) {
    throw new Error('这不是 AnyListen 服务（或版本过旧），无法自动登录');
  }
  const serverId = idText.slice(ANYLISTEN_ID_PREFIX.length);

  const readHello = bodyText => {
    const name = bodyText ? String(bodyText).split('\n')[1] : '';
    return { serverName: decodeURIComponent(name || '').slice(0, 80) };
  };

  // 没填密码：先探测服务是否本来就不需要登录（裸握手能过就拿 token）。
  if (!password) {
    const bare = await fetchWithTimeout(base + '/api/ipc/ah', { method: 'POST' }, 8000);
    const body = await bare.text();
    if (bare.status === 200 && body.startsWith(ANYLISTEN_HELLO)) {
      return { serverId, requiresPassword: false, token: bare.headers.get('token') || '', ...readHello(body) };
    }
    return { serverId, requiresPassword: true, token: '', serverName: '' };
  }

  const salt = crypto.randomBytes(8).toString('hex');
  const m = crypto.createHash('sha256').update(String(password) + salt).digest('hex');
  const res = await fetchWithTimeout(base + '/api/ipc/ah', { method: 'POST', headers: { m, s: salt } }, 8000);
  const body = await res.text();
  const token = res.headers.get('token') || '';
  if (res.status !== 200 || !body.startsWith(ANYLISTEN_HELLO) || !token) {
    throw new Error('AnyListen 自动登录失败：访问密码和部署时设的 LOGIN_PWD 一致吗？');
  }
  return { serverId, requiresPassword: true, token, ...readHello(body) };
}

module.exports = { ping, probe, randomSongs, streamUrl, coverUrl, normalizeBase, anyListenAuth };
