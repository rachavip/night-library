/**
 * 只读访客 + 管理员密码。
 *
 * 为什么需要这个：docker 版一旦通过 Cloudflare Tunnel 暴露到公网，任何拿到
 * 域名的人都能打开书房。不设防的话，他不但能看书，还能改设置、触发重扫、
 * 把书隐藏掉——界面上那些按钮本来是给坐在 NAS 旁边的你准备的。
 *
 * 四条规则，从宽到严：
 *   1. 局域网 / 本机直连 → 视为主人，全放行，不用登录。你在家里不该被打扰。
 *   2. 公网来的 GET，且路径在公开白名单里 → 放行，只能看书。
 *   3. 其余一律要管理员密码。默认拒绝，白名单放行——以后新加的接口默认就是锁着的。
 *   4. 例外，也是最要紧的一条：密码还是默认的 admin 时，只有局域网能改它。
 *      否则任何猜到这个域名的人，输 admin 进来改掉密码，主人自己就再也进不去了。
 *
 * 怎么分清「局域网」和「公网」：
 *   Cloudflare 隧道转进来的请求，来源 IP 是 cloudflared 容器的内网地址，
 *   但它会把真实访客 IP 放在 CF-Connecting-IP 头里。所以判断顺序是——
 *   先看直连方是不是内网；是，才相信它转述的访客 IP。只看 IP 会把所有
 *   公网访客误判成内网；只信 header 又会被伪造。两个一起看才准。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE_NAME = 'nl_admin';

/**
 * 票据有效期。登录一次管三个月——主人自己从外面管书房本来就不该反复输密码，
 * 真正的门槛应该是"第一次证明你是主人"，而不是每次都证明。
 * 改密码会让所有旧票据立刻失效（签名由密码派生）。
 */
const MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
const PASSWORD_FILE = 'admin-password.txt';

/**
 * 首次部署的默认密码。
 * 弱是故意的——好记，好输入，第一次进去就能改。代价是必须强制改密：
 * 没换掉之前，进了 /settings 也只会看到改密页，别的什么都做不了。
 */
const DEFAULT_PASSWORD = 'admin';

/* ---------------- IP 判断 ---------------- */

/** `::ffff:172.18.0.5` → `172.18.0.5`；`::1` → `127.0.0.1` */
function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  // 有些环境会带方括号或端口，例如 [::1]:1234
  ip = ip.replace(/^\[|\]$/g, '');
  const colon = ip.lastIndexOf(':');
  if (colon > -1 && ip.indexOf(':') === colon) ip = ip.slice(0, colon);
  return ip;
}

function isPrivateIp(ip) {
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === 'localhost') return true;
  if (/^127\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  // IPv6 回环与唯一本地地址
  if (ip === '::1' || /^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

/**
 * 判断这个请求是谁发来的。
 * 返回 { ip, local }：local=true 表示来自局域网/本机，视为主人。
 */
function judgeRequest(req) {
  const direct = normalizeIp(
    (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || '',
  );
  const forwarded = normalizeIp(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || '');

  // 直连方是内网（cloudflared 容器 / 宿主机反代），才采信它转述的访客 IP。
  if (isPrivateIp(direct) && forwarded) {
    return { ip: forwarded, local: isPrivateIp(forwarded) };
  }
  return { ip: direct, local: isPrivateIp(direct) };
}

/* ---------------- 密码 ---------------- */

/**
 * 密码来源，按优先级：
 *   1. 环境变量 ADMIN_PASSWORD —— 推荐，docker-compose 里改一行就生效
 *   2. data/admin-password.txt —— 上一次设的（含登录后在界面上改的）
 *   3. 都没有 → 默认 admin，并立刻写进文件
 *
 * 第 3 条一定要落盘，不能只放在内存里：文件存在与否，是"改过没改过"的唯一凭据；
 * 也是忘记密码时的复位开关——删掉它重启，就回到 admin。
 */
function resolvePassword(dataDir, log) {
  const envPassword = String(process.env.ADMIN_PASSWORD || '').trim();
  if (envPassword) return { password: envPassword, source: 'env' };

  const file = path.join(dataDir, PASSWORD_FILE);
  try {
    const saved = String(fs.readFileSync(file, 'utf8') || '').trim();
    if (saved) return { password: saved, source: 'file' };
  } catch (err) {
    // 文件不存在是正常情况：第一次启动。
  }

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, DEFAULT_PASSWORD + '\n', { mode: 0o600 });
  } catch (err) {
    if (log) log('无法写入密码文件：' + err.message);
  }
  return { password: DEFAULT_PASSWORD, source: 'default' };
}

/* ---------------- 会话票据 ---------------- */

/**
 * 票据就是 `到期时间戳.签名`，不建会话表——重启不用清理，也不占内存。
 * 签名密钥由密码派生，所以改密码等于让所有旧票据立刻失效。
 */
function sign(password, exp) {
  return crypto
    .createHmac('sha256', password + '|night-library-admin')
    .update(String(exp))
    .digest('base64url');
}

function issueTicket(password) {
  const exp = Date.now() + MAX_AGE_SECONDS * 1000;
  return exp + '.' + sign(password, exp);
}

function verifyTicket(password, ticket) {
  const m = String(ticket || '').match(/^(\d{1,16})\.([A-Za-z0-9_-]{20,})$/);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = sign(password, exp);
  const got = Buffer.from(m[2]);
  const expect = Buffer.from(want);
  if (got.length !== expect.length) return false;
  return crypto.timingSafeEqual(got, expect);
}

function readCookie(req, name) {
  const raw = String((req.headers && req.headers.cookie) || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) {
      try {
        return decodeURIComponent(part.slice(at + 1).trim());
      } catch (err) {
        return part.slice(at + 1).trim();
      }
    }
  }
  return '';
}

function cookieHeader(ticket) {
  return (
    COOKIE_NAME +
    '=' +
    encodeURIComponent(ticket) +
    '; Path=/; Max-Age=' +
    MAX_AGE_SECONDS +
    '; HttpOnly; SameSite=Lax'
  );
}

function clearCookieHeader() {
  return COOKIE_NAME + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';
}

/* ---------------- 公开白名单 ---------------- */

/**
 * 游客能碰的接口。只放读书真正用到的：看书目、看详情、取封面、取正文、读文件。
 *
 * 刻意不放的：
 *   · /api/settings 之外的配置类      —— 会把内网路径吐出去
 *   · /api/transform/*                —— 转一本 PDF 能把 NAS 的 CPU 吃满
 *   · /api/folders/*                  —— 可以拿来探测服务器上有哪些目录
 *   · /api/book/:id/notes             —— 私人笔记
 *   · /api/reading/*、进度写入        —— 会覆盖主人自己的阅读进度
 *   · /api/rescan                     —— 见上面那条
 */
const PUBLIC_EXACT = new Set([
  '/api/version',
  '/api/version/check',
  '/api/settings',
  '/api/background',
  '/api/stats',
  '/api/books',
  '/api/collections',
  '/api/taste',
  '/api/guestbook',
  '/api/guestbook/captcha',
]);

/** 单本书的只读接口：/api/book/<id>/<动作> */
const PUBLIC_BOOK_ACTION = new Set(['cover', 'text', 'prepare', 'read', 'read.epub', 'file']);

function isPublicPath(method, pathname) {
  const p = String(pathname || '');

  // 登录相关的三个接口必须匿名可达，否则没人能拿到密码后的权限。
  if (p === '/api/auth/status' || p === '/api/auth/login' || p === '/api/auth/logout') return true;

  // 音乐同源代理对游客全放行（任意方法）：播放器的免密登录校验、搜索、
  // 播放操作都是 POST，卡在「游客只读」上，域名访客的播放器就永远停在
  // 登录框（2026-12-04 实测：POST /music-proxy/api/ipc/ah 被 401「需要
  // 管理员密码」拦下）。代理只转发给设置里的音乐服务，鉴权由 AnyListen
  // 自己管，不触及夜读的任何功能与路径。
  if (p === '/music-proxy' || p.startsWith('/music-proxy/')) return true;

  if (method !== 'GET' && method !== 'HEAD') return false;

  // 静态资源（首页、阅读器、css、js、logo）全部公开。
  if (!p.startsWith('/api/')) return true;
  if (PUBLIC_EXACT.has(p)) return true;

  const bookMatch = p.match(/^\/api\/book\/([^/]+)(?:\/([^/]+))?$/);
  if (bookMatch) {
    const action = bookMatch[2];
    if (!action) return true; // 书目详情
    return PUBLIC_BOOK_ACTION.has(action);
  }

  // 音乐的只读接口（封面、状态）。stream 需要它才能播，一并放行。
  if (/^\/api\/music\/(status|random|cover\/[^/]+|stream\/[^/]+)$/.test(p)) return true;
  // 自动登录握手：只返回音乐服务自己的访问令牌，不暴露密码与内网地址，
  // 域名访客也要免密进播放器（v3.24 的本意），一并放行。
  if (p === '/api/music/token') return true;

  return false;
}

/* ---------------- 中间件 ---------------- */

function createAuth(opts) {
  const dataDir = opts.dataDir;
  const log = opts.log || function () {};
  const resolved = resolvePassword(dataDir, log);
  const source = resolved.source;
  const passwordFile = path.join(dataDir, PASSWORD_FILE);

  // 登录后能在界面上改，所以不能是 const。
  let password = resolved.password;

  /** 还在用默认密码吗？是的话任何管理操作都得先让路去改密。 */
  function mustChangePassword() {
    return source !== 'env' && password === DEFAULT_PASSWORD;
  }

  if (mustChangePassword()) {
    log('');
    log('[auth] 管理员密码还是默认的 admin。');
    log('[auth] 只有局域网能改它——外网改不了，免得别人猜到这个域名就把密码抢走。');
    log('[auth] 改法：在家里用浏览器打开 http://<NAS 的局域网地址>:8421/settings');
    log('[auth] 忘记密码：删掉 data/' + PASSWORD_FILE + ' 再重启容器，就回到 admin。');
    log('');
  } else if (source === 'file') {
    log('[auth] 管理员密码取自 data/' + PASSWORD_FILE + '（忘记就删掉它重启，回到 admin）');
  } else {
    log('[auth] 管理员密码取自环境变量 ADMIN_PASSWORD（界面上改不了，改 compose 里那一行）');
  }

  /**
   * 改密码。只写文件，不碰环境变量——env 优先级最高，界面上改了也会被覆盖回去，
   * 所以直接拒绝，而不是给一个"改了但重启就没了"的假成功。
   */
  function changePassword(next, opts) {
    const isLocal = Boolean(opts && opts.isLocal);
    const value = String(next || '').trim();

    // 最要紧的一条，放在所有判断之前：
    // 把默认密码换掉这件事，只允许在局域网内做。
    // 否则任何知道域名的人都能 /settings → 输 admin → 把密码改成他自己的，
    // 你从此被锁在门外，只能跑到 NAS 上删文件才拿得回来。
    if (mustChangePassword() && !isLocal) {
      return {
        ok: false,
        code: 'LOCAL_ONLY',
        error: '默认密码只能在局域网内修改。请在家里连上同一个网络，打开 NAS 的 /settings 改掉它',
      };
    }

    if (source === 'env') {
      return { ok: false, error: '密码由环境变量 ADMIN_PASSWORD 决定，请改 docker-compose.yml 再重启' };
    }
    // 先判这一条：admin 只有 5 位，否则会被「至少 6 位」抢先报错，提示就不准了。
    if (value === DEFAULT_PASSWORD) return { ok: false, error: '不能继续用 admin，换一个' };
    if (value.length < 6) return { ok: false, error: '密码至少 6 位' };

    try {
      fs.writeFileSync(passwordFile, value + '\n', { mode: 0o600 });
    } catch (err) {
      return { ok: false, error: '写不进密码文件：' + err.message };
    }
    // 先落盘再换内存：写失败的话不能把当前会话的密码改掉。
    password = value;
    return { ok: true };
  }

  function isAdmin(req) {
    return verifyTicket(password, readCookie(req, COOKIE_NAME));
  }

  /** 挂到所有 API 路由之前。 */
  function guard(req, res, next) {
    const who = judgeRequest(req);
    req.clientIp = who.ip;
    req.isLocal = who.local;

    // 「能证明自己是主人吗」——家里直连算，外网靠票据。
    // 这跟「有没有管理权」是两件事，下面分开算。
    req.isOwner = who.local || isAdmin(req);

    const needChange = mustChangePassword();

    // 还在用默认密码：管理权全面冻结，不分内外网。
    //   · 外网连「主人」都不算——admin 是公开的，谁都证明得了；
    //   · 本地算主人，但只准做一件事：把密码改掉。
    // 不冻结的话，「必须改密」就成了空话——绕开 /settings 点齿轮照样能删书。
    if (needChange) {
      if (!who.local) req.isOwner = false;
      req.isAdmin = false;
    } else {
      req.isAdmin = req.isOwner;
    }

    // 唯一的口子：改密码本身。是不是本人，在路由里按 isOwner 再查一次。
    if (needChange && req.method === 'POST' && req.path === '/api/auth/change-password') {
      if (!req.isOwner) {
        return res.status(401).json({
          error: '默认密码只能在局域网内修改。请在家里打开 NAS 的 /settings 改掉它',
          localOnly: true,
        });
      }
      return next();
    }

    if (req.isAdmin) return next();
    if (isPublicPath(req.method, req.path)) return next();

    // API 一律回 JSON，让前端能分辨「没登录」和「出错」。
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({
        error: needChange ? '管理员密码还是默认的 admin，先改掉才能管理' : '只读模式：这个操作需要管理员密码',
        readonly: true,
        mustChangePassword: needChange && who.local,
      });
    }
    return res.status(401).send('需要管理员密码');
  }

  return {
    guard,
    isAdmin,
    mustChangePassword,
    changePassword,
    password: function () { return password; },
    statusFor(req) {
      const local = Boolean(req.isLocal);
      const ticket = isAdmin(req);
      const owner = local || ticket;
      const defaultStill = mustChangePassword();
      // 默认密码没改掉之前，谁都没有管理权——本地也没有。
      const admin = defaultStill ? false : owner;
      return {
        admin,
        local,
        // 「能证明是主人」和「有管理权」分开给：前端要据此决定是挂提示条还是挂按钮。
        owner,
        // 前端据此决定要不要显示管理入口：没登录就全藏起来。
        needLogin: !admin,
        // 还没改默认密码、而且这人正是能改的那个（局域网内）→ 首页挂个提示条。
        mustChangePassword: defaultStill && owner,
        // 公网来客、密码仍是默认 → 不要给改密表单，直接告诉他回家改。
        localOnlyChange: defaultStill && !local,
        canChangePassword: source !== 'env',
      };
    },
    login(passwordInput, opts) {
      const isLocal = Boolean(opts && opts.isLocal);
      if (String(passwordInput || '') !== password) {
        return { ok: false, code: 'WRONG', error: '密码不对' };
      }
      // 密码对，但它是公开的 admin，而你在公网——不发票据。
      // 挡的就是「知道域名 → 试 admin → 改掉密码 → 主人进不去」这条路。
      if (mustChangePassword() && !isLocal) {
        return {
          ok: false,
          code: 'LOCAL_ONLY',
          error: '默认密码只能在局域网内修改。请在家里打开 NAS 的 /settings 改掉它',
        };
      }
      return { ok: true };
    },
    issueTicket: () => issueTicket(password),
    cookieHeader,
    clearCookieHeader,
    COOKIE_NAME,
  };
}

module.exports = {
  createAuth,
  judgeRequest,
  normalizeIp,
  isPrivateIp,
  isPublicPath,
  DEFAULT_PASSWORD,
  COOKIE_NAME,
};
