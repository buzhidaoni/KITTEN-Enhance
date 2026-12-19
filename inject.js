(function () {
  'use strict';

  var STORAGE_KEY = '__kitten_boost_settings__';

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

  function fresh() {
    var o = {};
    for (var k in DEFAULTS) if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) o[k] = false;
    return o;
  }

  function readSettings() {
    var out = fresh();
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return out;
      var obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (var k in out) if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = !!obj[k];

        if (obj.blockCulling) out.blockPerf = true;
      }
    } catch (e) {}
    return out;
  }

  var S = readSettings();

  window.__kittenBoost = {
    getSettings: function () { return JSON.parse(JSON.stringify(S)); },
    isConfigPatched: function () { return configClassPatched; },
    isSourcePatched: function () { return sourcePatchedCount > 0; },
    getResourceSummary: resourceSummary,
    getResourceData: resourceData,
    getCollabInfo: getCollabInfo,
    collabDownload: collabDownload,
    addToBackpack: addToBackpack,
    getResourceDataAsync: getResourceDataAsync,
    getDiagnostics: function () {
      return {
        hasExport: typeof nativeExportSave === 'function',
        hasBackpack: typeof saveBackpackAction === 'function',
        hasStore: !!appStore,
        hasDocProvider: !!docProvider,
        metaAudio: Object.keys(docMeta.audio).length,
        metaVideo: Object.keys(docMeta.video).length,
        assetsAudio: capturedAssets.audio.length,
        assetsVideo: capturedAssets.video.length
      };
    }
  };

  var nativeRaf = typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : function (cb) { return setTimeout(function () { cb(nowMs()); }, 16); };
  var nativeCaf = typeof window.cancelAnimationFrame === 'function'
    ? window.cancelAnimationFrame.bind(window)
    : function (id) { clearTimeout(id); };
  var rafQueue = [];
  var rafFlushing = null;
  var rafSeq = 0;
  var rafPending = false;
  var rafPendingKind = '';
  var rafHandle = null;
  var bgWorker = null;
  var bgWorkerUrl = '';
  var bgWorkerRunning = false;
  var bgFallbackTimer = null;

  function nowMs() {
    try {
      if (window.performance && typeof performance.now === 'function') return performance.now();
    } catch (e) {}
    return Date.now();
  }

  function flushRaf(ts) {
    rafPending = false;
    rafPendingKind = '';
    rafHandle = null;
    var batch = rafQueue;
    rafFlushing = batch;
    rafQueue = [];
    for (var i = 0; i < batch.length; i++) {
      var item = batch[i];
      if (item.cancelled) continue;
      try {
        item.cb(typeof ts === 'number' ? ts : nowMs());
      } catch (err) {

        (function (e) { setTimeout(function () { throw e; }, 0); })(err);
      }
    }
    rafFlushing = null;
    if (rafQueue.length) scheduleRaf();
  }

  function scheduleRaf() {
    if (rafPending) return;
    if (document.hidden) {
      if (S.backgroundRun) {
        rafPending = true;
        rafPendingKind = 'worker';
        startBgTicker();
      } else {

        rafPending = true;
        rafPendingKind = 'wait';
      }
      return;
    }
    rafPending = true;
    rafPendingKind = 'native';
    rafHandle = nativeRaf(flushRaf);
  }

  function onBgTick() {
    if (!S.backgroundRun) return;
    if (document.hidden && rafPending && rafPendingKind === 'worker') {
      flushRaf(nowMs());
    }
  }

  function startBgTicker() {
    if (bgWorkerRunning) return;
    bgWorkerRunning = true;
    if (!bgWorker) {
      try {
        var workerCode = "var t=null;onmessage=function(e){if(e.data==='start'){if(t===null)t=setInterval(function(){postMessage(1)},16);}else if(e.data==='stop'){if(t!==null){clearInterval(t);t=null;}}};";
        bgWorkerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
        bgWorker = new Worker(bgWorkerUrl);
        bgWorker.onmessage = onBgTick;
        bgWorker.onerror = function () {};
      } catch (e) {
        bgWorker = null;
      }
    }
    if (bgWorker) {
      try { bgWorker.postMessage('start'); } catch (e) {}
    } else if (bgFallbackTimer === null) {

      bgFallbackTimer = setInterval(onBgTick, 16);
    }
  }

  function stopBgTicker() {
    if (!bgWorkerRunning && bgFallbackTimer === null) return;
    bgWorkerRunning = false;
    if (bgWorker) {
      try { bgWorker.postMessage('stop'); } catch (e) {}
    }
    if (bgFallbackTimer !== null) {
      clearInterval(bgFallbackTimer);
      bgFallbackTimer = null;
    }
  }

  function applyBackgroundRun() {
    if (!document.hidden) {
      stopBgTicker();
      if (rafQueue.length && (!rafPending || rafPendingKind === 'wait')) {
        rafPending = false;
        rafPendingKind = '';
        rafHandle = null;
        scheduleRaf();
      }
      return;
    }
    if (S.backgroundRun) {
      if (rafPendingKind === 'native' || rafPendingKind === 'wait') {
        if (rafPendingKind === 'native' && rafHandle !== null) {
          try { nativeCaf(rafHandle); } catch (e) {}
        }
        rafPending = false;
        rafPendingKind = '';
        rafHandle = null;
      }
      if (rafQueue.length && !rafPending) scheduleRaf();
    } else {
      stopBgTicker();
      if (rafPending && rafPendingKind === 'worker') {
        rafPending = true;
        rafPendingKind = 'wait';
      }
    }
  }

  try {
    window.requestAnimationFrame = function (cb) {
      if (typeof cb !== 'function') throw new TypeError('requestAnimationFrame callback must be a function');
      var id = ++rafSeq;
      rafQueue.push({ id: id, cb: cb, cancelled: false });
      scheduleRaf();
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      var lists = [rafQueue, rafFlushing];
      for (var l = 0; l < lists.length; l++) {
        var list = lists[l];
        if (!list) continue;
        for (var i = 0; i < list.length; i++) {
          if (list[i].id === id) { list[i].cancelled = true; return; }
        }
      }
    };
  } catch (e) {}

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      stopBgTicker();
      if (rafPendingKind === 'worker' || rafPendingKind === 'wait') {
        rafPending = false;
        rafPendingKind = '';
        rafHandle = null;
      }
      if (rafQueue.length) scheduleRaf();
      return;
    }

    if (rafPendingKind === 'native') {
      if (rafHandle !== null) {
        try { nativeCaf(rafHandle); } catch (e) {}
      }
      rafPending = false;
      rafPendingKind = '';
      rafHandle = null;
    }
    if (rafQueue.length) {
      if (S.backgroundRun) {
        scheduleRaf();
      } else if (!rafPending) {
        rafPending = true;
        rafPendingKind = 'wait';
      }
    }
  }, false);

  var styleEl = document.createElement('style');
  styleEl.id = '__kitten_boost_style__';
  (document.head || document.documentElement).appendChild(styleEl);

  var BLOCK_CSS = [
    '.blocklyToolboxDiv, .blocklyTreeRow, .blocklyFlyoutCategory,',
    '.blocklyWidgetDiv, .blocklyTooltipDiv, .blocklyContextMenu {',
    '  transition: none !important;',
    '  animation: none !important;',
    '}',

    '.injectionDiv { contain: layout style; }',
    '.blocklySvg { overflow: hidden; }',

    '.blocklyTreeRow { content-visibility: auto; contain-intrinsic-size: auto 24px; }'
  ].join('\n');

  var LIST_VIRTUAL_CSS = [
    '[class*="edit_list"] [class*="list_item"] {',
    '  content-visibility: auto;',
    '  contain-intrinsic-size: auto 38px;',
    '  min-width: 0;',
    '}'
  ].join('\n');

  var STAGE_CSS = [
    '[class*="stage-container"], [class*="content_stage"],',
    '[class*="screen-n-stage"], [class*="stage_full_screen"] {',
    '  contain: layout paint;',
    '  filter: none !important;',
    '  -webkit-filter: none !important;',
    '  backdrop-filter: none !important;',
    '  -webkit-backdrop-filter: none !important;',
    '  transition: none !important;',
    '  animation: none !important;',
    '}'
  ].join('\n');

  function applyCSS() {
    styleEl.textContent =
      (S.blockPerf ? BLOCK_CSS + '\n' : '') +
      (S.listVirtual ? LIST_VIRTUAL_CSS + '\n' : '') +
      (S.stagePerf ? STAGE_CSS : '');
  }

  (function patchGetContext() {
    var proto = window.HTMLCanvasElement && window.HTMLCanvasElement.prototype;
    if (!proto || proto.__kbGetContextPatched) return;
    proto.__kbGetContextPatched = true;
    var orig = proto.getContext;
    proto.getContext = function (type, attrs) {
      if (S.stagePerf && /webgl|experimental-webgl/i.test(String(type))) {
        var a = {};
        if (attrs && typeof attrs === 'object') {
          for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) a[k] = attrs[k];
        }
        a.antialias = false;
        a.powerPreference = 'high-performance';
        a.preserveDrawingBuffer = false;
        return orig.call(this, type, a);
      }
      return orig.apply(this, arguments);
    };
  })();

  var patchedFactories = new WeakSet();
  var patchedClasses = new WeakSet();
  var configInstances = [];
  var configClassPatched = false;
  var sourcePatchedCount = 0;
  var docProvider = null;

  function findDocProvider(obj) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
    if (typeof obj.getDoc === 'function' &&
        (typeof obj.createDocFromBCM === 'function' || 'doc' in obj)) return obj;
    for (var k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      var v = obj[k];
      if (!v || (typeof v !== 'object' && typeof v !== 'function')) continue;
      if (typeof v.getDoc === 'function' &&
          (typeof v.createDocFromBCM === 'function' || 'doc' in v)) return v;
    }
    return null;
  }

  function findConfigClasses(obj) {
    var results = [];
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return results;
    var check = function (v, key) {
      if (typeof v !== 'function' || !v.prototype) return null;
      var p = v.prototype;
      if (typeof p.set !== 'function' && typeof p.get !== 'function') return null;
      var src = '';
      try {
        src = Function.prototype.toString.call(v) +
          (typeof p.set === 'function' ? Function.prototype.toString.call(p.set) : '') +
          (typeof p.get === 'function' ? Function.prototype.toString.call(p.get) : '');
      } catch (e) {}
      if (src.indexOf('per_entity_clone_limit') !== -1) return v;
      if (/ConfigImpl|ConfigurationImpl/i.test(key || '')) return v;
      return null;
    };
    try {
      for (var k in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
        var found = check(obj[k], k);
        if (found && results.indexOf(found) === -1) results.push(found);
      }
    } catch (e) {}
    return results;
  }

  function reapplyConfig() {
    for (var i = 0; i < configInstances.length; i++) {
      try { configInstances[i].set({}); } catch (e) {}
    }
  }

  function patchConfigClass(C) {
    if (!C || !C.prototype || patchedClasses.has(C)) return;
    var origSet = C.prototype.set;
    if (typeof origSet !== 'function') return;
    patchedClasses.add(C);
    configClassPatched = true;

    C.prototype.set = function (cfg) {
      var input = (cfg && typeof cfg === 'object') ? cfg : {};
      if (configInstances.indexOf(this) === -1) configInstances.push(this);
      return origSet.call(this, input);
    };

    var origGet = C.prototype.get;
    if (typeof origGet === 'function') {
      C.prototype.get = function () {
        var cfg = origGet.call(this);
        if (!cfg || typeof cfg !== 'object') return cfg;

        var needClone = S.unlimitedClone;
        var needWarp = S.fixWarp;
        var needImport = S.importOpt;
        if (!needClone && !needWarp && !needImport) return cfg;

        var out = {};
        for (var k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) out[k] = cfg[k];

        if (needClone) {

          out.per_entity_clone_limit = null;

          out.entity_max_clones_per_frame = 100000;
        }

        if (needWarp) {

          out.max_warp_iterations_per_interpreter_step = 50000;
          out.warp_interpreter_millisecond_time_limit = 1000;

          out.max_procedure_calls_per_interpreter_step = 500000;
          out.max_call_stack_size = 100000;
        }

        if (needImport) {

          out.block_pool_preallocation_size = Math.max(cfg.block_pool_preallocation_size || 0, 4096);
          out.opti_frame_pool_preallocation_size = Math.max(cfg.opti_frame_pool_preallocation_size || 0, 1024);
          out.opti_frame_pool_size_limit = 100000;

          out.reports_all_entities = false;
        }

        return out;
      };
    }

    try { reapplyConfig(); } catch (e) {}
  }

  function captureFromDocProvider(obj) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
    if (obj.__kplusDocWrapped) return;
    if (typeof obj.createDocFromBCM !== 'function' && typeof obj.setDoc !== 'function') return;
    obj.__kplusDocWrapped = true;
    if (typeof obj.createDocFromBCM === 'function') {
      var origCreate = obj.createDocFromBCM;
      obj.createDocFromBCM = function (bcm) {
        try { harvestMeta(bcm); } catch (e) {}
        return origCreate.apply(this, arguments);
      };
    }
    if (typeof obj.setDoc === 'function') {
      var origSet = obj.setDoc;
      obj.setDoc = function (doc) {
        try { harvestMeta(doc); } catch (e) {}
        return origSet.apply(this, arguments);
      };
    }
  }

  function inspectExports(mod, exports) {
    var list = findConfigClasses(exports);
    if (mod && mod.exports && mod.exports !== exports) {
      list = list.concat(findConfigClasses(mod.exports));
    }
    for (var i = 0; i < list.length; i++) patchConfigClass(list[i]);

    if (!docProvider) {
      docProvider = findDocProvider(exports) ||
        (mod && mod.exports ? findDocProvider(mod.exports) : null);
      if (docProvider) captureFromDocProvider(docProvider);
    }
    captureStore(exports);
    captureCollabApi(exports);
    if (mod && mod.exports && mod.exports !== exports) {
      captureStore(mod.exports);
      captureCollabApi(mod.exports);
    }
  }

  var appStore = null;
  function captureStore(exports) {
    if (appStore || !exports || typeof exports !== 'object') return;
    try {
      for (var k in exports) {
        if (!Object.prototype.hasOwnProperty.call(exports, k)) continue;
        var v = exports[k];
        if (!v || typeof v !== 'object') continue;
        if ((typeof v.get_state === 'function' || typeof v.getState === 'function') &&
            typeof v.dispatch === 'function') { appStore = v; return; }
      }
    } catch (e) {}
  }

  var nativeExportSave = null;
  var saveBackpackAction = null;
  function captureCollabApi(exports) {
    if (!exports || typeof exports !== 'object') return;
    try {
      for (var k in exports) {
        if (!Object.prototype.hasOwnProperty.call(exports, k)) continue;
        var v;
        try { v = exports[k]; } catch (e) { continue; }
        if (!v) continue;
        if (!nativeExportSave && k === 'export_save' && typeof v === 'function') {
          nativeExportSave = v;
        }
        if (!saveBackpackAction && k === 'action_send_save_backpack_request' && typeof v === 'function') {
          saveBackpackAction = v;
        }
      }
    } catch (e) {}
  }

  var capturedAssets = { audio: [], video: [] };
  var assetSeen = { audio: {}, video: {} };
  var docMeta = { audio: {}, video: {} };

  function extFromUrl(url, kind) {
    var m = /^data:(?:audio|video)\/([a-z0-9.+-]+)/i.exec(url || '');
    var t = m ? m[1].toLowerCase() : '';
    if (t === 'mpeg' || t === 'mp3') return 'mp3';
    if (t === 'mp4') return 'mp4';
    if (t === 'x-wav' || t === 'wav') return 'wav';
    if (t === 'ogg') return 'ogg';
    if (t === 'webm') return 'webm';
    if (t === 'aac') return 'aac';
    if (t === 'flac') return 'flac';
    if (t === 'quicktime') return 'mov';
    return kind === 'audio' ? 'mp3' : 'mp4';
  }

  function nameFromUrl(u) {
    if (typeof u !== 'string' || !u || /^data:/i.test(u)) return '';
    var s = u.split(/[?#]/)[0];
    var last = s.split('/').pop() || '';
    if (!last || last === 'blob') return '';
    try { last = decodeURIComponent(last); } catch (e) {}
    last = last.replace(/^\d+[_-]/, '').replace(/^[a-f0-9]{16,}[_-]/i, '');
    return /\.[a-z0-9]{1,6}$/i.test(last) ? last : '';
  }

  function pickName(obj, id) {
    if (!obj || typeof obj !== 'object') return '';
    var fields = ['name', 'file_name', 'filename', 'fileName', 'title', 'file', 'label', 'original_name'];
    for (var i = 0; i < fields.length; i++) {
      var v = obj[fields[i]];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    var urls = [obj.url, obj.cdn_url, obj.base64_url, obj.path, obj.src];
    for (var j = 0; j < urls.length; j++) {
      var n = nameFromUrl(urls[j]);
      if (n) return n;
    }
    return '';
  }

  function fixMojibake(s) {
    if (typeof s !== 'string' || !/[\u00c0-\u00ff]/.test(s)) return s;
    try {
      var fixed = decodeURIComponent(escape(s));
      if (fixed && fixed.indexOf('%') === -1) return fixed;
    } catch (e) {}
    return s;
  }

  function safeName(name, url, kind) {
    var s = String(name || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim();
    if (!s) s = kind + '_' + Date.now();
    if (!/\.[a-z0-9]+$/i.test(s)) s += '.' + extFromUrl(url, kind);
    return s.slice(0, 120);
  }

  function addAsset(kind, url, name, id) {

    if (typeof url !== 'string' ||
        (url.indexOf('data:') !== 0 && !/^https?:\/\//i.test(url))) return;
    var key = String(id == null ? '' : id);
    if (assetSeen[kind][key]) {

      for (var i = 0; i < capturedAssets[kind].length; i++) {
        var cur = capturedAssets[kind][i].name;
        if (capturedAssets[kind][i].id === key && name &&
            (!cur || /^(音频|视频) \d+$/.test(cur))) {
          capturedAssets[kind][i].name = fixMojibake(String(name));
        }
      }
      return;
    }
    assetSeen[kind][key] = 1;
    capturedAssets[kind].push({
      id: key,
      name: String(name || (kind === 'audio' ? '音频' : '视频') + '_' + (key || capturedAssets[kind].length + 1)),
      url: url,
      size: /^data:/i.test(url) ? Math.floor(url.length * 3 / 4) : 0
    });
  }

  function harvestMeta(doc) {
    if (!doc || typeof doc !== 'object') return;
    try {
      if (doc.audio && typeof doc.audio === 'object') {
        for (var id in doc.audio) {
          if (!Object.prototype.hasOwnProperty.call(doc.audio, id)) continue;
          var a = doc.audio[id] || {};
          var nm = fixMojibake(pickName(a, id));
          docMeta.audio[id] = { name: nm, url: a.url || '', cdn: a.cdn_url || '' };
          if (typeof a.url === 'string' && a.url.indexOf('data:') === 0) {
            addAsset('audio', a.url, nm, id);
          }
        }
      }
    } catch (e) {}
    try {
      var vids = doc.theatre && doc.theatre.videos;
      if (vids && typeof vids === 'object') {
        for (var vid in vids) {
          if (!Object.prototype.hasOwnProperty.call(vids, vid)) continue;
          var v = vids[vid] || {};
          var vn = fixMojibake(pickName(v, vid));
          docMeta.video[vid] = { name: vn, url: v.url || '', cdn: v.cdn_url || '' };
          if (typeof v.url === 'string' && v.url.indexOf('data:') === 0) {
            addAsset('video', v.url, vn, vid);
          }
        }
      }
    } catch (e) {}
  }

  function harvestBcmText(text) {
    if (typeof text !== 'string' || text.length < 32) return;
    if (text.indexOf('"audio"') === -1 && text.indexOf('"videos"') === -1) return;
    try {
      var obj = JSON.parse(text);
      if (obj && typeof obj === 'object') harvestMeta(obj);
    } catch (e) {}
  }

  (function hookJsonParse() {
    var origParse = window.JSON && window.JSON.parse;
    if (!origParse || origParse.__kplusAssetsHooked) return;
    function hooked() {
      var obj = origParse.apply(this, arguments);
      try { if (obj && typeof obj === 'object') harvestMeta(obj); } catch (e) {}
      return obj;
    }
    hooked.__kplusAssetsHooked = true;
    try { window.JSON.parse = hooked; } catch (e) {}
  })();

  (function hookNetworkText() {
    if (typeof XMLHttpRequest === 'undefined') return;
    var OrigOpen = XMLHttpRequest.prototype.open;
    var OrigSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function () {
      this.__kplusBcmUrl = String(arguments[1] || '');
      return OrigOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var self = this;
      self.addEventListener('load', function () {
        try {
          if (/\.bcm|project|work|asset/i.test(self.__kplusBcmUrl || '')) {
            harvestBcmText(self.responseText);
          }
        } catch (e) {}
      });
      return OrigSend.apply(this, arguments);
    };
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function (input) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var p = origFetch.apply(this, arguments);
        try {
          if (/\.bcm|project|work|asset/i.test(url)) {
            p.then(function (resp) {
              try { resp.clone().text().then(harvestBcmText); } catch (e) {}
              return resp;
            });
          }
        } catch (e) {}
        return p;
      };
    }
  })();

  (function hookFileReader() {
    if (!window.FileReader || !window.FileReader.prototype) return;
    var proto = window.FileReader.prototype;
    if (proto.__kplusFrHooked) return;
    proto.__kplusFrHooked = true;
    var origRead = proto.readAsText;
    proto.readAsText = function () {
      var self = this;
      self.addEventListener('load', function () {
        try { harvestBcmText(String(self.result || '')); } catch (e) {}
      });
      return origRead.apply(this, arguments);
    };
  })();

  function idbOpen(dbName, storeName) {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) return reject(new Error('no indexedDB'));
      var req;
      try { req = window.indexedDB.open(dbName); } catch (e) { return reject(e); }
      req.onerror = function () { reject(req.error); };
      req.onsuccess = function () {
        var db = req.result;
        var names = [];
        try { names = Array.prototype.slice.call(db.objectStoreNames || []); } catch (e) {}
        var target = names.indexOf(storeName) >= 0 ? storeName : (names[0] || storeName);
        try {
          var tx = db.transaction(target, 'readonly');
          resolve({ db: db, store: tx.objectStore(target) });
        } catch (e) { reject(e); }
      };
    });
  }

  function idbGetAll(dbName, storeName) {
    return idbOpen(dbName, storeName).then(function (ctx) {
      return new Promise(function (resolve) {
        var out = [];
        var curReq;
        try { curReq = ctx.store.openCursor(); }
        catch (e) { try { ctx.db.close(); } catch (e2) {} return resolve(out); }
        curReq.onerror = function () { try { ctx.db.close(); } catch (e) {} resolve(out); };
        curReq.onsuccess = function () {
          var cursor = curReq.result;
          if (!cursor) { try { ctx.db.close(); } catch (e) {} return resolve(out); }
          var k = String(cursor.key || '');
          var val = cursor.value;

          if (val && typeof val === 'object' &&
              (val.audio || (val.theatre && val.theatre.videos))) {
            try { harvestMeta(val); } catch (e) {}
          }
          if ((typeof val === 'string' && val.indexOf('data:') === 0) ||
              (val && typeof val === 'object' && typeof val.base64 === 'string')) {
            out.push({ key: k, value: typeof val === 'string' ? val : val.base64 });
          }
          cursor.continue();
        };
      });
    }).catch(function () { return []; });
  }

  var IDB_CANDIDATES = [
    ['kitten 1.0', 'keyvaluepairs'],
    ['kitten 1.0', 'keyvaluestore'],
    ['kitten4', 'keyvaluepairs'],
    ['kitten', 'keyvaluepairs']
  ];

  function matchAssetId(rawKey) {
    if (!rawKey) return null;
    var cands = [rawKey];
    var parts = rawKey.split(/[-_]/);
    for (var i = parts.length - 1; i >= 0; i--) if (parts[i]) cands.push(parts[i]);
    for (var p = 0; p < cands.length; p++) {
      var c = cands[p];
      if (Object.prototype.hasOwnProperty.call(docMeta.audio, c)) return ['audio', c];
      if (Object.prototype.hasOwnProperty.call(docMeta.video, c)) return ['video', c];
    }
    for (var id in docMeta.audio) {
      if (id && rawKey.indexOf(id) >= 0) return ['audio', id];
    }
    for (var vid in docMeta.video) {
      if (vid && rawKey.indexOf(vid) >= 0) return ['video', vid];
    }
    return null;
  }

  function scanIndexedDB() {

    try { harvestMeta(getLiveDoc()); } catch (e) {}
    try { harvestMeta(storeDoc()); } catch (e) {}
    var chain = Promise.resolve([]);
    IDB_CANDIDATES.forEach(function (c) {
      chain = chain.then(function (acc) {
        if (acc.length) return acc;
        return idbGetAll(c[0], c[1]);
      });
    });
    return chain.then(function (items) {

      function findItem(id) {
        if (!id) return null;
        for (var i = 0; i < items.length; i++) {
          var k = String(items[i].key || '');
          if (k === id || k === '-' + id || k.indexOf(id) >= 0) return items[i];
        }
        return null;
      }
      function normUrl(u, kind) {
        if (typeof u !== 'string' || !u) return '';
        if (u.indexOf('data:') === 0) return u;
        if (/^https?:\/\//i.test(u)) return u;
        var mime = kind === 'audio' ? 'audio/mpeg' : 'video/mp4';
        return 'data:' + mime + ';base64,' + u.replace(/^data:[^,]+,/, '');
      }
      var aIds = Object.keys(docMeta.audio);
      var vIds = Object.keys(docMeta.video);

      if (aIds.length || vIds.length) {

        aIds.forEach(function (id) {
          var meta = docMeta.audio[id] || {};
          var it = findItem(id);
          var url = normUrl(it ? it.value : (meta.url || meta.cdn), 'audio');
          var nice = fixMojibake(pickName(meta, id)) || ('音频 ' + (capturedAssets.audio.length + 1));
          addAsset('audio', url, nice, id);
        });
        vIds.forEach(function (id) {
          var meta = docMeta.video[id] || {};
          var it = findItem(id);
          var url = normUrl(it ? it.value : (meta.url || meta.cdn), 'video');
          var nice = fixMojibake(pickName(meta, id)) || ('视频 ' + (capturedAssets.video.length + 1));
          addAsset('video', url, nice, id);
        });
      } else {

        items.forEach(function (it) {
          var kind = null;
          if (/^data:audio\//i.test(it.value)) kind = 'audio';
          else if (/^data:video\//i.test(it.value)) kind = 'video';
          if (!kind) return;
          var seq = capturedAssets[kind].length + 1;
          addAsset(kind, it.value, (kind === 'audio' ? '音频 ' : '视频 ') + seq, it.key);
        });
      }
      return { audio: capturedAssets.audio.slice(), video: capturedAssets.video.slice() };
    });
  }

  function storeDoc() {
    if (!appStore) return null;
    try {
      var st = typeof appStore.get_state === 'function'
        ? appStore.get_state() : appStore.getState();
      if (!st) return null;
      var roots = [st, st.project_state, st.project, st.theatre_state, st.doc_state];
      for (var i = 0; i < roots.length; i++) {
        var r = roots[i];
        if (!r || typeof r !== 'object') continue;
        var doc = r.doc || r.project_doc || r.current_doc || r.bcm;
        if (doc && (doc.audio || (doc.theatre && doc.theatre.videos))) return doc;
      }
    } catch (e) {}
    return null;
  }

  function getLiveDoc() {
    if (!docProvider || typeof docProvider.getDoc !== 'function') return null;
    try { return docProvider.getDoc() || null; } catch (e) { return null; }
  }

  function collectResources() {
    try { harvestMeta(getLiveDoc()); } catch (e) {}
    try { harvestMeta(storeDoc()); } catch (e) {}
    return {
      audio: capturedAssets.audio.slice(),
      video: capturedAssets.video.slice()
    };
  }

  function resourceSummary() {
    var r = collectResources();
    return {
      audio: r.audio.map(function (x) { return { name: x.name, size: x.size }; }),
      video: r.video.map(function (x) { return { name: x.name, size: x.size }; })
    };
  }

  function resourceData(kind) {
    var r = collectResources();
    var list = kind === 'video' ? r.video : r.audio;
    return list.map(function (x, i) {
      return {
        index: i,
        name: safeName(x.name, x.url, kind === 'video' ? 'video' : 'audio'),
        url: x.url,
        size: x.size
      };
    });
  }

  function getResourceDataAsync(kind) {
    return scanIndexedDB().then(function () {
      return resourceData(kind);
    });
  }

  function storeState() {
    if (!appStore) return null;
    try {
      return typeof appStore.get_state === 'function' ? appStore.get_state() : appStore.getState();
    } catch (e) { return null; }
  }

  function getCollabInfo() {
    var st = storeState();
    var p = st && st.project_state;
    return {
      isCollab: !!(p && p.is_coll_work),
      role: p ? (p.role || '') : '',
      hasExport: typeof nativeExportSave === 'function',
      hasStore: !!appStore,
      hasBackpack: typeof saveBackpackAction === 'function',
      currentEntity: st && st.theatre_state ? (st.theatre_state.current_entity || '') : ''
    };
  }

  function collabDownload() {
    if (typeof nativeExportSave !== 'function') return false;
    try {
      var r = nativeExportSave();
      if (r && typeof r.catch === 'function') r.catch(function () {});
      return true;
    } catch (e) { return false; }
  }

  function addToBackpack() {
    var st = storeState();
    var id = st && st.theatre_state ? st.theatre_state.current_entity : null;
    if (!appStore || !id) return false;
    try {
      var action;
      if (typeof saveBackpackAction === 'function') {
        action = saveBackpackAction({ entity_id: id, type: 0 });
      } else {
        action = { type: 'save/backpack_requset', payload: { entity_id: id, type: 0 } };
      }
      appStore.dispatch(action);
      return true;
    } catch (e) { return false; }
  }

  var SOURCE_RULES = [

    {
      key: 'unlockAudio',
      find: 'function De(e){return!!Object.prototype.hasOwnProperty.call(K,e.type)}',
      repl: 'function De(e){return!0}'
    },

    {
      key: 'unlockAudio',
      find: 'function je(e){return!(e.size>10485760)}',
      repl: 'function je(e){return!0}'
    },

    {
      key: 'unlockAudio',
      find: 'accept:".mp3, .wav"',
      repl: 'accept:"audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac,.wma"'
    },

    {
      key: 'unlockVideo',
      find: 'P=function(e){return"video/mp4"===e.type||',
      repl: 'P=function(e){return!0||"video/mp4"===e.type||'
    },

    {
      key: 'unlockVideo',
      find: 'Y=function(e){return!(e.size>20971520)||',
      repl: 'Y=function(e){return!0||!(e.size>20971520)||'
    },

    {
      key: 'unlockVideo',
      find: 'G=function(){var e=c()(O.e.getDoc().theatre.videos);return 0===l()(e)||',
      repl: 'G=function(){var e=c()(O.e.getDoc().theatre.videos);return!0||0===l()(e)||'
    },

    {
      key: 'unlockVideo',
      find: 'B=function(e){var t=new Uint8Array(e).slice(0,12)',
      repl: 'B=function(e){return!0;var t=new Uint8Array(e).slice(0,12)'
    },

    {
      key: 'unlockMidi',
      find: 'var i="cmao-midi_",o=15,a={',
      repl: 'var i="cmao-midi_",o=2147483647,a={'
    },

    {
      key: 'cloneLayer',
      find: 'var s=a.z_index_linked_list.get_final();if(s){var c=this.get_actor(s.id);c?r=c.get_z_index()+1:a.z_index_linked_list.remove(s.id)}',
      repl: 'var s=a.z_index_linked_list.get_final();while(s){var c=this.get_actor(s.id);if(c){r=c.get_z_index()+1;break}a.z_index_linked_list.remove(s.id);s=s.prev_node}'
    },

    {
      key: 'stagePerf',
      find: 'MIPMAP_TEXTURES:P.POW2,ANISOTROPIC_LEVEL:0,RESOLUTION:1,FILTER_RESOLUTION:1',
      repl: 'MIPMAP_TEXTURES:0,ANISOTROPIC_LEVEL:0,RESOLUTION:1,FILTER_RESOLUTION:1'
    },

    {
      key: 'collabExport',
      find: 'n.props.is_coll_work?n.props.show_toast({content:"sprites/context_menu/disabled_add_to_my_backpack"})',
      repl: '!1?n.props.show_toast({content:"sprites/context_menu/disabled_add_to_my_backpack"})'
    },

    {
      key: 'collabExport',
      find: 'var e=r.props,t=e.ui_cfg,n=e.is_coll_work,i=e.role,o=n&&i===ln.b.Collaborator',
      repl: 'var e=r.props,t=e.ui_cfg,n=e.is_coll_work,i=e.role,o=!1'
    },

    {
      key: 'collabExport',
      find: 'r.props.is_coll_work&&r.props.role===ln.b.Collaborator?r.props.show_toast({content:"save_local/disabled_saving_file_local"})',
      repl: '!1?r.props.show_toast({content:"save_local/disabled_saving_file_local"})'
    },

  ];

  function rewriteFactorySource(src) {
    var out = src;
    var changed = false;
    for (var i = 0; i < SOURCE_RULES.length; i++) {
      var r = SOURCE_RULES[i];
      if (!S[r.key]) continue;
      if (out.indexOf(r.find) !== -1) {
        out = out.split(r.find).join(r.repl);
        changed = true;
      }
    }
    return changed ? out : null;
  }

  function maybeRewriteFactory(orig) {

    if (!(S.unlockAudio || S.unlockVideo || S.unlockMidi || S.cloneLayer ||
          S.stagePerf || S.collabExport)) return orig;
    var src;
    try { src = Function.prototype.toString.call(orig); } catch (e) { return orig; }
    var rewritten = rewriteFactorySource(src);
    if (!rewritten) return orig;
    try {

      var fn = new Function('return (' + rewritten + ')')();
      sourcePatchedCount++;
      return fn;
    } catch (e) {
      return orig;
    }
  }

  function patchModules(map) {
    if (!map || typeof map !== 'object') return;
    for (var id in map) {
      if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
      var f = map[id];
      if (typeof f !== 'function' || patchedFactories.has(f)) continue;
      patchedFactories.add(f);

      var replaced = maybeRewriteFactory(f);
      (function (orig, patched) {
        var wrapper = function () {
          var args = arguments;
          var result;
          if (patched !== orig) {

            try {
              result = patched.apply(this, args);
            } catch (e) {
              try { sourcePatchedCount--; } catch (e2) {}
              result = orig.apply(this, args);
              return result;
            }
          } else {
            result = orig.apply(this, args);
          }
          try { inspectExports(args[0], args[1]); } catch (e) {}
          return result;
        };
        map[id] = wrapper;
      })(f, replaced);
    }
  }

  var realHandler = null;
  var installed = false;

  function earlyPush() {
    try { patchModules(arguments[0] && arguments[0][1]); } catch (e) {}
    return Array.prototype.push.apply(this, arguments);
  }
  function mainPush() {
    try { patchModules(arguments[0] && arguments[0][1]); } catch (e) {}
    if (typeof realHandler === 'function') return realHandler.apply(this, arguments);
    return Array.prototype.push.apply(this, arguments);
  }

  var queue = [];
  Object.defineProperty(queue, 'push', {
    configurable: true,
    get: function () { return installed ? mainPush : earlyPush; },
    set: function (fn) {
      if (typeof fn === 'function' && fn !== earlyPush && fn !== mainPush) {
        realHandler = fn;
        installed = true;
      }
    }
  });

  try {
    Object.defineProperty(window, 'webpackJsonp', {
      configurable: true,
      get: function () { return queue; },
      set: function () {   }
    });
  } catch (e) {
    window.webpackJsonp = queue;
  }

  var LIST_BATCH = 200;

  function findListDialog() {
    var nodes = document.querySelectorAll('[class*="edit_list"]');
    return nodes.length ? nodes[0] : null;
  }

  function onPasteCapture(e) {
    if (!S.listPasteOpt) return;
    if (!e.clipboardData) return;
    var text = '';
    try { text = e.clipboardData.getData('text/plain'); } catch (err) { return; }
    if (!text || text.indexOf('\n') === -1) return;
    var lines = text.replace(/\t/g, '  ').replace(/\r(\n)?/g, '\n').split('\n');
    if (lines.length <= LIST_BATCH) return;

    var target = e.target;
    if (!target || !target.classList || !/value_input/.test(target.className)) return;

    e.preventDefault();
    e.stopPropagation();

    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    var idx = 0;
    target.focus();
    function step() {
      if (idx >= lines.length) return;
      var end = Math.min(idx + LIST_BATCH, lines.length);
      var chunk = lines.slice(idx, end);
      for (var i = 0; i < chunk.length; i++) {
        var el = document.activeElement;
        if (!el || el.tagName !== 'INPUT') {
          var inputs = document.querySelectorAll('.value_input--w_Ot5');
          el = inputs[inputs.length - 1];
          if (!el) break;
          el.focus();
        }
        setter.call(el, chunk[i]);
        el.dispatchEvent(new Event('input', { bubbles: true }));

        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }
      idx = end;
      if (idx < lines.length) {
        setTimeout(step, 0);
      }
    }
    setTimeout(step, 0);
  }

  function patchCloneLayer() {

  }

  applyCSS();

  window.addEventListener('message', function (e) {
    if (!e || !e.data) return;
    var d = e.data;
    if (!d.__kittenBoostSettings) return;
    var next = d.settings || {};
    var cloneChanged = S.unlimitedClone !== !!next.unlimitedClone;
    var warpChanged = S.fixWarp !== !!next.fixWarp;
    var importChanged = S.importOpt !== !!next.importOpt;
    var bgChanged = S.backgroundRun !== !!next.backgroundRun;
    for (var k in DEFAULTS) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) S[k] = !!next[k];
    }
    applyCSS();
    if (cloneChanged || warpChanged || importChanged) reapplyConfig();
    if (bgChanged) applyBackgroundRun();
  }, false);

  document.addEventListener('paste', onPasteCapture, true);

  window.__kittenBoost.getSourceRules = function () {
    return SOURCE_RULES.map(function (r) { return { key: r.key, find: r.find }; });
  };
})();
