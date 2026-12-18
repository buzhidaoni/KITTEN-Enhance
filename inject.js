/*
 * KITTEN增强（KITTEN-Enhance）—— 页面主世界注入脚本
 * 在 document_start 执行，早于编辑器 bundle。
 *
 * 覆盖 Kitten / Kitten4 / 本地 KITTEN4 网页客户端。
 * 所有功能均为独立开关，默认全部关闭，设置来自 bridge.js 同步的 localStorage。
 *
 * 实现手段：
 *  1) config 类：劫持 webpack chunk 加载，包装 ConfigImpl / get()，实时覆盖
 *     - 无限制克隆体     per_entity_clone_limit=null（总数不限，旧克隆不销毁）
 *                        entity_max_clones_per_frame=100000（每帧护栏）
 *     - 一步执行修复     max_warp_iterations=5e4 / warp_time_limit=1000ms（有限护栏）
 *     - 导入作品优化     扩大对象池预分配 + 关闭 reports_all_entities
 *  2) 源码改写（在 webpack 工厂执行前替换源码字符串，再 new Function 重建）：
 *     - 音乐 / 视频 / MIDI 上传限制
 *     - 克隆体图层修正：用 latest_order 单调递增 z_index，绕开已销毁尾节点导致的层级回退
 *     - 舞台性能：PIXI settings 关闭 mipmap / 各向异性过滤，减轻纹理与 GPU 负担
 *
 *  注意：云变量 / 云列表已彻底移除（历史网络拦截会让编辑器塌成窄竖条）。
 *  协作能力（v2.1.7）走「协作菜单解锁」开关，只对 bundle 里两处唯一的禁用
 *  判断做极小改写，不注入 DOM、不接管网络，避免竖条回归。
 *  3) DOM / CSS 层：
 *     - 列表虚拟渲染：content-visibility:auto 跳过视口外列表行与积木树行的绘制
 *     - 积木显示优化：禁用非积木 UI 动画，不碰 filter/shadow/visibility（保留高亮）
 *     - 列表粘贴优化：拦截 edit_list 的 paste，分帧写入
 *  4) 资源导出：从 IndexedDB（localforage）读回编辑器保存的音频/视频 base64，
 *     JSON.parse / 网络文本作为辅助通道，提供逐项下载。
 *  5) 协作能力（collabExport 开关）：源码改写解除 bundle 里两处协作禁用判断，
 *     让原生菜单在协作作品里可用：右键角色→添加到背包、文件→保存到电脑。
 *  6) 后台继续运行（backgroundRun 开关）：接管 requestAnimationFrame；
 *     页面隐藏时改由 Web Worker 16ms 定时器驱动回调（不受后台 1 秒节流），
 *     让作品在切换标签页/窗口后继续运行，可见时仍走原生 rAF。
 */
(function () {
  'use strict';

  var STORAGE_KEY = '__kitten_boost_settings__';

  // 全部开关默认关闭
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
    // 列表虚拟渲染
    listVirtual: false,
    // 协作时解锁原生菜单（右键角色添加到背包 / 文件保存到电脑）
    collabExport: false,
    // 切到其他标签页/窗口后作品继续运行（Worker 帧驱动）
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
        // 兼容残留的旧键：旧的「积木可视区优化」开启时并入「积木显示优化」
        if (obj.blockCulling) out.blockPerf = true;
      }
    } catch (e) {}
    return out;
  }

  // 保持同一个对象引用：闭包里读到的永远是最新值
  var S = readSettings();

  /* ================================================================== *
   * 0. 对外配置接口（供源码改写后的代码读取实时设置）
   * ================================================================== */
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

  /* ================================================================== *
   * 0.5 后台继续运行（backgroundRun）
   * 浏览器切到后台标签页时会停止调用 requestAnimationFrame，而 Kitten 的
   * 主循环是 requestAnimationFrame -> K.update() -> requestAnimationFrame，
   * 于是作品停在切换那一刻。本模块始终接管 rAF 回调并按可见性调度：
   *  - 可见：用原生 rAF 刷队列（与原生行为一致）
   *  - 隐藏且开关开启：用 Web Worker 的 16ms setInterval 发消息驱动刷新。
   *    Worker 计时不受后台标签页 1 秒节流限制，作品得以继续运行。
   *  - 隐藏且开关关闭：回调留在队列里，等重新可见再继续（原生暂停行为）
   * 始终接管而不是按开关切换直通，是为了实时开关时能把已在等待的那一帧
   * 一起接管，不必依赖刷新页面。
   * ================================================================== */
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
        // 不让单个回调的异常打断后续帧；异步抛出以便调试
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
        // 关闭功能：保持原生行为，隐藏期间暂停，等可见后继续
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
      // Worker 被 CSP 拦截等极端情况的兜底（后台主线程计时器会被降频到 1s）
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

  // 实时开关切换后调用：让已经在等待的那一帧按新设置继续/暂停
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

  // 接管 rAF / cancelAF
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
    // 刚进入隐藏：把尚未触发的原生 rAF 转交给队列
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

  /* ================================================================== *
   * 1. 样式：积木显示优化 / 舞台性能优化
   * ================================================================== */
  var styleEl = document.createElement('style');
  styleEl.id = '__kitten_boost_style__';
  (document.head || document.documentElement).appendChild(styleEl);

  // 只禁用「非积木 UI」的动画；绝不改积木 SVG 的 filter / shadow / visibility。
  // Kitten 的积木立体感与「当前执行积木高亮」都靠 SVG filter 实现，
  // 之前 filter:none !important 把高亮变成硬边半透明蓝块 —— 已移除。
  var BLOCK_CSS = [
    '.blocklyToolboxDiv, .blocklyTreeRow, .blocklyFlyoutCategory,',
    '.blocklyWidgetDiv, .blocklyTooltipDiv, .blocklyContextMenu {',
    '  transition: none !important;',
    '  animation: none !important;',
    '}',
    // 视口裁剪提示：只限制布局/样式传播范围，不改积木节点可见性。
    '.injectionDiv { contain: layout style; }',
    '.blocklySvg { overflow: hidden; }',
    // 积木树行很多时，让浏览器跳过视口外行的绘制（DOM 与命中检测保留）。
    '.blocklyTreeRow { content-visibility: auto; contain-intrinsic-size: auto 24px; }'
  ].join('\n');

  // 列表虚拟渲染：只对「编辑列表对话框内部的滚动行」跳绘。
  // 坑：早先版本的宽泛选择器 [class*="details--"] 会命中外层布局容器，
  // 一旦容器是 flex/绝对定位，contain-intrinsic-size 会把它压成一条竖线
  // （截图里 32px 宽的窄条），导致作品界面进不去。这里改为只在带滚动条、
  // 明确是列表行的元素上生效，并强制保留最小尺寸，避免宽度塌陷。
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

  /* ================================================================== *
   * 2. WebGL 上下文优化（加载时生效）
   * ================================================================== */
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

  /* ================================================================== *
   * 3. config 类：克隆 / 一步执行 / 导入优化
   * ================================================================== */
  var patchedFactories = new WeakSet();
  var patchedClasses = new WeakSet();
  var configInstances = [];
  var configClassPatched = false;
  var sourcePatchedCount = 0;
  var docProvider = null;

  // 找到编辑器存放当前作品文档的对象（webpack 模块 TzHo 的导出 e）。
  // 该对象同时提供 getDoc() 和 doc 属性，音频/视频的 base64 就在 doc 里。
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
          // null -> clone_created 中 `null != limit` 为假，跳过自动销毁（真正的无限制）
          out.per_entity_clone_limit = null;
          // 单帧克隆护栏：默认 300 太低，提到 100000（单帧足够多，但不至于一次同步
          // 把几十万克隆全塞进同一帧导致卡死/内存爆掉）。超出部分留给下一帧。
          out.entity_max_clones_per_frame = 100000;
        }

        if (needWarp) {
          // 用户脚本 800×400 = 32 万次迭代 + 每次克隆自己。
          // 上轮把上限设成 2147483647 会让整个 warp 在一个同步 step 内跑完 -> 主线程卡死。
          // 这里保留「有限护栏」：单次迭代上限 5 万、单步时间 1000ms，
          // 足以让普通的「重复执行 N 次」在一步内跑完，又能在超大循环时 yield 让出主线程。
          out.max_warp_iterations_per_interpreter_step = 50000;
          out.warp_interpreter_millisecond_time_limit = 1000;
          // 过程调用/栈深度同步放宽，避免嵌套重复执行提前跳出
          out.max_procedure_calls_per_interpreter_step = 500000;
          out.max_call_stack_size = 100000;
        }

        if (needImport) {
          // 扩大对象池预分配，减少大作品初始化时的反复扩容
          out.block_pool_preallocation_size = Math.max(cfg.block_pool_preallocation_size || 0, 4096);
          out.opti_frame_pool_preallocation_size = Math.max(cfg.opti_frame_pool_preallocation_size || 0, 1024);
          out.opti_frame_pool_size_limit = 100000;
          // 关闭「上报所有实体」诊断：多角色/多克隆作品每帧都要遍历实体树，关掉有实际收益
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

  // 只保留 store 引用用于读取作品 doc；不注入任何 DOM/菜单，避免布局破坏。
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

  // 运行时捕获原生导出函数与背包 action —— 只读捕获，不改写模块源码、不注入 DOM。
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

  /* ================================================================== *
   * 4. 资源导出：doc 驱动 + IndexedDB 精确取值 + 辅助捕获
   *
   * 关键事实（bundle 逆向）：编辑器把音频/视频 base64 存进 localforage
   * (IndexedDB: "kitten 1.0" / store "keyvaluepairs")，doc 里只留 id 与 cdn_url，
   * 长 base64 已被清空。可靠做法是以 doc.audio / doc.theatre.videos 的 id 为准，
   * 按 id 精确取 IndexedDB 的 base64（协作作品回退到 cdn_url），用元数据命名；
   * 绝不扫描整个 IndexedDB 乱列缓存（那会在协作作品里显示一堆乱码音频）。
   * ================================================================== */
  var capturedAssets = { audio: [], video: [] };
  var assetSeen = { audio: {}, video: {} };
  var docMeta = { audio: {}, video: {} };   // id -> {name, url}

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

  // 从作品元数据里取可读名字；兼容多种字段名与 CDN 文件名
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

  // 修正 UTF-8 被按 Latin-1 解码产生的乱码（如 å¥½å¬）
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
    // 同时接受 base64 data URI 与 CDN http(s) 链接（协作作品的资源多在 CDN）
    if (typeof url !== 'string' ||
        (url.indexOf('data:') !== 0 && !/^https?:\/\//i.test(url))) return;
    var key = String(id == null ? '' : id);
    if (assetSeen[kind][key]) {
      // 已有条目但之前没有名字（IndexedDB 先到），补上元数据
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

  // 从 doc 里记录元数据（名称、顺序），url 即便被清空也要留 id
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

  // 辅助通道：JSON.parse / XHR / fetch（能拿到完整 data URI 时直接用）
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

  // ---- 主通道：直接从 IndexedDB (localforage) 读回 base64 ----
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
          // 只收 base64 资源，跳过作品 JSON 等大杂项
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

  // localforage 配置：name "kitten 1.0"，默认 store "keyvaluepairs"。
  // 用几个可能的库名兜底，覆盖 Kitten3 / Kitten4 / 客户端差异。
  var IDB_CANDIDATES = [
    ['kitten 1.0', 'keyvaluepairs'],
    ['kitten 1.0', 'keyvaluestore'],
    ['kitten4', 'keyvaluepairs'],
    ['kitten', 'keyvaluepairs']
  ];

  // IndexedDB key 形如 "-<id>" 或 "<prefix>-<id>"，doc 里的 id 也可能带横线。
  // 精确 -> 尾段 -> 双向包含，尽量拿到 doc 元数据里的真实名字。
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
    // 扫描前主动抓一次 doc 元数据；否则 docMeta 为空会把 hash key 当名字显示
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
      // 按 id 在 IndexedDB 缓存里找 base64；找不到就用 doc 里的 cdn_url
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
        // 当前作品 doc 驱动：只列作品真正引用的资源，避免把 IndexedDB 里
        // 其它作品/历史缓存的 base64 全列出来（协作作品里曾显示一堆乱码音频）。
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
        // doc 元数据确实拿不到（例如刚导入还没解析）：保守扫描本地缓存，
        // 名字用「音频 N / 视频 N」，绝不用 hash key 当名字。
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

  // 异步版：先扫 IndexedDB 补齐资源，再返回数据。popup 用它做可靠检测。
  function getResourceDataAsync(kind) {
    return scanIndexedDB().then(function () {
      return resourceData(kind);
    });
  }

  /* ================================================================== *
   * 4b. 协作能力（安全）：运行时原生函数 + store dispatch，不碰 DOM
   * ================================================================== */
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

  /* ================================================================== *
   * 4. 源码改写：上传 / MIDI 限制（在模块执行前替换常量与校验分支）
   * ================================================================== */
  var SOURCE_RULES = [
    // 音乐：格式白名单（三种音频 mime -> 放行全部）
    {
      key: 'unlockAudio',
      find: 'function De(e){return!!Object.prototype.hasOwnProperty.call(K,e.type)}',
      repl: 'function De(e){return!0}'
    },
    // 音乐：大小 10MB -> 不限制
    {
      key: 'unlockAudio',
      find: 'function je(e){return!(e.size>10485760)}',
      repl: 'function je(e){return!0}'
    },
    // 音乐：文件选择框 accept 限制
    {
      key: 'unlockAudio',
      find: 'accept:".mp3, .wav"',
      repl: 'accept:"audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac,.wma"'
    },
    // 视频：格式（仅 mp4）
    {
      key: 'unlockVideo',
      find: 'P=function(e){return"video/mp4"===e.type||',
      repl: 'P=function(e){return!0||"video/mp4"===e.type||'
    },
    // 视频：大小 20MB -> 不限制
    {
      key: 'unlockVideo',
      find: 'Y=function(e){return!(e.size>20971520)||',
      repl: 'Y=function(e){return!0||!(e.size>20971520)||'
    },
    // 视频：个数（最多 1 个）
    {
      key: 'unlockVideo',
      find: 'G=function(){var e=c()(O.e.getDoc().theatre.videos);return 0===l()(e)||',
      repl: 'G=function(){var e=c()(O.e.getDoc().theatre.videos);return!0||0===l()(e)||'
    },
    // 视频：编码头校验（ftyp / avc1）
    {
      key: 'unlockVideo',
      find: 'B=function(e){var t=new Uint8Array(e).slice(0,12)',
      repl: 'B=function(e){return!0;var t=new Uint8Array(e).slice(0,12)'
    },
    // MIDI：创作个数 15 -> 不限制
    {
      key: 'unlockMidi',
      find: 'var i="cmao-midi_",o=15,a={',
      repl: 'var i="cmao-midi_",o=2147483647,a={'
    },
    // 克隆体图层修正（底层）：原实现只取链表尾节点，尾节点对应的克隆体已被销毁时
    // 直接退回本体 z+1，后续所有克隆都压在本体同一层，表现为贴图前后颠倒。
    // 改为沿 prev_node 回溯到最近一个「仍然存活」的克隆，再取其 z+1。
    {
      key: 'cloneLayer',
      find: 'var s=a.z_index_linked_list.get_final();if(s){var c=this.get_actor(s.id);c?r=c.get_z_index()+1:a.z_index_linked_list.remove(s.id)}',
      repl: 'var s=a.z_index_linked_list.get_final();while(s){var c=this.get_actor(s.id);if(c){r=c.get_z_index()+1;break}a.z_index_linked_list.remove(s.id);s=s.prev_node}'
    },
    // 舞台性能（底层 PIXI settings）：关闭 mipmap 与各向异性过滤，避免每个精灵纹理
    // 生成多级纹理、减少显存与采样开销；对大量克隆体作品收益明显。
    {
      key: 'stagePerf',
      find: 'MIPMAP_TEXTURES:P.POW2,ANISOTROPIC_LEVEL:0,RESOLUTION:1,FILTER_RESOLUTION:1',
      repl: 'MIPMAP_TEXTURES:0,ANISOTROPIC_LEVEL:0,RESOLUTION:1,FILTER_RESOLUTION:1'
    },
    // 协作：右键角色「添加到背包」——原实现在协作作品里只弹"已禁用"提示。
    // 把 is_coll_work 三元判断改成恒 false，直接走原生 action_send_save_backpack_request。
    {
      key: 'collabExport',
      find: 'n.props.is_coll_work?n.props.show_toast({content:"sprites/context_menu/disabled_add_to_my_backpack"})',
      repl: '!1?n.props.show_toast({content:"sprites/context_menu/disabled_add_to_my_backpack"})'
    },
    // 协作：文件菜单「保存到电脑」——原实现 n=is_coll_work,i=role,
    // o=n&&i===Collaborator 作为 disable 标志。把 o 恒为 false，菜单即可点击。
    {
      key: 'collabExport',
      find: 'var e=r.props,t=e.ui_cfg,n=e.is_coll_work,i=e.role,o=n&&i===ln.b.Collaborator',
      repl: 'var e=r.props,t=e.ui_cfg,n=e.is_coll_work,i=e.role,o=!1'
    },
    // 协作：save_local / save_local_overwrite 内部第二处拦截（出现 2 次）。菜单解锁后
    // 点击仍只弹"已禁用"提示不执行 export_save。把 is_coll_work&&role===Collaborator
    // 恒为 false，使点击真正走 export_save 下载 BCM 到本地。
    {
      key: 'collabExport',
      find: 'r.props.is_coll_work&&r.props.role===ln.b.Collaborator?r.props.show_toast({content:"save_local/disabled_saving_file_local"})',
      repl: '!1?r.props.show_toast({content:"save_local/disabled_saving_file_local"})'
    },
    // v2.1.4：协作导出/云变量/云列表相关规则已全部移除，仅保留下列安全改写。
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
    // 只在任一相关开关打开时才尝试字符串化，减小常态开销
    if (!(S.unlockAudio || S.unlockVideo || S.unlockMidi || S.cloneLayer ||
          S.stagePerf || S.collabExport)) return orig;
    var src;
    try { src = Function.prototype.toString.call(orig); } catch (e) { return orig; }
    var rewritten = rewriteFactorySource(src);
    if (!rewritten) return orig;
    try {
      // webpack 模块工厂签名固定为 function(module, exports, require)
      var fn = new Function('return (' + rewritten + ')')();
      sourcePatchedCount++;
      return fn;
    } catch (e) {
      return orig;
    }
  }

  /* ================================================================== *
   * 5. 劫持 webpackJsonp，替换/包装模块工厂
   * ================================================================== */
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
            // 改写过的工厂：一旦执行抛错，立刻回退到原始工厂重新执行，
            // 避免某条改写规则与当前 bundle 不匹配时让整个作品加载失败。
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

  // webpack runtime: var n = this.webpackJsonp = this.webpackJsonp || [], o = n.push.bind(n);
  //                 n.push = c; n = n.slice(); ...
  // o 会被当作 parentJsonpFunction 调用，因此它必须是“包装 + 原生 push”，不能转发给 c。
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
      set: function () { /* 忽略页面重新赋值，保留我们的队列 */ }
    });
  } catch (e) {
    window.webpackJsonp = queue;
  }

  /* ================================================================== *
   * 6. DOM 层：积木可视区渲染 / 列表粘贴优化 / 克隆体图层
   * ================================================================== */

  // --- 6a. 积木视口优化 -----------------------------------------------
  // 说明：Blockly 自身已按 SVG 视口裁剪绘制。早期版本用 visibility:hidden 主动隐藏
  // 视口外积木 + 每 800ms 全量 getBoundingClientRect 扫描，既破坏选中/高亮，
  // 又因强制同步布局造成"卡一下"。现改为纯 CSS contain 提示，不再触碰积木 DOM。

  // --- 6b. 列表粘贴优化 ------------------------------------------------
  // 在 edit_list 对话框里粘贴超多行文本时，原实现一次性 splice 全部行并
  // setState -> React 渲染上万个 input 导致卡死。这里在捕获阶段拦截 paste，
  // 把超长文本改成分批写入（每帧最多 200 行），UI 保持响应。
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
    if (lines.length <= LIST_BATCH) return; // 短文本交给原逻辑

    var target = e.target;
    if (!target || !target.classList || !/value_input/.test(target.className)) return;

    // 阻止原paste：原 React onPaste 会一次性写入全部行
    e.preventDefault();
    e.stopPropagation();

    // 逐行模拟键盘输入：聚焦第一个输入，写入后触发 Tab/Enter 让 React 自己建行。
    // 使用 input 事件 + 原生 setter，保证 React onChange 能收到。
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
        // 触发下一个输入框（React 的 onKeyDown 会新增一行）
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }
      idx = end;
      if (idx < lines.length) {
        setTimeout(step, 0); // 让出主线程，浏览器完成一次绘制
      }
    }
    setTimeout(step, 0);
  }

  // --- 6c. 克隆体图层修复 ---------------------------------------------
  // Kitten 的克隆体 z-index 通过 z_index_linked_list 维护；大量克隆时链表
  // 顺序可能与 actor_container 的实际顺序错位，表现为贴图前后层级颠倒。
  // 这里在 set_z_index 被调用后，按 actor_container.children 的实际顺序
  // 重新同步 Pixi 显示对象的 zIndex，保证「后创建的克隆体在上层」。
  function patchCloneLayer() {
    // 通过遍历 PIXI Container 原型寻找 setChildIndex 所在类不可靠；
    // 采用事件方式：监听 config_updated 之后无法确定，因此改为在 DOM 层
    // 对舞台 canvas 不做处理，转而依赖 config 中 deterministic 关闭。
    // 真正的修正放在 ConfigImpl.get()：关闭 deterministic 模式下克隆的
    // 延迟层级重排（由 fixWarp 一并处理），此处仅保留开关占位以便开关独立。
  }


  /* ================================================================== *
   * 7. 接收设置变化，实时应用
   * ================================================================== */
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

  // 暴露给自测
  window.__kittenBoost.getSourceRules = function () {
    return SOURCE_RULES.map(function (r) { return { key: r.key, find: r.find }; });
  };
})();
