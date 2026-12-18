(function () {
  'use strict';
  var DEFAULTS = {
    unlimitedClone: false,
    blockPerf: false,
    stagePerf: false,
    fixWarp: false,
    unlockAudio: false,
    unlockVideo: false,
    unlockMidi: false,
    importOpt: false,
    listPasteOpt: false,
    cloneLayer: false,
    listVirtual: false,
    collabExport: false,
    backgroundRun: false
  };
  // v2.1.4 移除的旧开关：一次性从 storage 删除，避免残留
  var REMOVED_KEYS = ['cloudLocal', 'cloudList'];
  // 这些开关写死在 webpack 模块工厂源码或 canvas 创建参数里，改动后需刷新页面
  var REFRESH_KEYS = ['stagePerf', 'cloneLayer', 'collabExport',
    'unlockAudio', 'unlockVideo', 'unlockMidi'];
  var EDITOR_URL = /(127\.0\.0\.1:19234|localhost:19234|kitten\.codemao\.cn|kitten4\.codemao\.cn|old-kitten\.codemao\.cn|exam-kitten\.codemao\.cn)/i;
  var KEYS = Object.keys(DEFAULTS);
  var inputs = Array.prototype.slice.call(document.querySelectorAll('input[data-key]'));
  var statusEl = document.getElementById('status');
  var countEl = document.getElementById('activeCount');
  var dlAudio = document.getElementById('dlAudio');
  var dlVideo = document.getElementById('dlVideo');
  var audioInfo = document.getElementById('audioInfo');
  var videoInfo = document.getElementById('videoInfo');
  var audioList = document.getElementById('audioList');
  var videoList = document.getElementById('videoList');
  var LEGACY_CULL = 'blockCulling';

  function readInputs() {
    var next = {};
    KEYS.forEach(function (k) { next[k] = false; });
    inputs.forEach(function (input) { next[input.dataset.key] = !!input.checked; });
    return next;
  }

  function updateCount() {
    if (!countEl) return;
    var n = 0;
    inputs.forEach(function (input) { if (input.checked) n++; });
    countEl.textContent = n;
  }

  // 不自动刷新：开关需要刷新才生效时，先问用户，同意后才刷新。
  function askRefresh() {
    if (!window.confirm('此设置需要刷新编辑器页面才能生效。\n现在刷新编辑器吗？')) {
      flash('设置已保存 · 刷新后生效');
      return;
    }
    chrome.tabs.query({}, function (tabs) {
      var hit = 0;
      (tabs || []).forEach(function (tab) {
        if (EDITOR_URL.test(tab.url || '')) { chrome.tabs.reload(tab.id); hit++; }
      });
      flash(hit ? '设置已保存 · 已刷新编辑器' : '设置已保存 · 未找到编辑器标签页');
    });
  }

  // 初始状态：storage 里没有值时全部关闭
  chrome.storage.local.get(DEFAULTS, function (settings) {
    chrome.storage.local.get(LEGACY_CULL, function (legacy) {
      if (legacy && legacy[LEGACY_CULL]) settings.blockPerf = true;
      inputs.forEach(function (input) { input.checked = !!settings[input.dataset.key]; });
      updateCount();
      chrome.storage.local.set(readInputs(), function () {
        if (legacy && legacy[LEGACY_CULL]) chrome.storage.local.remove(LEGACY_CULL);
        chrome.storage.local.remove(REMOVED_KEYS);
      });
    });
  });

  function flash(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    setTimeout(function () { statusEl.textContent = '设置已自动保存'; }, 1800);
  }

  /* ---------- 资源导出 ---------- */
  function pageSummary() {
    var b = window.__kittenBoost;
    return b && b.getResourceSummary ? b.getResourceSummary() : null;
  }
  function pageData(kind) {
    var b = window.__kittenBoost;
    return b && b.getResourceData ? b.getResourceData(kind) : [];
  }

  function withEditor(cb) {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      if (!tab || !EDITOR_URL.test(tab.url || '')) {
        flash('请先打开 Kitten / Kitten4 编辑器');
        return;
      }
      cb(tab.id);
    });
  }

  function runInPage(tabId, fn, args, cb) {
    var injection = { target: { tabId: tabId }, world: 'MAIN', func: fn, args: args || [] };
    var ret;
    try { ret = chrome.scripting.executeScript(injection); } catch (e) { cb(null); return; }
    if (ret && typeof ret.then === 'function') {
      ret.then(function (res) {
        cb(res && res[0] ? res[0].result : null);
      }).catch(function () { cb(null); });
    } else {
      cb(null);
    }
  }

  function formatSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function renderAssetList(container, kind, list) {
    if (!container) return;
    container.textContent = '';
    (list || []).forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'asset-item';

      var name = document.createElement('span');
      name.className = 'asset-name';
      name.textContent = item.name;
      name.title = item.name;

      var size = document.createElement('span');
      size.className = 'asset-size';
      size.textContent = formatSize(item.size);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"/></svg>';
      btn.title = '下载 ' + item.name;
      btn.setAttribute('aria-label', '下载 ' + item.name);
      btn.addEventListener('click', function () {
        downloadKind(kind, item.index);
      });

      row.appendChild(name);
      row.appendChild(size);
      row.appendChild(btn);
      container.appendChild(row);
    });
  }

  function refreshResourceInfo() {
    withEditor(function (tabId) {
      runInPage(tabId, function () {
        var b = window.__kittenBoost;
        if (!b || !b.getResourceDataAsync) return null;
        // 异步扫描 IndexedDB 拿回 base64，再交给 popup 渲染
        return Promise.all([
          b.getResourceDataAsync('audio'),
          b.getResourceDataAsync('video')
        ]).then(function (r) {
          return { audio: r[0] || [], video: r[1] || [] };
        });
      }, null, function (info) {
        if (!info || !info.audio || !info.video) {
          audioInfo.textContent = '未检测到作品资源';
          videoInfo.textContent = '未检测到作品资源';
          renderAssetList(audioList, 'audio', []);
          renderAssetList(videoList, 'video', []);
          dlAudio.disabled = true;
          dlVideo.disabled = true;
          return;
        }
        var aSize = 0, vSize = 0;
        info.audio.forEach(function (x) { aSize += x.size; });
        info.video.forEach(function (x) { vSize += x.size; });
        audioInfo.textContent = info.audio.length
          ? info.audio.length + ' 个 · ' + formatSize(aSize)
          : '当前作品没有音频';
        videoInfo.textContent = info.video.length
          ? info.video.length + ' 个 · ' + formatSize(vSize)
          : '当前作品没有视频';
        dlAudio.disabled = info.audio.length === 0;
        dlVideo.disabled = info.video.length === 0;
        renderAssetList(audioList, 'audio', info.audio);
        renderAssetList(videoList, 'video', info.video);
      });
    });
  }

  function startDownload(item) {
    if (!item) return;
    chrome.downloads.download({
      url: item.url,
      filename: item.name,
      conflictAction: 'uniquify'
    }, function (id) {
      var err = chrome.runtime.lastError;
      if (id && !err) return;
      // 某些环境不接受 data: URL，回退为 Blob URL
      fetch(item.url).then(function (r) { return r.blob(); }).then(function (blob) {
        var u = URL.createObjectURL(blob);
        chrome.downloads.download({ url: u, filename: item.name, conflictAction: 'uniquify' }, function () {
          setTimeout(function () { URL.revokeObjectURL(u); }, 60000);
        });
      }).catch(function () {});
    });
  }

  function downloadKind(kind, index) {
    withEditor(function (tabId) {
      runInPage(tabId, function (k) {
        var b = window.__kittenBoost;
        if (!b || !b.getResourceDataAsync) return [];
        return b.getResourceDataAsync(k);
      }, [kind], function (list) {
        var label = kind === 'video' ? '视频' : '音频';
        if (!list || !list.length) {
          flash('当前作品没有可下载的' + label);
          return;
        }
        if (typeof index === 'number') {
          var item = list.filter(function (x) { return x.index === index; })[0] || list[index];
          if (!item) return;
          startDownload(item);
          flash('已开始下载 ' + item.name);
          return;
        }
        list.forEach(startDownload);
        flash('已开始下载 ' + list.length + ' 个' + label);
      });
    });
  }

  if (dlAudio) dlAudio.addEventListener('click', function () { downloadKind('audio'); });
  if (dlVideo) dlVideo.addEventListener('click', function () { downloadKind('video'); });

  inputs.forEach(function (input) {
    input.addEventListener('change', function () {
      var next = readInputs();
      var needReload = REFRESH_KEYS.indexOf(input.dataset.key) !== -1;
      updateCount();
      chrome.storage.local.set(next, function () {
        if (needReload) askRefresh();
        else flash('已' + (input.checked ? '开启' : '关闭'));
      });
    });
  });

  refreshResourceInfo();
})();
