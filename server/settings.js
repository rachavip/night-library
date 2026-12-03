/*
 * Persisted UI settings: system name, subtitle, theme, background, music server.
 * Stored in DATA_DIR/settings.json. Only known keys are merged in to avoid
 * arbitrary data sneaking into the config.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

// Web players the drawer knows how to embed. Only services with a URL show up
// in the switcher, so an empty preset never becomes a dead menu item.
const MUSIC_SERVICES = [
  { id: 'anylisten', name: 'AnyListen', url: 'http://192.168.0.111:9500', loginUrl: '', password: '' },
  { id: 'music-dl', name: 'music-dl', url: '', loginUrl: '', password: '' },
  { id: 'songloft', name: 'Songloft', url: '', loginUrl: '', password: '' },
  { id: 'melodyhub', name: 'MelodyHub', url: '', loginUrl: '', password: '' },
  { id: 'solara', name: 'Solara 光域', url: '', loginUrl: '', password: '' }
];

const DEFAULTS = {
  systemName: '夜读',
  subtitle: '我的书房',
  // 品牌名里「橘底黑字」那一块框几个字。'auto' 按名字长度对半（夜读 1+1、
  // 听风静心 2+2），也可以写死 '1'/'2'/'3' 只框末尾几个字，'none' 则整串白字。
  // 有人就是想让某个字单独跳出来（「心」是重点），这种事不该由代码替人决定。
  brandTail: 'auto',
  // 品牌强调色（描边框 + 橘底块）。空 = 跟随主题的 --amber。
  brandColor: '',
  // 品牌名字体 / 副标题字体。空 = 跟随全局排版。
  brandFont: '',
  subFont: '',
  theme: 'night',
  typeface: 'kai',
  textEffect: 'soft',
  // GitHub personal access token for the guestbook. Stored only in
  // DATA_DIR/settings.json, never in the image or in the repository.
  guestbookToken: '',
  folders: [],
  // focus 是背景图的取景位置，百分比（0–100，50 即居中）。封面铺满整页时，
  // 比例不一致的图一定会被裁，这个值决定留下哪一块。
  background: { enabled: false, data: '', blur: 0, dim: 0.55, focus: { x: 50, y: 50 } },
  // Scan schedule is editable in the settings drawer. compose env vars can
  // still force a value for declarative NAS deploys; otherwise the saved
  // value wins. intervalMinutes 0 means scheduled scans are off.
  scan: { onStart: true, intervalMinutes: 60 },
  // AnyListen is embedded as a web page by default - it already has its own
  // player UI, so no audio proxy is needed. "subsonic" keeps the lightweight
  // random-play bar for Navidrome-style servers.
  // Pre-filled with the owner's AnyListen address. Overridable by MUSIC_URL in
  // compose or by the settings drawer. Priority: env > saved value > default.
  music: {
    mode: 'embed', enabled: false,
    url: 'http://192.168.0.111:9500',
    user: '', password: '', volume: 0.8,
    activeId: 'anylisten',
    services: clone(MUSIC_SERVICES)
  }
};

// Environment overrides applied after loading settings.json. Priority:
//   env var > saved settings.json > DEFAULTS
// MUSIC_URL / MUSIC_MODE let a NAS compose file declare the music service
// declaratively, so the address can be changed without touching the database.
function applyEnv(settings, env) {
  const out = clone(settings);
  const e = env || {};
  const url = cleanString(e.MUSIC_URL, 300, '');
  const mode = cleanString(e.MUSIC_MODE, 20, '');
  if (url) {
    out.music.url = url;
    const list = Array.isArray(out.music.services) ? out.music.services : (out.music.services = []);
    const active = list.find(s => s.id === out.music.activeId);
    if (active) active.url = url;
    else if (list.length) list[0].url = url;
  }
  if (MUSIC_MODES.has(mode)) out.music.mode = mode;
  out.music.urlFromEnv = Boolean(url);

  // Scan schedule: env wins when explicitly set, same priority as music.
  const scanOn = cleanString(e.SCAN_ON_START, 4, '');
  if (scanOn === '0' || scanOn === '1') out.scan.onStart = scanOn === '1';
  out.scan.onStartFromEnv = scanOn === '0' || scanOn === '1';
  const intervalRaw = cleanString(e.SCAN_INTERVAL_MINUTES, 10, '');
  const interval = intervalRaw === '' ? null : clampInterval(intervalRaw, null);
  if (interval !== null) out.scan.intervalMinutes = interval;
  out.scan.intervalFromEnv = interval !== null;
  return out;
}

const MUSIC_MODES = new Set(['embed', 'subsonic']);

// Normalize a list of folder paths. Absolute POSIX paths (the NAS/container
// view) and Windows drive paths (local development) are accepted. Relative
// paths and .. are rejected. Duplicates and empty values are dropped.
function isAbsolute(p) {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}
function cleanFolders(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    let p = cleanString(item, 600, '');
    if (!p) continue;
    p = p.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!isAbsolute(p) || p.includes('..')) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

const THEMES = new Set(['night', 'paper', 'ink', 'tide']);
// 字体风格与配色主题正交：同一套配色可以配四种排版。值对应 tokens.css 里的
// :root[data-typeface="..."]，默认 kai 直接写在 :root 上。
const TYPEFACES = new Set(['kai', 'song', 'sans', 'li']);
const TEXT_EFFECTS = new Set(['soft', 'crisp', 'off']);
// 品牌高亮块的字数：auto 跟名字长度对半，其余是写死的字数，none 为不加底色。
const BRAND_TAILS = new Set(['auto', '1', '2', '3', 'none']);
// 品牌名与副标题的字体。空串 = 跟随全局排版（tokens.css 里 data-typeface 定的那套）；
// 其余值对应 tokens.css 的 --kai / --serif / --sans / --li 四族字体。
const BRAND_FONTS = new Set(['kai', 'song', 'sans', 'li']);
// 品牌强调色只认 #RRGGBB；空串 = 跟随主题的 --amber（主题切换时跟着变）。
const BRAND_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function file(cfg) {
  return path.join(cfg.dataDir, 'settings.json');
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

// Minutes between automatic scans. 0 turns the timer off; fractions are kept
// (useful for short test intervals) and 10080 (7 days) is the upper bound.
function clampInterval(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, 10080);
}

function cleanString(value, max, fallback) {
  const s = String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, '').trim();
  return s ? s.slice(0, max) : fallback;
}

const SERVICE_ID = /^[A-Za-z0-9_-]{1,40}$/;

// Returns null when the field was not supplied, so merge() can leave it alone.
function cleanServices(value, fallback) {
  if (!Array.isArray(value)) return fallback ? clone(fallback) : null;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const id = cleanString(item.id, 40, '');
    if (!SERVICE_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: id,
      name: cleanString(item.name, 40, id),
      url: cleanString(item.url, 300, ''),
      loginUrl: cleanString(item.loginUrl, 300, ''),
      // 网页播放器自己的访问密码（如 AnyListen 部署时的 LOGIN_PWD）。只在
      // 服务端自动登录时用，绝不回传明文给浏览器（forBrowser 会脱敏）。
      password: String(item.password == null ? '' : item.password).slice(0, 200)
    });
  }
  return out;
}

function cleanActiveId(value, services) {
  const id = cleanString(value, 40, '');
  if (id && services.some(s => s.id === id && s.url)) return id;
  const first = services.find(s => s.url);
  return first ? first.id : '';
}

// 取景位置：两个 0–100 的百分比，保留一位小数。缺一项就沿用旧值。
function cleanFocus(value, fallback) {
  const base = fallback || { x: 50, y: 50 };
  if (!value || typeof value !== 'object') return { x: base.x, y: base.y };
  const round = n => Math.round(n * 10) / 10;
  return {
    x: round(clamp(value.x, 0, 100, base.x)),
    y: round(clamp(value.y, 0, 100, base.y))
  };
}

async function load(cfg) {
  try {
    const raw = JSON.parse(await fsp.readFile(file(cfg), 'utf8'));
    const out = clone(DEFAULTS);
    out.systemName = cleanString(raw.systemName, 40, DEFAULTS.systemName);
    out.subtitle = cleanString(raw.subtitle, 60, DEFAULTS.subtitle);
    if (BRAND_TAILS.has(String(raw.brandTail))) out.brandTail = String(raw.brandTail);
    if (BRAND_COLOR_RE.test(String(raw.brandColor || ''))) out.brandColor = String(raw.brandColor).toLowerCase();
    else out.brandColor = '';
    if (BRAND_FONTS.has(String(raw.brandFont))) out.brandFont = String(raw.brandFont);
    else out.brandFont = '';
    if (BRAND_FONTS.has(String(raw.subFont))) out.subFont = String(raw.subFont);
    else out.subFont = '';
    if (THEMES.has(raw.theme)) out.theme = raw.theme;
    if (TYPEFACES.has(raw.typeface)) out.typeface = raw.typeface;
    if (TEXT_EFFECTS.has(raw.textEffect)) out.textEffect = raw.textEffect;
    out.guestbookToken = cleanString(raw.guestbookToken, 200, '');
    const folders = cleanFolders(raw.folders);
    out.folders = (folders !== null && folders.length) ? folders : [cfg.booksDir];
    const bg = raw.background || {};
    out.background.enabled = Boolean(bg.enabled);
    out.background.data = cleanString(bg.data, 500, '');
    out.background.blur = clamp(bg.blur, 0, 20, 0);
    out.background.dim = clamp(bg.dim, 0, 0.9, 0.55);
    out.background.focus = cleanFocus(bg.focus);
    const scan = raw.scan || {};
    if (Object.prototype.hasOwnProperty.call(scan, 'onStart')) out.scan.onStart = Boolean(scan.onStart);
    out.scan.intervalMinutes = clampInterval(scan.intervalMinutes, DEFAULTS.scan.intervalMinutes);
    const music = raw.music || {};
    out.music.mode = MUSIC_MODES.has(music.mode) ? music.mode : 'embed';
    out.music.enabled = Boolean(music.enabled);
    out.music.services = cleanServices(music.services, MUSIC_SERVICES);
    out.music.activeId = cleanActiveId(music.activeId, out.music.services);
    // Older settings.json had no services list - keep its url as the active one.
    const savedUrl = cleanString(music.url, 300, '');
    const active = out.music.services.find(s => s.id === out.music.activeId);
    if (savedUrl && active) active.url = savedUrl;
    out.music.url = active ? active.url : (savedUrl || DEFAULTS.music.url);
    out.music.user = cleanString(music.user, 120, '');
    out.music.password = String(music.password == null ? '' : music.password).slice(0, 200);
    out.music.volume = clamp(music.volume, 0, 1, 0.8);
    return out;
  } catch (e) {
    const fresh = clone(DEFAULTS);
    fresh.folders = [cfg.booksDir];
    return fresh;
  }
}

async function save(cfg, settings) {
  await fsp.mkdir(cfg.dataDir, { recursive: true });
  await fsp.writeFile(file(cfg), JSON.stringify(settings, null, 2), 'utf8');
  return settings;
}

/* Merge user input into current settings. A masked password keeps the old one. */
function merge(current, input) {
  const out = clone(current);
  const src = input || {};
  if (Object.prototype.hasOwnProperty.call(src, 'systemName')) {
    out.systemName = cleanString(src.systemName, 40, DEFAULTS.systemName);
  }
  if (Object.prototype.hasOwnProperty.call(src, 'subtitle')) {
    out.subtitle = cleanString(src.subtitle, 60, DEFAULTS.subtitle);
  }
  if (BRAND_TAILS.has(String(src.brandTail))) out.brandTail = String(src.brandTail);
  if (Object.prototype.hasOwnProperty.call(src, 'brandColor')) {
    out.brandColor = BRAND_COLOR_RE.test(String(src.brandColor || '')) ? String(src.brandColor).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(src, 'brandFont')) {
    out.brandFont = BRAND_FONTS.has(String(src.brandFont)) ? String(src.brandFont) : '';
  }
  if (Object.prototype.hasOwnProperty.call(src, 'subFont')) {
    out.subFont = BRAND_FONTS.has(String(src.subFont)) ? String(src.subFont) : '';
  }
  if (THEMES.has(src.theme)) out.theme = src.theme;
  if (TYPEFACES.has(src.typeface)) out.typeface = src.typeface;
  if (TEXT_EFFECTS.has(src.textEffect)) out.textEffect = src.textEffect;
  // "********" means the browser kept the masked token; don't overwrite it.
  if (Object.prototype.hasOwnProperty.call(src, 'guestbookToken') && src.guestbookToken !== '********') {
    out.guestbookToken = cleanString(src.guestbookToken, 200, '');
  }
  const folders = cleanFolders(src.folders);
  if (folders !== null) out.folders = folders;

  const bg = src.background || {};
  if (Object.prototype.hasOwnProperty.call(bg, 'enabled')) out.background.enabled = Boolean(bg.enabled);
  if (Object.prototype.hasOwnProperty.call(bg, 'data')) out.background.data = cleanString(bg.data, 500, '');
  if (Object.prototype.hasOwnProperty.call(bg, 'blur')) out.background.blur = clamp(bg.blur, 0, 20, 0);
  if (Object.prototype.hasOwnProperty.call(bg, 'dim')) out.background.dim = clamp(bg.dim, 0, 0.9, 0.55);
  if (Object.prototype.hasOwnProperty.call(bg, 'focus')) {
    out.background.focus = cleanFocus(bg.focus, out.background.focus);
  }

  const scan = src.scan || {};
  if (Object.prototype.hasOwnProperty.call(scan, 'onStart')) out.scan.onStart = Boolean(scan.onStart);
  if (Object.prototype.hasOwnProperty.call(scan, 'intervalMinutes')) {
    out.scan.intervalMinutes = clampInterval(scan.intervalMinutes, out.scan.intervalMinutes);
  }

  const music = src.music || {};
  if (MUSIC_MODES.has(music.mode)) out.music.mode = music.mode;
  if (Object.prototype.hasOwnProperty.call(music, 'enabled')) out.music.enabled = Boolean(music.enabled);
  if (Object.prototype.hasOwnProperty.call(music, 'url')) out.music.url = cleanString(music.url, 300, '');
  const services = cleanServices(music.services, null);
  if (services !== null) {
    // 浏览器端看到的是脱敏后的 "********"——原样传回来时保留真实密码。
    const prev = Array.isArray(current.music && current.music.services) ? current.music.services : [];
    for (const svc of services) {
      if (svc.password === '********') {
        const old = prev.find(p => p && p.id === svc.id);
        svc.password = old ? String(old.password || '') : '';
      }
    }
    out.music.services = services;
    out.music.activeId = cleanActiveId(music.activeId, services);
    const active = services.find(s => s.id === out.music.activeId);
    if (active && active.url) out.music.url = active.url;
  }
  if (Object.prototype.hasOwnProperty.call(music, 'user')) out.music.user = cleanString(music.user, 120, '');
  if (Object.prototype.hasOwnProperty.call(music, 'password') && music.password !== '********') {
    out.music.password = String(music.password || '').slice(0, 200);
  }
  if (Object.prototype.hasOwnProperty.call(music, 'volume')) out.music.volume = clamp(music.volume, 0, 1, 0.8);
  return out;
}

function forBrowser(settings) {
  const out = clone(settings);
  if (out.music.password) out.music.password = '********';
  if (out.guestbookToken) out.guestbookToken = '********';
  // 网页播放器的访问密码只在服务端自动登录时用，浏览器永远只看到掩码。
  if (Array.isArray(out.music.services)) {
    out.music.services = out.music.services.map(function (s) {
      if (s && s.password) s.password = '********';
      return s;
    });
  }
  return out;
}

/**
 * 给游客看的设置：能渲染页面，但看不出你家的底细。
 *
 * 这个接口是不用登录就能访问的——主题、副标题、背景图这些前端必须拿到，
 * 否则页面画不出来。但 folders 是你 NAS 上的绝对路径，music.url 是内网
 * IP 加端口，这两样一旦公开，等于把家里的网络结构贴在门上。
 */
function forGuest(settings) {
  const out = forBrowser(settings);
  delete out.folders;
  if (out.music) {
    delete out.music.user;
    // 前端挂播放器只需要路径部分：music.js 的 proxiedUrl() 取
    // pathname/search/hash 拼成 /music-proxy/... 同源地址，主机名从头到尾
    // 用不上。所以这里把内网 IP 和端口换成占位主机，路径原样保留——
    // 域名访客照样能挂载播放器，内网结构依然不外泄（3.15 起地址被整个
    // 删掉，域名版音乐面板一直弹「未配置」，2026-12-03 修复）。
    const active = Array.isArray(out.music.services)
      ? out.music.services.find(s => s && s.id === out.music.activeId)
      : null;
    const realUrl = (active && active.url) || out.music.url || '';
    out.music.activeName = (active && active.name) || '';
    delete out.music.url;
    try {
      const u = new URL(realUrl);
      out.music.url = 'http://music.proxy' + (u.pathname === '/' ? '/' : u.pathname) + u.search + u.hash;
    } catch (e) { /* 没配置地址就保持删除，前端照常弹「未配置」提示 */ }
    // 播放器的服务清单只留 id 和名字，地址由服务端代理转发，前端用不着。
    if (Array.isArray(out.music.services)) {
      out.music.services = out.music.services.map(function (s) {
        return { id: s && s.id, name: (s && s.name) || '' };
      });
    }
  }
  return out;
}

module.exports = {
  DEFAULTS,
  THEMES,
  TYPEFACES,
  clone,
  load,
  save,
  merge,
  applyEnv,
  forBrowser,
  forGuest
};
