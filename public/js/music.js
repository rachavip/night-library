/* Music: resilient embedded web players, Subsonic random-play bar as fallback. */
(function () {
  'use strict';

  /* ---------- DOM ---------- */
  var audio = document.getElementById('audio');
  var player = document.getElementById('player');
  var cover = document.getElementById('player-cover');
  var titleEl = document.getElementById('player-title');
  var artistEl = document.getElementById('player-artist');
  var playBtn = document.getElementById('player-play');
  var toggle = document.getElementById('music-toggle');
  var prevBtn = document.getElementById('music-prev');
  var nextBtn = document.getElementById('music-next');
  var volume = document.getElementById('player-volume');
  var panel = document.getElementById('music-panel');
  var frame = document.getElementById('music-frame');
  var panelTitle = document.getElementById('music-panel-title');
  var panelClose = document.getElementById('music-panel-close');
  var serviceSelect = document.getElementById('music-service-select');
  var popoutBtn = document.getElementById('music-popout');
  var reloadBtn = document.getElementById('music-reload');
  var notice = document.getElementById('music-notice');
  var noticeText = document.getElementById('music-notice-text');
  var noticeActions = document.getElementById('music-notice-actions');
  var stateLayer = document.getElementById('music-state');
  var stateTitle = document.getElementById('music-state-title');
  var stateText = document.getElementById('music-state-text');
  var stateActions = document.getElementById('music-state-actions');

  var toastFn = window.nightToast || function () {};

  /* ---------- Subsonic state ---------- */
  var songs = [];
  var index = -1;
  var configured = false;

  /* ---------- embed state ---------- */
  var mode = 'embed';
  var services = [];
  var activeId = '';
  var loginUrl = '';
  var musicUrl = '';
  // 游客模式下服务清单被剥掉了地址，服务名单独记一份给面板标题用。
  var activeName = '';
  var currentUrl = '';
  var probeInfo = null;
  var loadToken = 0;
  var loadTimer = null;
  var state = 'idle';
  var open = false;

  function normalizeUrl(raw) {
    var v = String(raw || '').trim().replace(/\/+$/, '');
    if (!v) return '';
    if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
    return v;
  }

  // Serve the embedded player through our own origin so the transport buttons
  // can reach into it. Cross-origin iframes are opaque to the parent page.
  function proxiedUrl(url) {
    if (!url) return '';
    try {
      var u = new URL(url);
      return '/music-proxy' + (u.pathname === '/' ? '/' : u.pathname) + u.search + u.hash;
    } catch (e) {
      return url;
    }
  }

  function cleanHost(url) {
    try { return new URL(url).host; }
    catch (e) { return String(url || '').replace(/^https?:\/\//, '').split('/')[0]; }
  }

  function activeService() {
    return services.find(function (s) { return s.id === activeId; }) || null;
  }

  function shuffle(list) {
    var out = list.slice();
    for (var i = out.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = out[i]; out[i] = out[j]; out[j] = tmp;
    }
    return out;
  }

  function setVolume(v) {
    audio.volume = Math.max(0, Math.min(1, v));
    volume.value = Math.round(audio.volume * 100);
  }

  /* ---------- Subsonic bar ---------- */
  function show(song) {
    if (!song) return;
    titleEl.textContent = song.title || '未命名曲目';
    artistEl.textContent = [song.artist, song.album].filter(Boolean).join(' · ');
    cover.src = '/api/music/cover/' + encodeURIComponent(song.coverId || song.id) + '?size=120';
    audio.src = '/api/music/stream/' + encodeURIComponent(song.id);
    audio.play().then(function () {
      playBtn.textContent = '❚❚';
      playBtn.setAttribute('aria-label', '暂停');
    }).catch(function () {
      playBtn.textContent = '▶';
      toastFn('浏览器阻止了自动播放，点一下播放按钮即可');
    });
  }

  async function loadRandom() {
    if (!configured) { toastFn('请先在设置里填写音乐服务地址'); return; }
    try {
      var res = await fetch('/api/music/random?size=50');
      var data = await res.json();
      if (!res.ok || !data.songs || !data.songs.length) {
        toastFn((data && data.error) || '音乐服务里没有可播放的歌曲');
        return;
      }
      songs = shuffle(data.songs);
      index = 0;
      player.hidden = false;
      document.body.classList.add('has-player');
      show(songs[0]);
    } catch (e) {
      toastFn('读取歌单失败：' + e.message);
    }
  }

  function step(delta) {
    if (!songs.length) return loadRandom();
    index = (index + delta + songs.length) % songs.length;
    show(songs[index]);
  }

  function hideSubsonic() {
    if (player.hidden) return;
    player.hidden = true;
    document.body.classList.remove('has-player');
    audio.pause();
  }

  /* ---------- embedded player states ---------- */
  function renderActions(container, actions) {
    container.innerHTML = '';
    (actions || []).forEach(function (action) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = action.primary ? 'primary-btn' : 'ghost-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', action.onClick);
      container.appendChild(btn);
    });
  }

  // Blocking states hide the iframe entirely: connecting, unreachable, timeout.
  function setBlockingState(next, title, text, actions) {
    state = next;
    if (!stateLayer) return;
    if (!title) {
      stateLayer.hidden = true;
      return;
    }
    stateLayer.hidden = false;
    stateTitle.textContent = title;
    stateText.textContent = text || '';
    renderActions(stateActions, actions);
  }

  // Soft notices keep the iframe visible so a login page can be used in place.
  function showNotice(text, actions) {
    if (!notice) return;
    notice.hidden = false;
    noticeText.textContent = text;
    renderActions(noticeActions, actions);
  }

  function clearNotice() {
    if (notice) notice.hidden = true;
  }

  function openSettings() {
    closePanel();
    // 首页顶栏没有设置入口了，设置页只能直接访问。这里硬跳过去。
    location.href = '/settings';
  }

  function popout() {
    // 新窗口也走同源代理：直接开原始地址会把内网 IP 露在地址栏里，
    // 域名访问时还可能跨不了域。代理地址和内嵌播放器看到的是同一个页面。
    if (currentUrl) window.open(proxiedUrl(currentUrl), '_blank', 'noopener');
  }

  function sameHost(url) {
    try { return new URL(url).host === new URL(currentUrl).host; }
    catch (e) { return false; }
  }

  function openLogin() {
    var target = normalizeUrl(loginUrl) || currentUrl;
    // 登录页和播放器是同一个服务就走代理；单独配的外部登录地址保持原样。
    if (target) window.open(sameHost(target) ? proxiedUrl(target) : target, '_blank', 'noopener');
  }

  function renderServiceSelect() {
    if (!serviceSelect) return;
    serviceSelect.innerHTML = '';
    services.forEach(function (s) {
      var option = document.createElement('option');
      option.value = s.id;
      option.textContent = s.name || s.id;
      serviceSelect.appendChild(option);
    });
    serviceSelect.value = activeId;
    serviceSelect.hidden = mode !== 'embed' || services.length < 2;
  }

  // The proxied iframe shares this page's origin, so its localStorage IS the
  // page's localStorage. AnyListen's player looks up its credential at
  // IPC_CLIENT_KEY_<serverId> on boot; seeding a server-obtained token there
  // makes the player mount already logged in - no manual password step, even
  // when the shelf is served from the public domain.
  function seedLogin() {
    return fetch('/api/music/token', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d.ok || !d.token || !d.serverId) return;
        var key = 'IPC_CLIENT_KEY_' + d.serverId;
        var existing = null;
        try { existing = localStorage.getItem(key); } catch (e) { return; }
        if (existing) {
          try {
            var cred = JSON.parse(existing);
            // Same token already stored - the player will auto-login by itself.
            if (cred && cred.token === d.token) return;
          } catch (e) { /* bad JSON: fall through and reseed */ }
        }
        localStorage.setItem(key, JSON.stringify({ serverId: d.serverId, serverName: d.serverName || '', token: d.token }));
      })
      .catch(function () { /* 自动登录是锦上添花，失败就走原来的手动登录提示 */ });
  }

  // Probe first, then mount the iframe. A failed probe never leaves a blank frame.
  function probeAndLoad(attempt) {
    var token = ++loadToken;
    clearTimeout(loadTimer);
    setBlockingState('probing', '正在连接音乐服务', cleanHost(currentUrl) + (attempt ? ' · 第 ' + (attempt + 1) + ' 次尝试' : ''));
    clearNotice();
    frame.removeAttribute('src');

    fetch('/api/music/status', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (token !== loadToken) return;
        if (!data.configured) throw new Error('还没有配置音乐服务地址');
        if (!data.ok) throw new Error(data.error || '连接失败');
        probeInfo = data;
        // 先把自动登录的凭证种好，再挂 iframe，页面首帧就是登录态。
        seedLogin().then(function () {
          if (token !== loadToken) return;
          mountFrame(token, attempt);
        });
      })
      .catch(function (e) {
        if (token !== loadToken) return;
        if (attempt < 2 && /超时|连不上|网络|Failed/i.test(e.message)) {
          setTimeout(function () { if (token === loadToken) probeAndLoad(attempt + 1); }, 600);
          return;
        }
        setBlockingState('error', '连不上音乐服务',
          e.message + '。确认 AnyListen 已在 NAS 上用 Docker 部署并启动，再到 设置 → 音乐 核对地址。', [
            { label: '重试', primary: true, onClick: function () { loadCurrent(); } },
            { label: '打开设置', onClick: openSettings }
          ]);
      });
  }

  function mountFrame(token, attempt) {
    setBlockingState(null);
    var settled = false;

    frame.onload = function () {
      if (token !== loadToken || settled) return;
      settled = true;
      clearTimeout(loadTimer);
      var svc = activeService();
      if (probeInfo && probeInfo.loginRequired) {
        showNotice((svc && svc.loginUrl) ? '登录页已在新窗口打开；也可以直接在下方登录。'
          : '这个服务可能需要登录。可直接在下方登录，登录后再点「重新加载」。', [
          { label: '打开登录页', primary: true, onClick: openLogin },
          { label: '重新加载', onClick: function () { loadCurrent(); } }
        ]);
      } else if (probeInfo && !probeInfo.embeddable) {
        showNotice('这个站点设置了嵌入限制。如果下方空白，点「新窗口打开」照常播放。', [
          { label: '新窗口打开', primary: true, onClick: popout }
        ]);
      }
    };

    frame.setAttribute('src', proxiedUrl(currentUrl));

    loadTimer = setTimeout(function () {
      if (token !== loadToken || settled) return;
      settled = true;
      if (attempt < 2) {
        setTimeout(function () { if (token === loadToken) probeAndLoad(attempt + 1); }, 400);
        return;
      }
      setBlockingState('timeout', '播放器加载超时',
        '服务有响应，但页面迟迟没打开。点重试，或改用新窗口播放。', [
          { label: '重试', primary: true, onClick: function () { loadCurrent(); } },
          { label: '新窗口打开', onClick: popout }
        ]);
    }, 12000);
  }

  function loadCurrent() {
    var svc = activeService();
    var url = normalizeUrl((svc && svc.url) || musicUrl);
    if (!url) {
      setBlockingState('error', '音乐需要 AnyListen 服务',
        '音乐播放靠一台额外的服务器提供。请在 NAS 上用 Docker 部署 AnyListen，再到 设置 → 音乐 填入它的地址（例如 http://192.168.0.111:8210），回来点 ♫ 即可。', [
          { label: '打开设置', primary: true, onClick: openSettings }
        ]);
      return;
    }
    currentUrl = url;
    loginUrl = (svc && svc.loginUrl) || '';
    panelTitle.textContent = '♫ ' + ((svc && svc.name) || activeName || cleanHost(url));
    probeAndLoad(0);
  }

  // The player is served through /music-proxy, so it shares our origin and
  // its DOM is readable. Click its own control buttons - no guessing about
  // player state, the player itself decides what play/pause/next means.
  function playerFrameDoc() {
    try { return frame.contentDocument || (frame.contentWindow && frame.contentWindow.document); }
    catch (e) { return null; }
  }

  function clickPlayerLabel(labels) {
    var doc = playerFrameDoc();
    if (!doc) return false;
    for (var i = 0; i < labels.length; i++) {
      var btn = doc.querySelector('[aria-label="' + labels[i] + '"]');
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  // Keep the shelf button in sync with the player's real state by watching
  // for the aria-label flipping between 播放 and 暂停.
  var playObserver = null;
  function watchPlayerState() {
    if (playObserver || !window.MutationObserver) return;
    var doc = playerFrameDoc();
    if (!doc || !doc.body) return;
    playObserver = new MutationObserver(function () {
      var pause = doc.querySelector('[aria-label="暂停"]');
      toggle.textContent = pause ? '❚❚' : '▶';
    });
    playObserver.observe(doc.body, { subtree: true, attributes: true, attributeFilter: ['aria-label'] });
  }

  // —— 音频输出检测 ——
  // 内嵌播放器经 /music-proxy 同源加载，DOM 可读：翻它内部的 audio/video
  // 元素判断有没有真的在出声。有的播放器用 Web Audio 出声、页面里翻不到
  // 媒体元素，所以「暂停按钮出现」也算在放（按钮状态由播放器自己维护）。
  // silent = 没登录框、没在放、也没有任何加载中的歌——多半是后台还没歌。
  function audioOutputState() {
    var doc = playerFrameDoc();
    if (!doc || !doc.body) return 'unreachable';
    if (doc.querySelector('input[type="password"]')) return 'login';
    if (doc.querySelector('[aria-label="暂停"]')) return 'playing';
    var media = doc.querySelectorAll('audio, video');
    for (var i = 0; i < media.length; i++) {
      var m = media[i];
      if (!m.paused && !m.ended) return 'playing';
      if (m.currentSrc || m.src || m.duration > 0) return 'loaded';
    }
    return 'silent';
  }

  var SILENT_HINT = '播放器里还没有歌在放。到音乐后台（AnyListen 页面）添加歌曲并收藏一首，回这里点 ▶ 就有声音了。';
  var silentTimer = null;
  var silentStrikes = 0;
  function watchAudioOutput() {
    if (silentTimer) return;
    silentTimer = setInterval(function () {
      if (!open || mode !== 'embed' || !frame.getAttribute('src')) { silentStrikes = 0; return; }
      var mine = notice && !notice.hidden && noticeText.textContent === SILENT_HINT;
      if (audioOutputState() === 'silent') {
        // 播放器应用自己也要启动几秒，连续两轮都静默才提示，避免刚开面板就弹。
        silentStrikes += 1;
        if (silentStrikes >= 2 && !mine) {
          showNotice(SILENT_HINT, [
            { label: '重新加载', onClick: function () { loadCurrent(); } }
          ]);
        }
      } else {
        silentStrikes = 0;
        if (mine) clearNotice();
      }
    }, 5000);
  }

  function playerControl(action) {
    if (mode !== 'embed') return;
    // The iframe is preloaded silently at startup, so a transport click never
    // needs to open the panel. Only the login prompt will show it if needed.
    var needsLoad = !frame.getAttribute('src');
    if (needsLoad) {
      var url = normalizeUrl((activeService() && activeService().url) || musicUrl);
      if (url) {
        // 这里同样要先种凭证再挂 iframe，播放器首帧才是登录态。
        seedLogin().then(function () { frame.setAttribute('src', proxiedUrl(url)); });
      }
    }
    setTimeout(function () {
      var ok = false;
      if (action === 'play') {
        var doc = playerFrameDoc();
        // If it is already playing, the 暂停 button is showing - clicking the
        // 播放 button would be a no-op, so toggle instead.
        ok = clickPlayerLabel(doc && doc.querySelector('[aria-label="暂停"]') ? ['暂停'] : ['播放', '暂停']);
        // Clicked, but nothing started: logged in with no song selected.
        if (ok) {
          setTimeout(function () {
            var d = playerFrameDoc();
            if (d && !d.querySelector('[aria-label="暂停"]')) {
              toastFn(audioOutputState() === 'silent'
                ? '播放器里还没有歌：到 AnyListen 后台添加歌曲并收藏一首，再点播放就能出声'
                : '已打开播放器，请先选一首歌播放，之后顶栏按钮就能直接控制了');
            }
          }, 500);
        }
      } else if (action === 'prev') {
        ok = clickPlayerLabel(['上一曲']);
      } else if (action === 'next') {
        ok = clickPlayerLabel(['下一曲']);
      }
      if (!ok) {
        // Couldn't reach the player's controls (not logged in, no song picked,
        // or the iframe turned opaque behind an HTTPS reverse proxy so its DOM
        // is unreadable). Always surface the panel: the user can then see the
        // actual state - login box, player, or an error - instead of a button
        // click that appears to do nothing.
        if (!open) openPanel();
        var doc = playerFrameDoc();
        var needsLogin = doc && (doc.querySelector('input[type="password"]') ||
          /登录|login|password/i.test((doc.body ? doc.body.innerText : '').slice(0, 300)));
        toastFn(needsLogin
          ? '请先在音乐面板里登录 AnyListen，再选一首歌收藏或播放，之后顶栏按钮就能直接控制了'
          : '播放器已显示在面板里；首次使用先登录并选一首歌，之后顶栏按钮就能直接控制了');
        try { frame.focus(); } catch (e) { /* ignore */ }
      } else {
        watchPlayerState();
      }
    }, needsLoad ? 2400 : 120);
  }

  function focusPlayer() {
    try { frame.focus(); } catch (e) { /* ignore */ }
  }

  function openPanel() {
    if (mode !== 'embed') return;
    panel.classList.add('is-open');
    panel.removeAttribute('inert');
    panel.setAttribute('aria-hidden', 'false');
    toggle.setAttribute('aria-pressed', 'true');
    open = true;
    // The iframe is already preloaded at startup; reloading it here would
    // reset the player and lose the login state.
    if ((state === 'idle' || state === 'error' || state === 'timeout') && !frame.getAttribute('src')) {
      loadCurrent();
    }
    setTimeout(watchPlayerState, 1200);
    setTimeout(watchAudioOutput, 1600);
  }

  function closePanel() {
    if (!open) return;
    panel.classList.remove('is-open');
    panel.setAttribute('inert', '');
    panel.setAttribute('aria-hidden', 'true');
    toggle.setAttribute('aria-pressed', 'false');
    toggle.textContent = '▶';
    open = false;
    // The iframe stays alive so music keeps playing while browsing books.
  }

  async function switchService(id) {
    if (id === activeId) return;
    try {
      var res = await fetch('/api/music/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: id })
      });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '切换失败');
      var svc = services.find(function (s) { return s.id === id; });
      activeId = data.activeId || id;
      if (svc) svc.url = data.url;
      renderServiceSelect();
      loadCurrent();
      if (data.urlFromEnv) toastFn('当前地址由 compose 指定，网页切换不会覆盖它');
    } catch (e) {
      if (serviceSelect && activeId) serviceSelect.value = activeId;
      toastFn(e.message);
    }
  }

  /* ---------- events ---------- */
  if (prevBtn) prevBtn.addEventListener('click', function () { playerControl('prev'); });
  if (nextBtn) nextBtn.addEventListener('click', function () { playerControl('next'); });

  toggle.addEventListener('click', function () {
    if (mode === 'embed') {
      // Panel closed: open it and start playback in one click.
      // Panel open: the big button toggles play/pause, closing is the × button.
      if (!open) playerControl('play');
      else playerControl('play');
      return;
    }
    if (player.hidden) {
      loadRandom().then(function () {
        toggle.setAttribute('aria-pressed', String(!player.hidden));
      });
    } else {
      hideSubsonic();
      toggle.setAttribute('aria-pressed', 'false');
    }
  });

  panelClose.addEventListener('click', closePanel);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && open) closePanel();
  });
  if (serviceSelect) serviceSelect.addEventListener('change', function (e) { switchService(e.target.value); });
  if (popoutBtn) popoutBtn.addEventListener('click', popout);
  if (reloadBtn) reloadBtn.addEventListener('click', function () { if (state !== 'idle') loadCurrent(); });

  playBtn.addEventListener('click', function () {
    if (!songs.length) return loadRandom();
    if (audio.paused) audio.play(); else audio.pause();
  });

  document.getElementById('player-next').addEventListener('click', function () { step(1); });
  document.getElementById('player-prev').addEventListener('click', function () { step(-1); });
  volume.addEventListener('input', function (e) { setVolume(Number(e.target.value) / 100); });
  audio.addEventListener('play', function () { playBtn.textContent = '❚❚'; });
  audio.addEventListener('pause', function () { playBtn.textContent = '▶'; });
  audio.addEventListener('ended', function () { step(1); });
  audio.addEventListener('error', function () { toastFn('这首歌无法播放，正在跳到下一首'); step(1); });

  /* ---------- public API used by settings.js ---------- */
  /* ---------- read aloud: music steps aside ---------- */
  // 朗读发生在阅读器那个标签页里，两个声音叠在一起谁也听不清。朗读开始时那边
  // 发一条消息过来，这里只做一件事：把正在响的那一首停掉——不弹面板、不提示，
  // 读者并没有要求「关掉音乐」，只是要听书。
  function hushForReading() {
    if (mode === 'embed') {
      var doc = playerFrameDoc();
      if (!doc) return;                                  // 播放器都没加载过，自然没声音
      var pauseBtn = doc.querySelector('[aria-label="暂停"]');
      if (pauseBtn) {
        try { pauseBtn.click(); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (!player.hidden) {
      try { audio.pause(); } catch (e) { /* ignore */ }
      if (playBtn) playBtn.textContent = '▶';
    }
  }

  try {
    if (window.BroadcastChannel) {
      var readChannel = new BroadcastChannel('night-library');
      readChannel.onmessage = function (event) {
        if (event && event.data && event.data.type === 'read-aloud') hushForReading();
      };
    }
  } catch (e) { /* 没有 BroadcastChannel 的浏览器走下面的 storage 事件 */ }

  window.addEventListener('storage', function (event) {
    if (event.key === 'night-library:read-aloud') hushForReading();
  });

  window.nightMusic = {
    configure: function (musicCfg) {
      var cfg = musicCfg || {};
      mode = cfg.mode === 'subsonic' ? 'subsonic' : 'embed';
      services = Array.isArray(cfg.services)
        ? cfg.services.filter(function (s) { return s && normalizeUrl(s.url); })
        : [];
      activeId = cfg.activeId || '';
      if (!activeService()) activeId = services.length ? services[0].id : '';
      var svc = activeService();
      musicUrl = (svc && svc.url) || cfg.url || '';
      loginUrl = (svc && svc.loginUrl) || '';
      activeName = (svc && svc.name) || cfg.activeName || '';
      configured = Boolean(musicUrl);
      if (cfg.volume != null) setVolume(cfg.volume);

      // AnyListen keeps its own login. Say so on the control itself: without
      // a prior login the embedded page shows a password box instead of music.
      toggle.title = mode === 'embed'
        ? '播放 / 暂停（播放器需提前登录一次账号）'
        : (configured ? '随机播放音乐' : '随机播放音乐（先在设置里配置服务）');
      toggle.setAttribute('aria-label', toggle.title);
      if (prevBtn) prevBtn.title = '上一曲（需提前登录AnyListen）';
      if (nextBtn) nextBtn.title = '下一曲（需提前登录AnyListen）';
      renderServiceSelect();

      if (mode === 'embed') {
        hideSubsonic();
        // Preload the player in the background so the first click on the
        // transport bar plays music instead of opening a loading panel.
        var startUrl = normalizeUrl(musicUrl);
        if (startUrl && !open) {
          // 预加载也必须先种自动登录凭证：直接挂 src 得到的是未登录播放器，
          // 点 ♫ 只会看到登录框。先摘掉 src 再异步重挂——刚改过密码时
          // 属性有变化，iframe 才会真正重新加载。
          frame.removeAttribute('src');
          seedLogin().then(function () {
            if (!open) frame.setAttribute('src', proxiedUrl(startUrl));
          });
        }
        // A settings save may have changed the address - reload on next open.
        if (open) loadCurrent();
      } else {
        closePanel();
        clearTimeout(loadTimer);
        ++loadToken;
        frame.removeAttribute('src');
        clearNotice();
        setBlockingState(null);
        state = 'idle';
      }
    },
    loadRandom: loadRandom
  };
})();
