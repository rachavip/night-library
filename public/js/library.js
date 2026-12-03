(function () {
  'use strict';

  var state = {
    // 默认按「猜你想看」排：书名高频词越热的那一类越靠前，搜过的词再加权。
    sort: 'guess', order: 'desc', q: '', format: '',
    view: 'grid', status: '', shelf: '',
    // '' = the shelf people expect (hidden books left out), 'only' = the hidden
    // pile itself, 'all' = everything including it.
    hidden: '',
    selecting: false,
    selected: new Set()
  };
  var shelf = document.getElementById('shelf');
  var filters = document.getElementById('filters');
  var empty = document.getElementById('empty');
  var toastEl = document.getElementById('toast');
  var rescanBtn = document.getElementById('rescan');
  var selectModeBtn = document.getElementById('select-mode');
  var railStates = document.getElementById('rail-states');
  var railSeries = document.getElementById('rail-series');
  var railSeriesReset = document.getElementById('rail-series-reset');
  var batchBar = document.getElementById('batch-bar');
  var batchCount = document.getElementById('batch-count');
  var seriesPicker = document.getElementById('series-picker');
  var seriesPickerList = document.getElementById('series-picker-list');
  var seriesPickerHint = document.getElementById('series-picker-hint');
  var seriesPickerNew = document.getElementById('series-picker-new');
  var seriesNewHint = document.getElementById('series-new-hint');
  var seriesNewName = document.getElementById('series-new-name');
  // 同一个面板干两件事：'add' 保留原归属，'move' 只留目标那一组。
  var pickerMode = 'add';
  var continueBox = document.getElementById('continue');
  var continueMain = document.getElementById('continue-main');
  var continueImg = document.getElementById('continue-img');
  var continueTitle = document.getElementById('continue-title');
  var continueAuthor = document.getElementById('continue-author');
  var continueFill = document.getElementById('continue-fill');
  var continueMeta = document.getElementById('continue-meta');
  var continueList = document.getElementById('continue-list');
  var readingLine = document.getElementById('reading-line');
  var rail = document.getElementById('rail');
  var layoutEl = document.getElementById('layout');
  var formats = {};
  var visibleFormats = {};
  var hiddenFormats = {};
  var hiddenCount = 0;
  // 「藏书 N 册」说的是书库里一共多少份书（含收起的）——归并只是把同一本书的
  // 几份并到一张封面下，份没删，4 份还是 4 册。书架默认视图和格式条最前面那个
  // 「全部（不含隐藏）」说的是现在能看见多少，两个数不一样才是对的。
  var totalCount = 0;
  var booksById = {};
  var shelves = [];
  // Auto series are derived from titles; `mutedCount` counts the ones the
  // reader folded away, so the rail can offer a way back.
  var mutedCount = 0;
  // 只有读者拖动过才有值；为空时左栏按名称升序排。
  var seriesOrder = [];
  var lastBooks = [];
  var summary = null;
  var toastTimer;
  var lastScannedAt = null;
  var lastCount = -1;
  var lastScanning = null;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2800);
  }

  window.nightToast = toast;
  window.nightBooks = { refresh: function () { renderStats(); renderBooks(); } };

  async function api(url, options) {
    var res = await fetch(url, options);
    if (!res.ok) {
      var payload = null;
      try { payload = await res.json(); } catch (e) { /* 非 JSON 错误页 */ }
      // 409 会带回「撞上哪个分组」，交给调用方决定合并还是放弃。
      var err = new Error((payload && payload.error) || ('请求失败 ' + res.status));
      if (payload) {
        if (payload.code) err.code = payload.code;
        if (payload.match) err.match = payload.match;
      }
      throw err;
    }
    return res.json();
  }

  function send(url, method, body) {
    return api(url, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  }

  function pct(book) {
    var p = book.progress && book.progress.percent;
    return typeof p === 'number' ? Math.round(p * 100) : 0;
  }

  function coverUrl(book) {
    return '/api/book/' + esc(book.id) + '/cover' + (book.coverFile ? '?v=' + esc(book.coverFile) : '');
  }

  // 同一本书的多种格式在服务端已经并成一条，这里把 formats 全列出来：
  // 一个封面右上角挂「EPUB / PDF」，点进去默认打开排最前的那个。
  // 同一格式有两份以上时（同一本书的「大字号版」和「小字号版」两个 PDF）
  // 不展开成 PDF(1)/PDF(2)——那样一本合集能挂到六个角标，把封面糊掉一半。
  // 角标只报「有几种、每种几份」，具体挑哪一份在详情面板里点。
  function formatLabels(book) {
    var list = (book.formats && book.formats.length) ? book.formats : [book.format];
    var vs = book.variants || [];
    var counts = {};
    vs.forEach(function (v) { counts[v.format] = (counts[v.format] || 0) + 1; });
    return list.map(function (f) {
      var n = counts[f] || 1;
      return String(f || '').toUpperCase() + (n > 1 ? '×' + n : '');
    });
  }

  function formatTags(book) {
    return '<span class="format-tags">' + formatLabels(book).map(function (s) {
      return '<span class="format-tag">' + esc(s) + '</span>';
    }).join('') + '</span>';
  }

  // 没手动挑过时默认开哪份，按设备分：窄屏（手机）开 EPUB——重排版、字号
  // 可调，小屏看着舒服；宽屏（电脑）开 PDF——第一页出得快、扫描插图清楚。
  // 宽屏没有 PDF 就退到 TXT，再没有就回服务端排的第一份（EPUB>AZW3>MOBI>PDF）。
  // 720px 是 CSS 里手机断点的同一条线，缩放窗口时跟着变，不用刷新。
  // reader.js 里有一份一模一样的，两处必须同步。
  function defaultVariant(list) {
    var narrow = window.matchMedia && window.matchMedia('(max-width: 720px)').matches;
    if (!narrow) {
      var pdf = list.find(function (v) { return String(v.format).toLowerCase() === 'pdf'; });
      if (pdf) return pdf;
      var txt = list.find(function (v) { return String(v.format).toLowerCase() === 'txt'; });
      if (txt) return txt;
    }
    return list[0];
  }

  // 点一张合并卡时打开哪份：上次在阅读页用切换条换过格式，那里会把选择记进
  // localStorage（键挂在这张卡的第一份上）。手动选过的最高优先——设备分流
  // 只管「没挑过时的默认值」，不能把人已经选好的又改回去。
  function openTarget(book) {
    var list = (book.variants && book.variants.length) ? book.variants : null;
    if (!list || list.length < 2) return book.id;
    var stored = null;
    try { stored = localStorage.getItem('nl-open:' + list[0].id); } catch (e) { /* 无痕模式等 */ }
    if (stored && list.some(function (v) { return v.id === stored; })) return stored;
    return defaultVariant(list).id;
  }

  function card(book) {
    var percent = pct(book);
    // Open in a new tab so an embedded music player on the shelf keeps
    // playing while the reader is open.
    var href = '/reader?id=' + encodeURIComponent(openTarget(book));
    var target = ' target="_blank" rel="noopener"';
    var picked = state.selected.has(book.id);
    // 隐藏只管「藏书」那条线：点开一个丛书时，收起的书也会出现在这里，
    // 所以要有个记号，免得人以为「我不是把它收起来了吗」。
    var cls = 'book' + (picked ? ' is-picked' : '') + (book.hidden ? ' is-put-away' : '');
    var dataId = ' data-id="' + esc(book.id) + '"';
    var cover = '<span class="cover"><span class="pick" aria-hidden="true">✓</span>' +
      '<img src="' + coverUrl(book) + '" alt="" loading="lazy" draggable="false">' +
      formatTags(book) +
      (book.hidden ? '<span class="putaway-tag">已收起</span>' : '') +
      // 只在「全部」那一格标归属：进丛书目录后整屏都是那组的书，标了是废话。
      // 三字角标，跟「已收起」同一个位置、同一套样式，不会挤占封面。
      (!state.shelf && !state.hidden && book.grouped
        ? '<span class="grouped-tag">已归组</span>' : '') +
      '<span class="cover-more" role="button" tabindex="0" data-id="' + esc(book.id) +
      '" aria-label="查看《' + esc(book.title) + '》的详情与单独扫描">⋯</span></span>';
    var title = '<span class="book-title">' + esc(book.title || '未命名') + '</span>';
    var author = '<span class="book-author">' + esc(book.author || '佚名') + '</span>';
    var progress = '<span class="progress-line"><i style="width:' + percent + '%"></i></span>';
    // 悬停先给全名：书名在卡片上常被 CSS 截断，鼠标停上去才知道完整叫什么。
    // 原来这里塞的是「猜你想看」的排序理由（比如「科幻 ×12」），跟书名完全不是一回事，
    // 看着像另一本书。理由挪到详情面板里单独一行「排序」。
    var tip = (book.title || '未命名') + (book.author ? ' · ' + book.author : '');
    var why = ' title="' + esc(tip) + '"';

    if (state.view === 'list') {
      var mark = book.status === 'finished' ? '读完' : (percent ? percent + '%' : '未读');
      return '<a class="' + cls + '" href="' + href + '"' + target + ' draggable="false"' + dataId + why + ' aria-label="阅读《' + esc(book.title) + '》">' +
        cover + title + author +
        '<span class="list-format">' + esc(formatLabels(book).join(' · ')) + '</span>' +
        '<span class="list-progress">' + mark + '</span>' +
        '</a>';
    }
    return '<a class="' + cls + '" href="' + href + '"' + target + ' draggable="false"' + dataId + why + ' aria-label="阅读《' + esc(book.title) + '》">' +
      cover + title + author + progress + '</a>';
  }

  // 书架上一条卡片，硬盘上可能躺着 epub / pdf / txt 三份。隐藏这类动作要落到每一份上，
  // 否则收起一张卡片，另一份又把同一本书顶回来，看着像没生效。
  function variantIds(book) {
    if (!book) return [];
    var list = (book.variants || []).map(function (v) { return v.id; });
    if (book.id && list.indexOf(book.id) < 0) list.unshift(book.id);
    return list.length ? list : [book.id];
  }

  async function renderBooks() {
    var params = new URLSearchParams({
      sort: state.sort, order: state.order, q: state.q, format: state.format,
      status: state.status, collection: state.shelf, hidden: state.hidden
    });
    try {
      var data = await api('/api/books?' + params.toString());
      booksById = {};
      lastBooks = data.books;
      data.books.forEach(function (b) { booksById[b.id] = b; });
      // Ids that dropped out of this listing must not stay selected: hiding
      // them and then pressing "hide" again would be a silent no-op.
      var alive = new Set(data.books.map(function (b) { return b.id; }));
      Array.from(state.selected).forEach(function (id) {
        if (!alive.has(id)) state.selected.delete(id);
      });
      shelf.className = 'shelf ' + state.view + (state.selecting ? ' is-selecting' : '');
      shelf.innerHTML = data.books.map(card).join('');
      if (data.books.length) {
        empty.hidden = true;
      } else if (state.q) {
        // 搜索零命中：别只留一句干巴巴的空话——顶部横幅说明没找到，
        // 下面摆出书名/作者沾边（单字重合）的候选，比如搜「宋词」能看到《全宋诗》。
        var related = [];
        try {
          related = (await api('/api/books/related?q=' + encodeURIComponent(state.q))).books;
        } catch (e) { /* 相关推荐拉不到就退回普通空状态 */ }
        if (related.length) {
          lastBooks = related;
          related.forEach(function (b) { booksById[b.id] = b; });
          shelf.innerHTML =
            '<div class="search-miss" role="status">' +
            '<strong>没有找到与「' + esc(state.q) + '」一致的电子书</strong>' +
            '<span>下面这些书名或作者沾边的书，可能就是想找的：</span>' +
            '</div>' + related.map(card).join('');
          empty.hidden = true;
        } else {
          shelf.innerHTML = '';
          empty.hidden = false;
          empty.querySelector('h2').textContent = '没有找到与「' + esc(state.q) + '」一致的电子书';
          empty.querySelector('p').textContent = '书名、作者、路径里都没有匹配的词。换个词再搜，或点最上方的「全部（不含隐藏）」回到整柜。';
        }
      } else {
        empty.hidden = false;
        // The empty state has to explain the tab it belongs to: "put books in
        // the folder" makes no sense when the hidden pile is simply empty.
        var heading = empty.querySelector('h2');
        var note = empty.querySelector('p');
        if (state.hidden === 'only') {
          heading.textContent = '还没有隐藏的书';
          note.textContent = '点顶栏「整理」，勾选不常看的书再点「隐藏」，它们就会收在这里。';
        } else {
          heading.textContent = '这一格还空着';
          if (state.shelf || state.status) {
            note.textContent = '当前这一堆里没有匹配的书。点最上方的「全部（不含隐藏）」回到整柜。';
          } else if (totalCount > 0 && hiddenCount >= totalCount) {
            // 书都在，只是全收起来了：别让人以为书库空了。
            note.textContent = '书都在，只是全收起来了。点格式条最右的「隐藏」能看到它们。';
          } else {
            note.textContent = '把书放进挂载的文件夹，再点一次「扫描」就会出现在书架。';
          }
        }
      }
      syncBatch();
    } catch (e) {
      shelf.innerHTML = '';
      lastBooks = [];
      empty.hidden = true;
      toast(e.message);
    }
  }

  /* ---------- durations ---------- */
  function duration(seconds) {
    var s = Math.max(0, Math.round(seconds || 0));
    if (s < 60) return s > 0 ? '不到 1 分钟' : '0 分钟';
    var minutes = Math.round(s / 60);
    if (minutes < 60) return minutes + ' 分钟';
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    if (hours < 24) return hours + ' 小时' + (rest ? ' ' + rest + ' 分' : '');
    var days = Math.floor(hours / 24);
    return days + ' 天' + (hours % 24 ? ' ' + (hours % 24) + ' 小时' : '');
  }

  function agoText(iso) {
    if (!iso) return '';
    var diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!Number.isFinite(diff) || diff < 0) return '';
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
    return new Date(iso).toLocaleDateString('zh-CN');
  }

  function whereText(book) {
    var p = book.progress || {};
    if (book.format === 'pdf' || book.format === 'txt') {
      var n = Number(p.location);
      if (Number.isFinite(n) && n > 0) {
        return '第 ' + (book.format === 'txt' ? n + 1 : n) + ' 页';
      }
    }
    var percent = pct(book);
    return percent ? '读到 ' + percent + '%' : '刚开始';
  }

  /* ---------- continue reading ---------- */
  // The rail now carries the navigation, so it stays put even when nothing is
  // in progress; only the reading block inside it collapses.
  function syncRail() {
    if (rail) rail.hidden = false;
    if (layoutEl) layoutEl.classList.remove('is-bare');
  }

  async function renderContinue() {
    try {
      var data = await api('/api/books?status=reading&sort=recent&limit=6');
      var books = data.books || [];
      if (!books.length) {
        continueBox.hidden = true;
        syncRail();
        return;
      }
      var main = books[0];
      continueBox.hidden = false;
      continueMain.href = '/reader?id=' + encodeURIComponent(main.id);
      continueMain.target = '_blank';
      continueMain.rel = 'noopener';
      continueImg.src = coverUrl(main);
      continueImg.alt = '《' + (main.title || '未命名') + '》封面';
      continueTitle.textContent = main.title || '未命名';
      continueAuthor.textContent = main.author || '佚名';
      continueFill.style.width = Math.max(2, pct(main)) + '%';

      var meta = ['<em class="is-amber">' + esc(whereText(main)) + '</em>'];
      if (main.progress && main.progress.updatedAt) {
        meta.push('<em>' + esc(agoText(main.progress.updatedAt)) + '</em>');
      }
      if (main.noteCount && main.noteCount.highlights) {
        meta.push('<em>' + main.noteCount.highlights + ' 条笔记</em>');
      }
      continueMeta.innerHTML = meta.join('');

      continueList.innerHTML = books.slice(1, 5).map(function (book) {
        var percent = pct(book);
        return '<a class="continue-item" href="/reader?id=' + encodeURIComponent(book.id) + '">' +
          '<img src="' + coverUrl(book) + '" alt="" loading="lazy">' +
          '<span>' + esc(book.title || '未命名') + '</span>' +
          '<em>' + (percent ? percent + '%' : '刚开始') + '</em></a>';
      }).join('') || statRows();
      syncRail();
    } catch (e) {
      continueBox.hidden = true;
      syncRail();
    }
  }

  // With only one book in progress the side column would be an empty box, so it
  // shows the numbers that are worth a glance instead.
  function statRows() {
    if (!summary) return '<p class="continue-empty">其他书都还没开始。</p>';
    return [
      ['今天', summary.today.seconds],
      ['本周', summary.week.seconds],
      ['连续', summary.streak * 60]
    ].map(function (row) {
      var value = row[0] === '连续' ? (summary.streak ? summary.streak + ' 天' : '—') : duration(row[1]);
      return '<button type="button" class="continue-stat" data-open-stats="1">' +
        '<span>' + row[0] + '</span><em>' + value + '</em></button>';
    }).join('');
  }

  continueList.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('[data-open-stats]')) openStats();
  });

  /* ---------- rail: reading states and series ---------- */
  function totals() {
    return (summary && summary.totals) || null;
  }

  function railItem(label, count, active, attrs, extra) {
    return '<button type="button" class="rail-item' + (extra ? ' ' + extra : '') +
      '" aria-pressed="' + active + '" ' + attrs + '>' +
      '<span>' + label + '</span>' +
      (count === null || count === undefined ? '' : '<em>' + count + '</em>') +
      '</button>';
  }

  function renderRail() {
    var t = totals();
    // 组标题旁不再标数：总数在左上角大标题，可见数在格式条最前面，收起的册数
    // 在格式条右端那个「隐藏」上。同一件事说三遍只会让人怀疑哪个才对。
    // 这里不放「全部」：格式条最前面已经有一个，写两遍是重复。
    // 「隐藏」也不放：格式条末尾那个同样是它，入口只留一个。
    // 从「在读」这类筛选退出时，再点一次当前项就回到全部。
    railStates.innerHTML =
      railItem('在读', t ? t.reading : '—',
        state.status === 'reading' && state.hidden !== 'only', 'data-nav="reading"') +
      railItem('读完', t ? t.finished : '—',
        state.status === 'finished' && state.hidden !== 'only', 'data-nav="finished"');

    // 默认按名称升序（中文按拼音）。只有读者拖过才按存下来的顺序；
    // 之后扫描新算出来的组不在顺序表里，就按名字补在末尾。
    var rank = new Map();
    seriesOrder.forEach(function (id, i) { rank.set(id, i); });
    var ordered = shelves.slice().sort(function (a, b) {
      var ia = rank.has(a.id) ? rank.get(a.id) : 1e9;
      var ib = rank.has(b.id) ? rank.get(b.id) : 1e9;
      if (ia !== ib) return ia - ib;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });

    function row(s) {
      return '<button type="button" class="rail-item rail-series-row" draggable="true"' +
        '" aria-pressed="' + (state.shelf === s.id) + '"' +
        ' data-series="' + esc(s.id) + '" title="' +
        esc((s.auto ? '按书名自动归组' : '手动建的丛书') + ' · 拖动可调整顺序') + '">' +
        '<span>' + esc(s.name) + '</span><em>' + s.count + '</em>' +
        '<span class="rail-edit" data-rename-series="' + esc(s.id) + '" role="button" tabindex="0"' +
        ' aria-label="给「' + esc(s.name) + '」改名">✎</span>' +
        '<span class="rail-x" data-del-series="' + esc(s.id) + '" role="button" tabindex="0"' +
        ' aria-label="' + (s.auto ? '不再显示「' : '删除「') + esc(s.name) + '」">×</span>' +
        '</button>';
    }

    var html = ordered.map(row).join('');
    railSeries.innerHTML = html || ('<p class="rail-empty">还没有丛书。书名里出现 5 次以上的词会自动归成一套；' +
      '也可以在「整理」里选中几本手动归组。</p>');

    if (railSeriesReset) {
      railSeriesReset.hidden = !mutedCount;
      railSeriesReset.textContent = '↺ 恢复 ' + mutedCount;
      railSeriesReset.title = '把收起的 ' + mutedCount + ' 个自动丛书放回左侧';
    }
    // 丛书行是 innerHTML 重建的，新建的 ✎/× 和 draggable 不继承之前的锁，重上一次。
    if (!mayWrite) lockAdminButtons();
  }

  async function loadShelves() {
    try {
      var data = await api('/api/collections');
      shelves = data.collections || [];
      mutedCount = (data.muted || []).length;
      seriesOrder = Array.isArray(data.order) ? data.order.slice() : [];
    } catch (e) {
      shelves = [];
      mutedCount = 0;
      seriesOrder = [];
    }
    renderRail();
  }

  async function createSeries() {
    if (!canWrite()) return null;
    var name = window.prompt('新丛书叫什么？（比如：西游记、二十四史、菜谱）', '');
    if (name === null) return null;
    name = name.trim();
    if (!name) return null;
    try {
      var r = await send('/api/collections', 'POST', { name: name });
      await loadShelves();
      if (r.merged) {
        toast('已有「' + r.collection.name + '」分组，没有重复创建');
        return r.collection;
      }
      toast('已创建丛书「' + r.collection.name + '」');
      return r.collection;
    } catch (e) {
      if (e.code === 'AUTO_NAME' && e.match) {
        toast('已有「' + e.match.name + '」分组（自动归组），换个名字，或用「加入丛书」合并进去');
        return null;
      }
      toast(e.message);
      return null;
    }
  }

  // 自动丛书的组名来自书名里的词，往往带着版本号或半截后缀，所以允许改。
  // 改名只换显示，归组的规则不动。
  async function renameSeries(id) {
    if (!canWrite()) return;
    var item = shelves.find(function (s) { return s.id === id; });
    if (!item) return;
    var next = window.prompt('把「' + item.name + '」改成什么名字？', item.name);
    if (next === null) return;
    next = next.trim();
    if (!next || next === item.name) return;
    try {
      await send('/api/collections/' + encodeURIComponent(id), 'PUT', { name: next });
      await loadShelves();
      toast('已改名为「' + next + '」');
    } catch (e) {
      // 撞上已有分组：不硬拦，问一句要不要合成一组。
      if (e.code === 'DUPLICATE' && e.match) {
        await mergeInto(id, item, next, e.match);
        return;
      }
      toast(e.message);
    }
  }

  async function mergeInto(fromId, item, next, match) {
    if (!canWrite()) return;
    var ask = '已有「' + match.name + '」分组' + (match.auto ? '（自动归组）' : '') +
      '，共 ' + match.count + ' 本。\n\n把「' + item.name + '」（' + item.count + ' 本）并进去吗？' +
      (match.auto
        ? '\n合并后这一组改为手动丛书，按书名自动归组不再生效。'
        : '\n合并后「' + item.name + '」不再单独存在，书一本不少。');
    if (!window.confirm(ask)) return;
    try {
      var r = await send('/api/collections/merge', 'POST',
        { from: fromId, into: match.id, name: next });
      if (state.shelf === fromId) state.shelf = r.collection.id;
      await loadShelves();
      await renderBooks();
      toast('已合并到「' + r.collection.name + '」，共 ' + r.collection.count + ' 本');
    } catch (e) {
      toast(e.message);
    }
  }

  async function restoreSeries() {
    if (!canWrite()) return;
    var n = mutedCount;
    try {
      await api('/api/series/restore', { method: 'POST' });
      await loadShelves();
      toast('已放回 ' + n + ' 个自动丛书');
    } catch (e) {
      toast(e.message);
    }
  }

  async function deleteSeries(id) {
    if (!canWrite()) return;
    var item = shelves.find(function (s) { return s.id === id; });
    if (!item) return;
    // 自动组删掉下次扫描又会长出来，所以这里记成「不再显示」，可以从组头恢复。
    var ask = item.auto
      ? '不再显示自动丛书「' + item.name + '」？\n书不会被删，只是左侧不再列这一组。组头上会留一个恢复入口。'
      : '删除丛书「' + item.name + '」？书本身不会被删，只是不再归在这一组里。';
    if (!window.confirm(ask)) return;
    try {
      await api('/api/collections/' + encodeURIComponent(id), { method: 'DELETE' });
      if (state.shelf === id) state.shelf = '';
      await loadShelves();
      await renderBooks();
      toast(item.auto ? '已收起这一组' : '已删除丛书');
    } catch (e) {
      toast(e.message);
    }
  }

  railStates.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('[data-nav]') : null;
    if (!btn) return;
    var nav = btn.getAttribute('data-nav');
    state.shelf = '';
    // 换一堆书看：格式属于上一堆，搜索词也是，一起清掉，数字才对得上。
    state.format = '';
    clearQuery();
    if (nav === 'reading' || nav === 'finished') {
      // 再点一次当前项就取消筛选，回到「全部」——左侧没有单独的「全部」了。
      state.status = state.status === nav ? '' : nav;
      state.hidden = '';
    }
    renderRail();
    renderFilters();
    renderBooks();
  });

  railSeries.addEventListener('click', function (e) {
    var rename = e.target.closest ? e.target.closest('[data-rename-series]') : null;
    if (rename) {
      e.preventDefault();
      e.stopPropagation();
      renameSeries(rename.getAttribute('data-rename-series'));
      return;
    }
    var del = e.target.closest ? e.target.closest('[data-del-series]') : null;
    if (del) {
      e.preventDefault();
      e.stopPropagation();
      deleteSeries(del.getAttribute('data-del-series'));
      return;
    }
    var btn = e.target.closest ? e.target.closest('[data-series]') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-series');
    state.shelf = state.shelf === id ? '' : id;
    state.status = '';
    state.hidden = '';
    // 组后面的册数是这一组的全部书，所以点进来时不能还留着格式或搜索词。
    state.format = '';
    clearQuery();
    renderRail();
    renderFilters();
    renderBooks();
  });
  railSeries.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var rename = e.target.closest ? e.target.closest('[data-rename-series]') : null;
    if (rename) {
      e.preventDefault();
      renameSeries(rename.getAttribute('data-rename-series'));
      return;
    }
    var del = e.target.closest ? e.target.closest('[data-del-series]') : null;
    if (!del) return;
    e.preventDefault();
    deleteSeries(del.getAttribute('data-del-series'));
  });
  // 左栏丛书拖动排序。默认按名称升序，只有真的拖过才写进 series.json；
  // 这样下次扫描新算出来的组仍会按名字归位，不会被一个旧的默认顺序卡住。
  var draggedId = null;

  function clearDropHints() {
    Array.prototype.forEach.call(railSeries.querySelectorAll('.rail-series-row'), function (el) {
      el.classList.remove('drop-before', 'drop-after', 'is-dragging');
    });
  }

  railSeries.addEventListener('dragstart', function (e) {
    // 排序会写进 series.json，跟改名删除一样是管理操作。这里静默拒绝，
    // 跟拖动时的提示条保持一致（toast 会把人从拖拽里打断）。
    if (!mayWrite) return;
    var item = e.target.closest ? e.target.closest('[data-series]') : null;
    if (!item) return;
    draggedId = item.getAttribute('data-series');
    item.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', draggedId);
    }
  });

  railSeries.addEventListener('dragover', function (e) {
    if (!draggedId) return;
    var item = e.target.closest ? e.target.closest('[data-series]') : null;
    if (!item || item.getAttribute('data-series') === draggedId) return;
    e.preventDefault();
    var box = item.getBoundingClientRect();
    var after = e.clientY > box.top + box.height / 2;
    Array.prototype.forEach.call(railSeries.querySelectorAll('.rail-series-row'), function (el) {
      el.classList.remove('drop-before', 'drop-after');
    });
    item.classList.add(after ? 'drop-after' : 'drop-before');
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  });

  railSeries.addEventListener('dragleave', function (e) {
    if (!railSeries.contains(e.relatedTarget)) clearDropHints();
  });

  railSeries.addEventListener('drop', async function (e) {
    if (!draggedId) return;
    var target = e.target.closest ? e.target.closest('[data-series]') : null;
    e.preventDefault();
    clearDropHints();
    if (!target || target.getAttribute('data-series') === draggedId) {
      draggedId = null;
      return;
    }
    // 按屏幕上看到的顺序取 id，而不是 shelves 的原始顺序，否则拖动结果
    // 会和读者看到的对不上。
    var ids = Array.prototype.map.call(railSeries.querySelectorAll('[data-series]'), function (el) {
      return el.getAttribute('data-series');
    }).filter(function (id) { return id !== draggedId; });
    var box = target.getBoundingClientRect();
    var after = e.clientY > box.top + box.height / 2;
    var at = ids.indexOf(target.getAttribute('data-series'));
    if (at < 0) { draggedId = null; return; }
    ids.splice(after ? at + 1 : at, 0, draggedId);
    draggedId = null;
    var previous = seriesOrder.slice();
    seriesOrder = ids;
    renderRail();
    try {
      await send('/api/series/order', 'POST', { ids: ids });
      toast('丛书顺序已保存');
    } catch (err) {
      seriesOrder = previous;
      renderRail();
      toast('顺序没能保存：' + err.message);
    }
  });

  railSeries.addEventListener('dragend', function () {
    draggedId = null;
    clearDropHints();
  });

  if (railSeriesReset) railSeriesReset.addEventListener('click', restoreSeries);
  document.getElementById('rail-series-new').addEventListener('click', function () { createSeries(); });

  /* ---------- guestbook ---------- */
  var gbSheet = document.getElementById('guestbook-sheet');
  var gbScrim = document.getElementById('guestbook-scrim');
  var gbForm = document.getElementById('guestbook-form');
  var gbQuestion = document.getElementById('gb-question');
  var gbAnswer = document.getElementById('gb-answer');
  var gbList = document.getElementById('guestbook-list');
  var gbResult = document.getElementById('guestbook-result');
  var gbSubmit = document.getElementById('gb-submit');
  var gbNonce = '';

  function gbMessage(text, warn) {
    gbResult.hidden = false;
    gbResult.textContent = text;
    gbResult.classList.toggle('is-warn', Boolean(warn));
  }

  async function loadCaptcha() {
    try {
      var c = await api('/api/guestbook/captcha');
      gbNonce = c.nonce;
      gbQuestion.textContent = c.question;
      gbAnswer.value = '';
    } catch (e) {
      gbQuestion.textContent = '取题失败，点 ↻ 重试';
    }
  }

  async function loadGuestbook() {
    try {
      var data = await api('/api/guestbook');
      var entries = data.entries || [];
      gbList.innerHTML = entries.length
        ? entries.slice().reverse().map(function (e) {
            var site = String(e.site || '');
            var shown = site.replace(/^https?:\/\//i, '').replace(/\/$/, '');
            if (shown.length > 26) shown = shown.slice(0, 25) + '…';
            return '<div class="gb-entry">' +
              '<div class="gb-head"><strong>' + esc(e.name) + '</strong>' +
              '<span>' + esc(e.email) + '</span>' +
              (site
                ? '<a class="gb-site" href="' + esc(site) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(shown) + '</a>'
                : '') +
              '<time>' + esc(new Date(e.createdAt).toLocaleString('zh-CN')) + '</time></div>' +
              '<p>' + esc(e.content) + '</p>' +
              (e.synced ? '' : '<em class="gb-local">只存本机</em>') +
              '</div>';
          }).join('')
        : '<p class="gb-empty">还没有留言。第一条由你来写。</p>';
    } catch (e) {
      gbList.innerHTML = '<p class="gb-empty">留言读取失败：' + esc(e.message) + '</p>';
    }
  }

  function openGuestbook() {
    gbSheet.hidden = false;
    gbScrim.hidden = false;
    gbForm.reset();
    gbResult.hidden = true;
    loadCaptcha();
    loadGuestbook();
    document.getElementById('gb-name').focus();
  }

  function closeGuestbook() {
    gbSheet.hidden = true;
    gbScrim.hidden = true;
  }

  document.getElementById('guestbook-open').addEventListener('click', openGuestbook);
  document.getElementById('guestbook-close').addEventListener('click', closeGuestbook);
  gbScrim.addEventListener('click', closeGuestbook);
  document.getElementById('gb-refresh').addEventListener('click', loadCaptcha);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !gbSheet.hidden) closeGuestbook();
  });

  gbForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    gbSubmit.disabled = true;
    gbSubmit.textContent = '提交中…';
    try {
      var r = await send('/api/guestbook', 'POST', {
        name: document.getElementById('gb-name').value.trim(),
        email: document.getElementById('gb-email').value.trim(),
        site: document.getElementById('gb-site').value.trim(),
        content: document.getElementById('gb-content').value.trim(),
        nonce: gbNonce,
        answer: gbAnswer.value.trim()
      });
      gbForm.reset();
      gbMessage('评论已提交' + (r.syncError ? '；' + r.syncError : '，已同步到 GitHub'), Boolean(r.syncError));
      await loadCaptcha();
      await loadGuestbook();
      toast('评论已提交');
    } catch (err) {
      gbMessage(err.message, true);
      await loadCaptcha();
    } finally {
      gbSubmit.disabled = false;
      gbSubmit.textContent = '提交评论';
    }
  });

  /* ---------- reading summary line + statistics ---------- */
  async function renderReading() {
    try {
      summary = await api('/api/reading/summary');
    } catch (e) {
      summary = null;
      readingLine.hidden = true;
      syncRail();
      return;
    }
    var bits = [];
    if (summary.week.seconds > 0) bits.push('本周 ' + duration(summary.week.seconds));
    if (summary.streak > 1) bits.push('连续 ' + summary.streak + ' 天');
    if (summary.year.finished > 0) bits.push('今年读完 ' + summary.year.finished + ' 本');
    if (summary.today.seconds > 0) bits.unshift('今天 ' + duration(summary.today.seconds));
    readingLine.hidden = false;
    readingLine.innerHTML = '<span>' + esc(bits.length ? bits.join(' · ') : '还没有阅读记录，翻开一本书就开始计时') +
      '</span><em>阅读统计 ›</em>';
    syncRail();
    renderRail();
    // The side column falls back to these numbers when there is only one book
    // in progress, and that fallback needs the summary that just arrived.
    renderContinue();
  }

  var statsSheet = document.getElementById('stats-sheet');
  var statsScrim = document.getElementById('stats-scrim');

  function renderStatsSheet() {
    if (!summary) return;
    document.getElementById('stats-sub').textContent = summary.totals.books + ' 册藏书 · ' +
      summary.totals.reading + ' 本在读 · ' + summary.totals.finished + ' 本读完';

    var tiles = [
      ['今天', summary.today.seconds, false],
      ['本周', summary.week.seconds, true],
      ['今年', summary.year.seconds, false],
      ['连续', summary.streak, false, '天']
    ];
    document.getElementById('stats-tiles').innerHTML = tiles.map(function (t) {
      var value = t[0] === '连续' ? String(t[1]) : String(Math.round(t[1] / 60));
      var unit = t[0] === '连续' ? '天' : '分钟';
      return '<div class="stats-tile' + (t[2] ? ' is-amber' : '') + '"><span>' + t[0] + '</span>' +
        '<strong>' + value + '<em>' + unit + '</em></strong></div>';
    }).join('');

    var max = Math.max(60, Math.max.apply(null, summary.daily.map(function (d) { return d.seconds; })));
    document.getElementById('stats-chart').innerHTML = summary.daily.map(function (d) {
      var h = Math.max(2, Math.round(d.seconds / max * 106));
      var cls = 'stats-bar' + (d.seconds ? ' has-time' : '') + (d.date === summary.today.date ? ' is-today' : '');
      return '<i class="' + cls + '" style="height:' + h + 'px" title="' + d.date + ' · ' + duration(d.seconds) + '"></i>';
    }).join('');

    var topHtml = summary.top.length
      ? '<ul>' + summary.top.map(function (b) {
        return '<li><span>' + esc(b.title) + '</span><em>' + duration(b.seconds) + '</em></li>';
      }).join('') + '</ul>'
      : '<p class="stats-empty">还没有统计到在读的书。</p>';
    var finishedHtml = summary.recentFinished.length
      ? '<ul>' + summary.recentFinished.map(function (b) {
        return '<li><span>' + esc(b.title) + '</span><em>' +
          esc(new Date(b.finishedAt).toLocaleDateString('zh-CN')) + '</em></li>';
      }).join('') + '</ul>'
      : '<p class="stats-empty">还没有标记读完了的书。</p>';

    document.getElementById('stats-lists').innerHTML =
      '<div class="stats-list"><h3>最常翻的书</h3>' + topHtml + '</div>' +
      '<div class="stats-list"><h3>最近读完</h3>' + finishedHtml + '</div>';
  }

  function openStats() {
    if (!summary) return;
    renderStatsSheet();
    statsScrim.hidden = false;
    statsSheet.hidden = false;
    document.getElementById('stats-close').focus();
  }

  function closeStats() {
    statsSheet.hidden = true;
    statsScrim.hidden = true;
  }

  // 阅读统计 is reached from the reading line in the rail now; the old header
  // button would not exist if the rail collapsed.
  readingLine.addEventListener('click', openStats);
  document.getElementById('stats-close').addEventListener('click', closeStats);
  statsScrim.addEventListener('click', closeStats);

  /* ---------- book detail sheet ---------- */
  var sheet = document.getElementById('book-sheet');
  var sheetScrim = document.getElementById('book-scrim');
  var sheetImg = document.getElementById('book-sheet-img');
  var sheetName = document.getElementById('book-sheet-name');
  var sheetAuthor = document.getElementById('book-sheet-author');
  var sheetMeta = document.getElementById('book-sheet-meta');
  var sheetNote = document.getElementById('book-sheet-note');
  var sheetConvert = document.getElementById('book-sheet-convert');
  var sheetConvertHint = document.getElementById('book-sheet-convert-hint');
  var convertProgress = document.getElementById('convert-progress');
  var convertProgressTitle = document.getElementById('convert-progress-title');
  var convertProgressFill = document.getElementById('convert-progress-fill');
  var convertProgressStage = document.getElementById('convert-progress-stage');
  var convertProgressEta = document.getElementById('convert-progress-eta');
  var progressTimer = null;
  var progressShowTimer = null;
  var progressToken = 0;
  var sheetRescan = document.getElementById('book-sheet-rescan');
  var sheetOpen = document.getElementById('book-sheet-open');
  var sheetClose = document.getElementById('book-sheet-close');
  var sheetState = document.getElementById('book-sheet-state');
  var sheetShelves = document.getElementById('book-sheet-shelves');
  var sheetNotes = document.getElementById('book-sheet-notes');
  var sheetShelfBtn = document.getElementById('book-sheet-shelf-btn');
  var sheetHide = document.getElementById('book-sheet-hide');
  var picker = document.getElementById('shelf-picker');
  var pickerList = document.getElementById('shelf-picker-list');
  var pickerInput = document.getElementById('shelf-new-name');
  var sheetBook = null;

  function sizeText(n) {
    if (!n) return '—';
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  // Same idea as the server-side check, kept deliberately small: a title
  // carrying scripts that never appear on a Chinese shelf is broken bytes.
  function looksBroken(book) {
    var t = book.title || '';
    if (!t.trim()) return true;
    if (/[\uFFFD\u0000-\u0008\u000E-\u001F]/.test(t)) return true;
    if (/^þÿ/.test(t)) return true;
    if (/[\u0400-\u06FF\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u109F\u1100-\u11FF\u3130-\u318F\u3200-\u33FF\uAC00-\uD7AF]/.test(t)) return true;
    return false;
  }

  var STATUS_LABEL = { unread: '未读', reading: '在读', finished: '读完' };

  /* ---------- format conversion ---------- */
  // 顺序照需求单排：EPUB / AZW3 / MOBI / DOCX / PDF / TXT。AZW3 与 MOBI 只有
  // Calibre 写得出来，本镜像为控制体积没内置，所以固定置灰并配一行说明——
  // 不做成「点了才报错」的坑，也不要假装这功能存在。
  var CONVERT_ORDER = ['epub', 'azw3', 'mobi', 'docx', 'pdf', 'txt'];
  var CONVERT_LABEL = { epub: 'EPUB', azw3: 'AZW3', mobi: 'MOBI', docx: 'DOCX', pdf: 'PDF', txt: 'TXT' };
  var CONVERT_NEEDS_CALIBRE = { azw3: 1, mobi: 1 };
  var transformCaps = null;

  function renderConvert(book) {
    var caps = transformCaps || {};
    var src = String(book.format || '').toLowerCase();
    sheetConvert.innerHTML = CONVERT_ORDER.map(function (t) {
      var self = t === src;
      // 转换吃 NAS 的 CPU，也是管理操作；游客一律灰掉，跟服务端白名单对齐。
      var ok = mayWrite && !self && !CONVERT_NEEDS_CALIBRE[t] && caps[t] !== false;
      var title = self
        ? '已经是 ' + CONVERT_LABEL[t] + ' 格式'
        : (CONVERT_NEEDS_CALIBRE[t]
          ? '转为 ' + CONVERT_LABEL[t] + ' 需要 Calibre，本镜像没有内置'
          : (ok ? '转为 ' + CONVERT_LABEL[t] + ' 并下载' : '镜像里缺少写 ' + CONVERT_LABEL[t] + ' 的组件'));
      return '<button type="button" class="convert-btn" data-fmt="' + t + '"' +
        (ok ? '' : ' disabled') + ' title="' + esc(title) + '">' + CONVERT_LABEL[t] + '</button>';
    }).join('');

    var hints = ['AZW3 / MOBI 需要 Calibre 才能写，本镜像没有内置'];
    if (caps.pdf === false) hints.push('PDF 转换缺少中文字体或 pdfkit');
    sheetConvertHint.textContent = hints.join('；') + '。';
    sheetConvertHint.hidden = false;
  }

  // content-disposition is readable because this is a same-origin fetch.
  function filenameFrom(res) {
    var cd = res.headers.get('content-disposition') || '';
    var star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    if (star) {
      try { return decodeURIComponent(star[1]); } catch (e) { /* fall through */ }
    }
    var plain = /filename="?([^";]+)"?/i.exec(cd);
    return plain ? plain[1] : '';
  }

  function saveBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // The object URL must outlive the click, or Safari cancels the download.
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function etaText(seconds) {
    if (seconds === null || !isFinite(seconds)) return '正在估算…';
    if (seconds < 2) return '即将完成';
    if (seconds < 60) return '预计还需 ' + Math.ceil(seconds) + ' 秒';
    return '预计还需 ' + Math.ceil(seconds / 60) + ' 分';
  }

  // 服务端按页 / 按章报进度，下载本身却是一次性的 blob 响应、没法流式回传，
  // 所以另开一个轻量轮询。缓存命中的转换不到 100ms，面板延迟 250ms 才出现，
  // 不会为了一个瞬间完成的操作闪一下。
  function trackProgress(id, target, token) {
    clearInterval(progressTimer);
    progressTimer = setInterval(async function () {
      if (token !== progressToken) return;
      try {
        var res = await fetch('/api/transform/progress?book=' + encodeURIComponent(id) +
          '&target=' + encodeURIComponent(target));
        if (!res.ok || token !== progressToken) return;
        var p = await res.json();
        if (!p || typeof p.percent !== 'number') return;
        var pct = p.percent;
        convertProgressFill.style.width = pct + '%';
        convertProgressStage.textContent = p.stage || '';
        var elapsed = (p.elapsedMs || 0) / 1000;
        convertProgressEta.textContent = pct >= 100 ? '正在接收文件…'
          : etaText(pct >= 4 ? elapsed / pct * (100 - pct) : null);
      } catch (e) { /* 进度只是提示，失败不该影响下载 */ }
    }, 250);
  }

  function beginProgress(label, id, target) {
    var token = ++progressToken;
    convertProgressTitle.textContent = '正在转换为 ' + label;
    convertProgressFill.style.width = '0%';
    convertProgressStage.textContent = '正在准备…';
    convertProgressEta.textContent = '正在估算…';
    convertProgress.hidden = true;
    progressShowTimer = setTimeout(function () {
      if (token === progressToken) convertProgress.hidden = false;
    }, 250);
    trackProgress(id, target, token);
    return token;
  }

  function endProgress(token) {
    if (token !== progressToken) return;
    clearTimeout(progressShowTimer);
    clearInterval(progressTimer);
    progressTimer = null;
    convertProgress.hidden = true;
  }

  sheetConvert.addEventListener('click', async function (e) {
    var btn = e.target.closest ? e.target.closest('button[data-fmt]') : null;
    if (!btn || btn.disabled || !sheetBook) return;
    if (!canWrite()) return;
    var fmt = btn.getAttribute('data-fmt');
    var label = CONVERT_LABEL[fmt] || String(fmt).toUpperCase();
    var bookId = sheetBook.id;
    var token = beginProgress(label, bookId, fmt);
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.textContent = '转换中…';
    try {
      var res = await fetch('/api/book/' + encodeURIComponent(bookId) + '/transform/' + fmt);
      if (!res.ok) {
        var info = null;
        try { info = await res.json(); } catch (err) { /* not json */ }
        throw new Error((info && info.error) || '转换失败（HTTP ' + res.status + '）');
      }
      var blob = await res.blob();
      if (!blob.size) throw new Error('转换结果是空文件，源文件可能加密或损坏');
      saveBlob(blob, filenameFrom(res) || ((sheetBook.title || 'book') + '.' + fmt));
      toast('已转为 ' + label + '，开始下载');
    } catch (err) {
      toast(err.message);
    } finally {
      endProgress(token);
      btn.textContent = label;
      btn.classList.remove('is-busy');
      btn.disabled = false;
    }
  });

  function renderSheet(book) {
    sheetBook = book;
    book.status = book.status || 'unread';
    book.collections = book.collections || [];
    sheetImg.src = coverUrl(book);
    sheetImg.alt = '《' + (book.title || '未命名') + '》封面';
    sheetName.textContent = book.title || '未命名';
    sheetAuthor.textContent = book.author || '佚名';

    Array.prototype.forEach.call(sheetState.querySelectorAll('button'), function (btn) {
      btn.setAttribute('aria-pressed', String(btn.getAttribute('data-status') === book.status));
    });

    sheetShelves.innerHTML = (book.collections || []).map(function (id) {
      var item = shelves.find(function (s) { return s.id === id; });
      if (!item) return '';
      // 自动丛书只是告诉你这本书归到哪，不能在这里点掉，所以标成淡色。
      return '<span class="chip' + (item.auto ? ' chip-auto' : '') + '" aria-pressed="true"' +
        (item.auto ? ' title="按书名自动归组"' : '') + '>' + esc(item.name) + '</span>';
    }).join('');

    var counts = book.noteCount || { highlights: 0, bookmarks: 0 };
    sheetNotes.textContent = '笔记与书签' + (counts.highlights + counts.bookmarks ? '（' + (counts.highlights + counts.bookmarks) + '）' : '');
    // 隐藏是单本也能做的动作，文案跟着当前状态走，点一下就是反向操作。
    sheetHide.textContent = book.hidden ? '取消隐藏' : '隐藏';

    // 合并后的条目手上可能有好几种格式。默认打开的那份加粗，其余点一下换一份打开——
    // 想看扫描版 PDF 的插图，不必去文件夹里翻。
    // 同一格式有多份时（一本大字号 PDF、一本小字号 PDF），每份都列出来才有入口，
    // 但体积不摆在正文里：六个「87 MB」能把这一行撑成三行。份数用 (1)(2) 表示，
    // 体积放进悬停提示，想知道哪份大再停一下看。
    var variantList = (book.variants && book.variants.length) ? book.variants : null;
    var fmtCell;
    if (variantList) {
      fmtCell = variantList.map(function (v) {
        var label = String(v.format || '').toUpperCase() + (v.nth ? '(' + v.nth + ')' : '');
        var hint = v.nth && v.size ? ' title="' + esc(label + '，' + sizeText(v.size)) + '"' : '';
        return '<a class="sheet-fmt' + (v.id === book.id ? ' is-primary' : '') + '"' + hint +
          ' href="/reader?id=' + encodeURIComponent(v.id) + '" target="_blank" rel="noopener">' +
          esc(label) + '</a>';
      }).join(' / ');
    } else {
      fmtCell = ((book.formats && book.formats.length) ? book.formats : [book.format])
        .map(function (f) { return esc(String(f || '').toUpperCase()); }).join(' / ');
    }

    var rows = [
      ['格式', fmtCell, true],
      ['大小', sizeText(book.size)],
      ['状态', STATUS_LABEL[book.status] || '未读'],
      ['路径', book.path || ''],
      ['入馆', book.addedAt ? new Date(book.addedAt).toLocaleString('zh-CN') : '—']
    ];
    if (book.progress && book.progress.percent) {
      rows.push(['进度', Math.round(book.progress.percent * 100) + '%']);
    }
    if (book.progress && book.progress.finishedAt) {
      rows.push(['读完于', new Date(book.progress.finishedAt).toLocaleDateString('zh-CN')]);
    }
    // 「猜你想看」凭什么把它排这么前，在这儿说清楚。原来塞在悬停提示里，
    // 提示显示的是「科幻 ×12」这种词，看着像另一本书的名字。
    if (book.taste && book.taste.why) {
      rows.push(['排序', '猜你想看：' + book.taste.why]);
    }
    sheetMeta.innerHTML = rows.map(function (r) {
      // 第三位是「这段是现成的 HTML」标记：格式那一行里带三种格式的链接。
      return '<dt>' + esc(r[0]) + '</dt><dd>' + (r[2] ? r[1] : esc(r[1])) + '</dd>';
    }).join('');

    var notes = [];
    if (looksBroken(book)) notes.push('书名看起来是乱码。重新扫描会重新读一遍文件，还是读不出来就用文件名。');
    if (!book.coverFile) notes.push('这本书没有真实封面（文件里就没带图）。重新扫描会再找一次。');
    sheetNote.hidden = notes.length === 0;
    sheetNote.textContent = notes.join(' ');

    renderConvert(book);
  }

  function renderShelfPicker() {
    if (!sheetBook) return;
    // 自动丛书的成员由书名决定，选不了，所以这里只列手动建的。
    var manual = shelves.filter(function (s) { return !s.auto; });
    if (!manual.length) {
      pickerList.innerHTML = '<p class="shelf-picker-empty">还没有手动建的丛书，在下面新建一个。</p>';
      return;
    }
    pickerList.innerHTML = manual.map(function (s) {
      var on = (sheetBook.collections || []).indexOf(s.id) >= 0;
      return '<label class="shelf-picker-row">' +
        '<input type="checkbox" data-shelf="' + esc(s.id) + '"' + (on ? ' checked' : '') + '>' +
        '<span>' + esc(s.name) + '</span><em>' + s.count + ' 本</em></label>';
    }).join('');
  }

  function openSheet(id) {
    var book = booksById[id];
    if (!book) return;
    renderSheet(book);
    picker.hidden = true;
    sheetScrim.hidden = false;
    sheet.hidden = false;
    sheetClose.focus();
  }

  function closeSheet() {
    sheet.hidden = true;
    sheetScrim.hidden = true;
    picker.hidden = true;
    sheetBook = null;
  }

  async function refreshSheet() {
    if (!sheetBook) return;
    var fresh = await api('/api/book/' + encodeURIComponent(sheetBook.id));
    booksById[fresh.id] = fresh;
    renderSheet(fresh);
  }

  sheetState.addEventListener('click', async function (e) {
    var btn = e.target.closest ? e.target.closest('button[data-status]') : null;
    if (!btn || !sheetBook) return;
    if (!canWrite()) return;
    var want = btn.getAttribute('data-status');
    if (want === sheetBook.status) return;
    if (want === 'unread' && !window.confirm('标记为未读会清空这本书的阅读位置，下次从第一页开始。确定吗？')) return;
    Array.prototype.forEach.call(sheetState.querySelectorAll('button'), function (b) { b.disabled = true; });
    try {
      await send('/api/book/' + encodeURIComponent(sheetBook.id) + '/status', 'POST', { status: want });
      await refreshSheet();
      await renderBooks();
      await renderContinue();
      await renderReading();
      toast('已标记为' + (STATUS_LABEL[want] || ''));
    } catch (err) {
      toast(err.message);
    } finally {
      Array.prototype.forEach.call(sheetState.querySelectorAll('button'), function (b) { b.disabled = false; });
    }
  });

  sheetShelfBtn.addEventListener('click', function () {
    if (!sheetBook) return;
    picker.hidden = !picker.hidden;
    if (!picker.hidden) {
      renderShelfPicker();
      pickerInput.value = '';
    }
  });

  pickerList.addEventListener('change', async function (e) {
    var cb = e.target.closest ? e.target.closest('input[data-shelf]') : null;
    if (!cb || !sheetBook) return;
    if (!canWrite()) { cb.checked = !cb.checked; return; }
    cb.disabled = true;
    var shelfId = cb.getAttribute('data-shelf');
    try {
      await send('/api/collections/' + encodeURIComponent(shelfId), 'PUT',
        cb.checked ? { add: [sheetBook.id] } : { remove: [sheetBook.id] });
      await loadShelves();
      await refreshSheet();
      renderShelfPicker();
      await renderBooks();
    } catch (err) {
      toast(err.message);
      cb.checked = !cb.checked;
      cb.disabled = false;
    }
  });

  async function finishSingleJoin(r) {
    pickerInput.value = '';
    await loadShelves();
    await refreshSheet();
    renderShelfPicker();
    await renderBooks();
    toast('已加入「' + r.collection.name + '」');
  }

  document.getElementById('shelf-new-btn').addEventListener('click', async function () {
    if (!canWrite()) return;
    var name = pickerInput.value.trim();
    if (!name) { pickerInput.focus(); return; }
    var ids = sheetBook ? [sheetBook.id] : [];
    try {
      // 同名会自动并进已有组，所以一次请求就够，不必先建后加。
      await finishSingleJoin(await send('/api/collections', 'POST', { name: name, add: ids }));
    } catch (err) {
      if (err.code !== 'AUTO_NAME' || !err.match) { toast(err.message); return; }
      if (!window.confirm('已有「' + err.match.name + '」分组（自动归组，' + err.match.count + ' 本）。\n\n' +
        '并进这一组吗？合并后这一组改为手动维护，原有的 ' + err.match.count + ' 本一起保留。')) return;
      try {
        await finishSingleJoin(await send('/api/collections', 'POST', {
          name: name,
          add: ids,
          adopt: String(err.match.id || '').replace(/^auto:/, '')
        }));
      } catch (e2) {
        toast(e2.message);
      }
    }
  });
  pickerInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('shelf-new-btn').click();
    }
    e.stopPropagation();
  });

  sheetNotes.addEventListener('click', function () {
    if (!sheetBook) return;
    window.open('/reader?id=' + encodeURIComponent(sheetBook.id) + '&panel=notes', '_blank', 'noopener');
  });

  async function rescanOne() {
    if (!sheetBook) return;
    if (!canWrite()) return;
    var id = sheetBook.id;
    sheetRescan.disabled = true;
    sheetRescan.textContent = '扫描中…';
    try {
      var r = await api('/api/book/' + encodeURIComponent(id) + '/rescan', { method: 'POST' });
      booksById[r.book.id] = r.book;
      // A single-book repair also bumps scannedAt. Absorb it here first, so the
      // background poll does not fire its own "书房已更新" toast on top of ours.
      await renderStats();
      await renderBooks();
      await refreshSheet();
      var bits = [];
      if (r.changed.title) bits.push('书名改为「' + r.book.title + '」');
      if (r.changed.author) bits.push('作者改为「' + (r.book.author || '未知') + '」');
      if (r.changed.cover) bits.push(r.book.coverFile ? '换上了真封面' : '仍然没有封面');
      toast(bits.length ? '已重新扫描：' + bits.join('，') : '重新扫描完成，信息没有变化 · ' + r.durationMs + 'ms');
    } catch (e) {
      toast(e.message);
    } finally {
      sheetRescan.disabled = false;
      sheetRescan.textContent = '重新扫描这本';
    }
  }

  /* ---------- drag a box over the shelf to pick books ---------- */
  // 桌面端专用：触屏上拖动等于滚动页面，抢过来只会把人搞晕。
  function marqueeAllowed(e) {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return false;
    return !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches);
  }

  var marqueeOrigin = null;
  var marqueeBox = null;
  var marqueeLive = false;
  var suppressClickUntil = 0;

  function marqueeBounds(a, b) {
    return {
      left: Math.min(a.x, b.x),
      top: Math.min(a.y, b.y),
      right: Math.max(a.x, b.x),
      bottom: Math.max(a.y, b.y)
    };
  }

  // 只加不减：划过就选中。想反悔再点一下那张卡片就是取消。
  function marqueePick(bounds) {
    var grew = false;
    Array.prototype.forEach.call(shelf.querySelectorAll('.book'), function (node) {
      var r = node.getBoundingClientRect();
      if (!(r.left < bounds.right && r.right > bounds.left &&
            r.top < bounds.bottom && r.bottom > bounds.top)) return;
      var id = node.getAttribute('data-id');
      if (state.selected.has(id)) return;
      state.selected.add(id);
      node.classList.add('is-picked');
      grew = true;
    });
    if (grew) syncBatch();
  }

  shelf.addEventListener('mousedown', function (e) {
    if (!marqueeAllowed(e)) return;
    marqueeOrigin = { x: e.clientX, y: e.clientY };
    marqueeLive = false;
  });

  document.addEventListener('mousemove', function (e) {
    if (!marqueeOrigin) return;
    var bounds = marqueeBounds(marqueeOrigin, { x: e.clientX, y: e.clientY });
    if (!marqueeLive) {
      // 手抖一两个像素不算框选，让它继续当作点击。
      if (bounds.right - bounds.left < 6 && bounds.bottom - bounds.top < 6) return;
      marqueeLive = true;
      if (!state.selecting) {
        setSelecting(true);
        toast('框选已开启：松手就选好，再点「隐藏」');
      }
      document.body.classList.add('is-marquee');
      marqueeBox = document.createElement('div');
      marqueeBox.className = 'marquee';
      document.body.appendChild(marqueeBox);
    }
    marqueeBox.style.left = bounds.left + 'px';
    marqueeBox.style.top = bounds.top + 'px';
    marqueeBox.style.width = (bounds.right - bounds.left) + 'px';
    marqueeBox.style.height = (bounds.bottom - bounds.top) + 'px';
    marqueePick(bounds);
    e.preventDefault();
  });

  function endMarquee() {
    if (!marqueeOrigin) return;
    var live = marqueeLive;
    marqueeOrigin = null;
    marqueeLive = false;
    if (marqueeBox) {
      marqueeBox.remove();
      marqueeBox = null;
    }
    document.body.classList.remove('is-marquee');
    // 松手后浏览器还会补一个 click：落回卡片上会开阅读器或把刚选中的取消掉。
    if (live) suppressClickUntil = Date.now() + 350;
  }

  document.addEventListener('mouseup', endMarquee);
  window.addEventListener('blur', endMarquee);

  // The corner button lives inside the card link, so the click has to be
  // intercepted before it turns into a page navigation. In tidy-up mode the
  // whole card becomes a checkbox and nothing navigates.
  shelf.addEventListener('click', function (e) {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (state.selecting) {
      var link = e.target.closest ? e.target.closest('.book') : null;
      if (!link) return;
      e.preventDefault();
      e.stopPropagation();
      togglePick(link.getAttribute('data-id'));
      return;
    }
    var more = e.target && e.target.closest ? e.target.closest('.cover-more') : null;
    if (!more) return;
    e.preventDefault();
    e.stopPropagation();
    openSheet(more.getAttribute('data-id'));
  });
  shelf.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (state.selecting) {
      var card = e.target.closest ? e.target.closest('.book') : null;
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      togglePick(card.getAttribute('data-id'));
      return;
    }
    var more = e.target && e.target.closest ? e.target.closest('.cover-more') : null;
    if (!more) return;
    e.preventDefault();
    e.stopPropagation();
    openSheet(more.getAttribute('data-id'));
  });
  sheetScrim.addEventListener('click', closeSheet);
  sheetClose.addEventListener('click', closeSheet);
  sheetRescan.addEventListener('click', rescanOne);
  sheetOpen.addEventListener('click', function () {
    if (sheetBook) window.open('/reader?id=' + encodeURIComponent(openTarget(sheetBook)), '_blank', 'noopener');
  });
  // 单本隐藏：不用先进「整理」，从详情面板点一下就收起来。
  sheetHide.addEventListener('click', async function () {
    if (!sheetBook) return;
    if (!canWrite()) return;
    var book = sheetBook;
    var want = !book.hidden;
    var name = book.title || '未命名';
    sheetHide.disabled = true;
    try {
      await send('/api/books/hide', 'POST', { ids: variantIds(book), hidden: want });
      toast(want ? '已隐藏《' + name + '》，顶部格式条最右的「隐藏」里能找到' : '已取消隐藏《' + name + '》');
      closeSheet();
      await renderStats();
      await renderBooks();
      await renderContinue();
    } catch (e) {
      toast(e.message);
    } finally {
      sheetHide.disabled = false;
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!sheet.hidden) closeSheet();
    else if (!statsSheet.hidden) closeStats();
  });

  /* ---------- tidy-up: hide a batch, file a batch into a series ---------- */
  function syncBatch() {
    selectModeBtn.textContent = state.selecting ? '完成' : '整理';
    selectModeBtn.setAttribute('aria-pressed', String(state.selecting));
    batchBar.hidden = !state.selecting;
    if (!state.selecting) {
      seriesPicker.hidden = true;
      return;
    }
    batchCount.textContent = '已选 ' + state.selected.size + ' 本';
    var none = state.selected.size === 0;
    ['batch-hide', 'batch-unhide', 'batch-series', 'batch-move'].forEach(function (id) {
      document.getElementById(id).disabled = none;
    });
    document.getElementById('batch-all').textContent = '全选 ' + lastBooks.length + ' 本';
    document.getElementById('batch-all').disabled = lastBooks.length === 0;
  }

  function repaintShelf() {
    shelf.innerHTML = lastBooks.map(card).join('');
  }

  function togglePick(id) {
    if (state.selected.has(id)) state.selected.delete(id);
    else state.selected.add(id);
    var node = shelf.querySelector('.book[data-id="' + id + '"]');
    if (node) node.classList.toggle('is-picked', state.selected.has(id));
    syncBatch();
  }

  function setSelecting(on) {
    state.selecting = on;
    if (!on) {
      state.selected.clear();
      seriesPicker.hidden = true;
    }
    shelf.classList.toggle('is-selecting', on);
    document.body.classList.toggle('is-tidying', on);
    repaintShelf();
    syncBatch();
  }

  async function hideSelected(hidden) {
    if (!canWrite()) return;
    // 选中的是卡片，一次要收起的是这张卡片背后的每一份文件。
    var picked = state.selected.size;
    var ids = [];
    Array.from(state.selected).forEach(function (id) {
      variantIds(booksById[id]).forEach(function (v) { if (ids.indexOf(v) < 0) ids.push(v); });
    });
    if (!ids.length) return;
    try {
      var r = await send('/api/books/hide', 'POST', { ids: ids, hidden: hidden });
      // changed 数的是文件份数，一套三格式的书会算三次，不能拿来和卡片数相减。
      if (hidden) {
        toast(r.changed ? '已隐藏 ' + picked + ' 本' : '选中的书本来就在隐藏里');
      } else {
        toast('已取消隐藏 ' + picked + ' 本');
      }
      state.selected.clear();
      await renderStats();
      await renderBooks();
      await renderContinue();
    } catch (e) {
      toast(e.message);
    }
  }

  // 手动丛书才列出来：自动组的成员是书名算出来的，加不进也移不进。
  function manualShelves() {
    return shelves.filter(function (s) { return !s.auto; });
  }

  function renderSeriesPicker() {
    var manual = manualShelves();
    if (!manual.length) {
      seriesPickerList.innerHTML = '<p class="shelf-picker-empty">' +
        (pickerMode === 'move'
          ? '还没有手动丛书，先用「加入丛书」建一个。'
          : '还没有手动建的丛书，在下面新建一个。') + '</p>';
      return;
    }
    seriesPickerList.innerHTML = manual.map(function (s) {
      return '<button type="button" class="shelf-picker-row" data-put="' + esc(s.id) + '">' +
        '<span>' + esc(s.name) + '</span><em>' + s.count + ' 本</em></button>';
    }).join('');
  }

  function seriesNameKey(name) {
    return String(name || '').replace(/\s+/g, '').toLowerCase();
  }

  // 输入的新名字如果已经有一组，先把话说清楚，别让人以为又开了一个。
  function syncNewHint() {
    var name = seriesNewName.value.trim();
    var hit = name ? shelves.find(function (s) { return seriesNameKey(s.name) === seriesNameKey(name); }) : null;
    if (!hit) { seriesNewHint.hidden = true; return; }
    seriesNewHint.hidden = false;
    seriesNewHint.textContent = hit.auto
      ? '已有「' + hit.name + '」分组（自动归组，' + hit.count + ' 本）；确认后会转成手动丛书，原有的书一起保留。'
      : '已有「' + hit.name + '」分组（' + hit.count + ' 本），会合并进这一组，不会再开新组。';
  }

  function openPicker(mode) {
    if (!state.selected.size) { toast('先勾选几本书'); return; }
    // 再点同一个按钮就收起来，点另一个按钮则换成另一种用法。
    if (!seriesPicker.hidden && pickerMode === mode) { seriesPicker.hidden = true; return; }
    pickerMode = mode;
    seriesPicker.hidden = false;
    var moving = mode === 'move';
    seriesPickerNew.hidden = moving;
    seriesNewHint.hidden = true;
    seriesPickerHint.textContent = moving
      ? '选一组已有的丛书。书会从原来的丛书里移出，只留这一组。'
      : '归进已有的组，或在下面输入新名字；名字已存在就合并进那一组。';
    renderSeriesPicker();
    if (moving) return;
    // Searching "西游记" then grouping is the common path, so the search box
    // is the best guess for a name — still editable.
    seriesNewName.value = document.getElementById('search').value.trim();
    syncNewHint();
  }

  async function addSelectedToSeries(id) {
    if (!canWrite()) return;
    var ids = Array.from(state.selected);
    if (!ids.length) return;
    var item = shelves.find(function (s) { return s.id === id; });
    try {
      await send('/api/collections/' + encodeURIComponent(id), 'PUT', { add: ids });
      await loadShelves();
      seriesPicker.hidden = true;
      toast('已把 ' + ids.length + ' 本归入「' + ((item && item.name) || '丛书') + '」');
    } catch (e) {
      toast(e.message);
    }
  }

  async function moveSelectedToSeries(id) {
    if (!canWrite()) return;
    var ids = Array.from(state.selected);
    if (!ids.length) return;
    var item = shelves.find(function (s) { return s.id === id; });
    try {
      var r = await send('/api/collections/' + encodeURIComponent(id) + '/move', 'POST', { ids: ids });
      await loadShelves();
      // 正在看某个丛书时，移走的书就该从这一格里消失。
      await renderBooks();
      seriesPicker.hidden = true;
      toast('已把 ' + ids.length + ' 本移到「' + ((item && item.name) || '丛书') + '」' +
        (r.removed ? '，并从原丛书移出 ' + r.removed + ' 处' : ''));
    } catch (e) {
      toast(e.message);
    }
  }

  // 名字撞上自动组：自动组是按书名算的，收不了书，只能先转成手动组。
  async function joinAutoGroup(name, match, ids) {
    if (!canWrite()) return null;
    var ok = window.confirm('已有「' + match.name + '」分组（自动归组，' + match.count + ' 本）。\n\n' +
      '把这 ' + ids.length + ' 本合并进去吗？合并后这一组改为手动维护，原有的 ' + match.count + ' 本一起保留。');
    if (!ok) return null;
    var r = await send('/api/collections', 'POST', {
      name: name,
      add: ids,
      adopt: String(match.id || '').replace(/^auto:/, '')
    });
    await loadShelves();
    seriesPicker.hidden = true;
    seriesNewName.value = '';
    seriesNewHint.hidden = true;
    toast('已合并进「' + r.collection.name + '」，这一组改为手动维护');
    return r;
  }

  selectModeBtn.addEventListener('click', function () {
    setSelecting(!state.selecting);
    if (state.selecting) toast('勾选书，再点「隐藏」「加入丛书」或「移动到丛书」');
  });
  document.getElementById('batch-exit').addEventListener('click', function () { setSelecting(false); });
  document.getElementById('batch-all').addEventListener('click', function () {
    lastBooks.forEach(function (b) { state.selected.add(b.id); });
    repaintShelf();
    syncBatch();
  });
  document.getElementById('batch-hide').addEventListener('click', function () { hideSelected(true); });
  document.getElementById('batch-unhide').addEventListener('click', function () { hideSelected(false); });
  document.getElementById('batch-series').addEventListener('click', function () { openPicker('add'); });
  document.getElementById('batch-move').addEventListener('click', function () { openPicker('move'); });
  seriesPickerList.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('[data-put]') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-put');
    if (pickerMode === 'move') moveSelectedToSeries(id);
    else addSelectedToSeries(id);
  });
  document.getElementById('series-new-btn').addEventListener('click', async function () {
    if (!canWrite()) return;
    var name = seriesNewName.value.trim();
    if (!name) { seriesNewName.focus(); return; }
    if (!state.selected.size) { toast('先勾选几本书'); return; }
    var ids = Array.from(state.selected);
    try {
      // 服务端会在同名时直接并进已有组，所以这里不再先建后加。
      var r = await send('/api/collections', 'POST', { name: name, add: ids });
      seriesNewName.value = '';
      seriesNewHint.hidden = true;
      await loadShelves();
      seriesPicker.hidden = true;
      toast(r.merged
        ? '已有「' + r.collection.name + '」分组，已把 ' + ids.length + ' 本合并进去'
        : '已建丛书「' + r.collection.name + '」并加入 ' + ids.length + ' 本');
    } catch (e) {
      if (e.code === 'AUTO_NAME' && e.match) {
        try { await joinAutoGroup(name, e.match, ids); } catch (err) { toast(err.message); }
        return;
      }
      toast(e.message);
    }
  });
  seriesNewName.addEventListener('input', syncNewHint);
  seriesNewName.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('series-new-btn').click();
    }
    e.stopPropagation();
  });

  // 每一栏都回答同一个问题：点下去会出现多少本。所以左栏、丛书、格式条换的是
  // 同一层「哪一堆书」，搜索框里的词属于上一堆，换堆时一并清掉；否则按钮上的
  // 数字和点完看到的册数对不上。
  function clearQuery() {
    if (!state.q) return;
    state.q = '';
    // 搜索框是边打边筛（180ms 防抖），刚打完就点栏位时那个定时器还没跑，
    // 不清掉它会在 180ms 后把搜索词又安回来。
    clearTimeout(searchTimer);
    var box = document.getElementById('search');
    if (box) box.value = '';
  }

  function renderFilters() {
    var onHidden = state.hidden === 'only';
    // 格式条说的是「整柜里各种格式各有多少本」，不跟着丛书变：点丛书就是那一组
    // 的全部，不会按格式再拆一次数。
    var source = onHidden ? hiddenFormats : visibleFormats;
    var visibleTotal = Object.keys(visibleFormats).reduce(function (a, k) {
      return a + visibleFormats[k];
    }, 0);
    var html = '<button class="filter" type="button" data-format="" aria-pressed="' +
      (!onHidden && !state.format && !state.shelf && !state.status && !state.q) +
      '" title="回到整柜（不含收起的书），清掉丛书、状态、格式与搜索">全部（不含隐藏）<em>' +
      visibleTotal + '</em></button>';
    Object.keys(source).sort().forEach(function (f) {
      html += '<button class="filter" type="button" data-format="' + esc(f) + '" aria-pressed="' +
        (state.format === f) + '">' + esc(f.toUpperCase()) + '<em>' + source[f] + '</em></button>';
    });
    html += '<span class="filter-sep" aria-hidden="true"></span>' +
      '<button class="filter filter-hidden" type="button" data-scope="only" aria-pressed="' +
      onHidden + '" title="只看已隐藏的书">隐藏<em>' + hiddenCount + '</em></button>';
    filters.innerHTML = html;
    Array.prototype.forEach.call(filters.querySelectorAll('.filter'), function (btn) {
      btn.addEventListener('click', function () {
        if (btn.getAttribute('data-scope') === 'only') {
          state.hidden = state.hidden === 'only' ? '' : 'only';
          state.format = '';
          state.status = '';
          state.shelf = '';
          clearQuery();
        } else if (!btn.dataset.format) {
          // 「全部（不含隐藏）」是一排里的总闸：丛书、状态、格式、搜索一起归零，
          // 只留「不含隐藏」这条底线，点完看到的就是整柜。
          state.format = '';
          state.status = '';
          state.shelf = '';
          state.hidden = '';
          clearQuery();
        } else {
          // 一次只选一堆：点 EPUB 就只看整柜的 EPUB，之前选中的丛书与状态让出来，
          // 再点一次同一个就回到「全部」。这样按钮上的册数永远等于点完看到的。
          state.format = state.format === btn.dataset.format ? '' : btn.dataset.format;
          state.shelf = '';
          state.status = '';
          clearQuery();
        }
        renderRail();
        renderFilters();
        renderBooks();
      });
    });
  }

  function clock(iso) {
    return iso ? new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
  }

  function span(ms) {
    if (!ms && ms !== 0) return '';
    return ms < 1000 ? ms + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒';
  }

  async function renderStats() {
    try {
      var stats = await api('/api/stats');
      formats = stats.formats || {};
      visibleFormats = stats.visibleFormats || formats;
      hiddenFormats = stats.hiddenFormats || {};
      hiddenCount = stats.hiddenCount || 0;
      totalCount = typeof stats.count === 'number' ? stats.count : 0;
      transformCaps = stats.transform || null;
      lastScannedAt = stats.scannedAt;
      lastCount = stats.count;
      lastScanning = Boolean(stats.scanning);
      // 大标题是「藏书总量」，含收起的书——收起只是让它别占地方，没把它从书库拿走。
      document.getElementById('stat-count').textContent = totalCount;
      var when = stats.scannedAt ? new Date(stats.scannedAt).toLocaleString('zh-CN', {
        month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'
      }) : '从未';
      var bits = ['上次整理 ' + when];
      if (stats.scanning) bits.push('正在整理…');
      var last = stats.lastScan;
      if (last && last.scraped > 0) {
        bits.push('本次扫描 ' + last.scraped + ' 册 · ' + span(last.durationMs));
      }
      if (stats.autoScanMinutes) {
        bits.push('每 ' + stats.autoScanMinutes + ' 分钟自动整理');
        if (stats.nextScanAt && !stats.scanning) bits.push('下次 ' + clock(stats.nextScanAt));
      } else if (stats.scanOnStart) {
        bits.push('启动时自动整理');
      }
      if (!stats.converter) bits.push('镜像缺少 Kindle 解包器，MOBI/AZW3 无法在线阅读');
      document.getElementById('stat-meta').textContent = bits.join(' · ');
      renderRail();
      renderFilters();
    } catch (e) {
      document.getElementById('stat-meta').textContent = '书房暂时无法访问';
      toast(e.message);
    }
  }

  // Background scans (startup / timer) change the shelf without a page reload.
  // Poll the cheap stats endpoint and refresh only when a new scan finished.
  async function pollStats() {
    if (document.hidden) return;
    try {
      var stats = await api('/api/stats');
      // 空丛书由服务端定时清掉，没有新扫描也一样要跟上：条数对不上就重拉左栏。
      if (typeof stats.shelfCount === 'number' && stats.shelfCount !== shelves.length) {
        await loadShelves();
      }
      var scanning = Boolean(stats.scanning);
      if (scanning !== lastScanning) {
        await renderStats();
        return;
      }
      if (lastScannedAt && stats.scannedAt && stats.scannedAt !== lastScannedAt) {
        var last = stats.lastScan;
        // A scan that only re-stat'ed an unchanged shelf has nothing to show:
        // update the caption and leave the grid alone.
        if (last && last.changed === false) {
          await renderStats();
          return;
        }
        var added = stats.count - lastCount;
        toast(added > 0 ? ('书房已更新，新增 ' + added + ' 册') : '书房已更新');
        await renderStats();
        await loadShelves();
        await renderBooks();
      }
    } catch (e) { /* stay quiet: a transient poll failure is not user-facing */ }
  }

  async function rescan() {
    rescanBtn.disabled = true;
    rescanBtn.textContent = '扫描中…';
    try {
      var result = await api('/api/rescan', { method: 'POST' });
      var st = result.stats || {};
      var msg = '已整理 ' + result.count + ' 册';
      if (st.durationMs !== undefined) msg += ' · ' + span(st.durationMs);
      toast(msg);
      await renderStats();
      await loadShelves();
      await renderBooks();
      await renderReading();
      await renderContinue();
    } catch (e) {
      toast(e.message);
    } finally {
      rescanBtn.disabled = false;
      rescanBtn.textContent = '扫描';
    }
  }

  // 升/降序按钮在「猜你想看」下说「最热/最冷」更直白，别的排序还是升序降序。
  function syncOrder() {
    var btn = document.getElementById('order');
    if (!btn) return;
    if (state.sort === 'guess') {
      btn.textContent = state.order === 'asc' ? '最冷在前' : '最热在前';
      btn.title = state.order === 'asc' ? '现在最冷门的在前，点一下翻过来' : '现在最想看的在前，点一下翻过来';
    } else {
      btn.textContent = state.order === 'asc' ? '升序' : '降序';
      btn.title = '切换升降序';
    }
  }

  var searchTimer;
  var logTimer;
  var searchBox = document.getElementById('search');
  function applySearch() {
    // 回车或上屏触发的「这就搜」：取消防抖立刻出结果。
    clearTimeout(searchTimer);
    state.q = searchBox.value.trim();
    renderBooks();
  }
  function scheduleSearch() {
    // 边打边筛：停手 180ms 自动搜；停手一秒二还在看，就当真的搜了这一次。
    clearTimeout(searchTimer);
    clearTimeout(logTimer);
    searchTimer = setTimeout(applySearch, 180);
    logTimer = setTimeout(function () { logSearch(searchBox.value.trim()); }, 1200);
  }
  searchBox.addEventListener('input', function (e) {
    // 输入法还在拼字，上屏之前不算搜索（上屏那一下由 compositionend 兜底）。
    if (e.isComposing) return;
    scheduleSearch();
  });
  // Chrome 里拼音上屏的最后一下 input 事件 isComposing 仍是 true，会被上面
  // 吞掉且不再有后续事件——不在这里补，中文打完就永远搜不出来（用户亲测踩坑）。
  searchBox.addEventListener('compositionend', scheduleSearch);
  // 回车 = 明确的「我就要找这个」：立刻搜、立刻记账，不等防抖。
  // 输入法拼字途中的回车是上屏用的，不是确认搜索，跳过。
  searchBox.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.isComposing) return;
    applySearch();
    clearTimeout(logTimer);
    logSearch(searchBox.value.trim());
  });

  // 搜索也当一票：词本身记到服务端，「猜你想看」拿它给书名/作者命中的书加分，
  // 同一个词搜得越多加得越多。只发词，不发打开了哪本书。
  var lastLog = { q: '', at: 0 };
  function logSearch(text) {
    var q = String(text || '').trim();
    if (q.length < 2) return;
    var now = Date.now();
    // 输入法上屏与回车常常连着来，五秒内同一个词只记一次。
    if (q === lastLog.q && now - lastLog.at < 5000) return;
    lastLog = { q: q, at: now };
    fetch('/api/taste/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: q })
    }).catch(function () {});
  }

  document.getElementById('sort').addEventListener('change', function (e) {
    state.sort = e.target.value;
    // 每种排序有自己的合理方向：猜你想看是最热在前，书名是 A→Z。
    state.order = state.sort === 'guess' ? 'desc' : 'asc';
    syncOrder();
    renderBooks();
  });

  document.getElementById('order').addEventListener('click', function () {
    state.order = state.order === 'asc' ? 'desc' : 'asc';
    syncOrder();
    renderBooks();
  });

  Array.prototype.forEach.call(document.querySelectorAll('.view-switch button'), function (btn) {
    btn.addEventListener('click', function () {
      state.view = btn.dataset.view;
      Array.prototype.forEach.call(document.querySelectorAll('.view-switch button'), function (b) {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      renderBooks();
    });
  });

  rescanBtn.addEventListener('click', rescan);
  document.getElementById('empty-rescan').addEventListener('click', rescan);

  renderStats();
  loadShelves();
  renderReading();
  syncOrder();
  renderBooks();
  renderContinue();
  setInterval(pollStats, 10000);

  /*
   * 首次部署：密码还是默认的 admin，管理权被后端冻结，所以顶栏一个按钮都不会出现。
   * 不说一句的话，主人只会以为「设置按钮怎么没了」。这条浮在底部，改完就消失。
   */
  function showPasswordBanner() {
    if (document.getElementById('pw-banner')) return;
    var bar = document.createElement('div');
    bar.id = 'pw-banner';
    bar.className = 'pw-banner';
    bar.innerHTML =
      '<span>管理员密码还是默认的 <code>admin</code>，知道网址的人都猜得到。改掉它才能管理书房。</span>' +
      '<a href="/login.html?step=change">去改密码</a>';
    document.body.appendChild(bar);
  }

  // 能不能改数据，全站只认这一个布尔。默认值 false——在 /api/auth/status
  // 回来之前，所有人都按游客对待，宁可少给，不可多给。
  var mayWrite = false;
  var WRITE_HINT = '先在地址栏打开 /settings 并验证管理员密码';

  /**
   * 写操作统一闸门。服务端已经默认拒绝所有 POST/PUT/DELETE 了（白名单只放行读），
   * 这里再拦一道，是为了不让访客点了弹输入框、填完才吃一个 401——那种体验像坏了。
   * 按钮真 disabled 是第二道；有些入口是 span role=button、没法 disabled（丛书行的
   * ✎ 和 ×），就靠这一道兜住键盘和脚本触发。
   */
  function canWrite() {
    if (mayWrite) return true;
    toast(WRITE_HINT);
    return false;
  }

  /**
   * 所有会动数据的控件，访客一律灰着锁上：看得见书房能做什么，但点不动。
   * 不是藏起来——藏了访客不知道少了什么。真 button 用 disabled，span 角色按钮
   * （丛书行的 ✎/×）用 pointer-events + tabindex 断掉鼠标和键盘两条路。
   * 动态生成的按钮在每次 renderRail / renderSheet 之后会重新过一遍这里。
   */
  function lockAdminButtons() {
    var ids = [
      'rescan', 'select-mode', 'empty-rescan',
      'rail-series-new', 'rail-series-reset',
      'batch-all', 'batch-hide', 'batch-unhide', 'batch-series', 'batch-move',
      'book-sheet-rescan', 'book-sheet-hide', 'book-sheet-shelf-btn',
      'shelf-new-btn', 'series-new-btn'
    ];
    ids.forEach(function (id) {
      var btn = document.getElementById(id);
      if (!btn) return;
      btn.disabled = true;
      btn.title = WRITE_HINT;
    });
    // 丛书行的改名/删除是 span role=button，disabled 对它们没用。
    document.documentElement.classList.add('is-locked');
    Array.prototype.forEach.call(document.querySelectorAll('[data-rename-series], [data-del-series]'), function (el) {
      el.setAttribute('aria-disabled', 'true');
      el.setAttribute('tabindex', '-1');
      el.title = WRITE_HINT;
    });
    // 拖动排序也是写操作（保存到 series.json），访客不该能拖。
    Array.prototype.forEach.call(document.querySelectorAll('[data-series]'), function (el) {
      el.setAttribute('draggable', 'false');
    });
  }

  // 管理员确认后把所有控件放回去。跟 lock 用同一份清单，不会漏。
  function unlockAdminButtons() {
    var ids = [
      'rescan', 'select-mode', 'empty-rescan',
      'rail-series-new', 'rail-series-reset',
      'batch-all', 'batch-hide', 'batch-unhide', 'batch-series', 'batch-move',
      'book-sheet-rescan', 'book-sheet-hide', 'book-sheet-shelf-btn',
      'shelf-new-btn', 'series-new-btn'
    ];
    ids.forEach(function (id) {
      var btn = document.getElementById(id);
      if (btn) btn.disabled = false;
    });
    document.documentElement.classList.remove('is-locked');
    Array.prototype.forEach.call(document.querySelectorAll('[data-rename-series], [data-del-series]'), function (el) {
      el.removeAttribute('aria-disabled');
      if (el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
      el.removeAttribute('title');
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-series]'), function (el) {
      el.setAttribute('draggable', 'true');
    });
  }

  // 扫描、整理默认是灰的、真 disabled，验过密码、刷新一次才恢复成正常颜色。
  // 拿不到状态就按游客处理：宁少一个能点的按钮，不给一个点了会报错的按钮。
  fetch('/api/auth/status', { credentials: 'same-origin' })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (status) {
      if (!status) { lockAdminButtons(); return; }
      // 还没改默认密码：这时候不是「没登录」，是「权限被冻结」，得先引导去改。
      if (status.mustChangePassword) {
        showPasswordBanner();
        lockAdminButtons();
        return;
      }
      if (!status.admin) { lockAdminButtons(); return; }
      mayWrite = true;
      document.documentElement.classList.add('is-admin');
      unlockAdminButtons();
    })
    .catch(function () {
      // 拿不到状态就按游客处理：宁少一个按钮，不给一个点了会报错的按钮。
    });
})();

/* ---------- 顶栏昼夜快切：深色主题（夜读/墨影/青屿）↔ 纸笺，一键切换并保存 ----------
 * 深色系四选一的时候记住当时用的那套，从纸笺回来还给用户同一套，不是死回夜读。
 * 只提交 theme 一个字段：服务端 /api/settings 是合并式保存，其余设置不受影响。 */
(function () {
  var btn = document.getElementById('day-night');
  if (!btn) return;
  var root = document.documentElement;
  var metaColors = { night: '#0B121C', paper: '#EFE9DC', ink: '#07090B', tide: '#071A1B' };
  var lastDark = 'night';
  btn.addEventListener('click', function () {
    var cur = root.getAttribute('data-app-theme') || 'night';
    var next;
    if (cur === 'paper') { next = lastDark; }
    else { lastDark = cur; next = 'paper'; }
    root.setAttribute('data-app-theme', next);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && metaColors[next]) meta.setAttribute('content', metaColors[next]);
    btn.title = next === 'paper' ? '切回深色主题' : '切换到白天（纸笺）';
    fetch('/api/settings', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: next })
    }).catch(function () { /* 游客存不了就只当次生效，刷新回默认，不打扰 */ });
  });
})();
