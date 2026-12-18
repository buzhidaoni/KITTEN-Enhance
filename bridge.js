/*
 * Kitten 增强插件 —— 隔离世界桥接脚本
 * 负责：读取浏览器保存的设置 -> 同步到 localStorage -> postMessage 通知主世界注入脚本
 */
(function () {
  'use strict';
  var KEY = '__kitten_boost_settings__';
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
  var KEYS = Object.keys(DEFAULTS);
  // v2.1.4 移除的旧开关，读取后不再透传给页面
  var REMOVED_KEYS = ['cloudLocal', 'cloudList'];

  var LEGACY_CULL = 'blockCulling';

  function normalize(s) {
    var out = {};
    for (var i = 0; i < KEYS.length; i++) out[KEYS[i]] = !!(s && s[KEYS[i]]);
    // 兼容旧版独立开关：旧的「积木可视区优化」开启时并入新的「积木显示优化」
    if (s && s[LEGACY_CULL] && out.blockPerf === false) out.blockPerf = true;
    return out;
  }

  function pushToPage(settings) {
    var s = normalize(settings);
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
    try { window.postMessage({ __kittenBoostSettings: true, settings: s }, '*'); } catch (e) {}
  }

  // 一次性迁移：旧版独立的 blockCulling 开关并入 blockPerf
  chrome.storage.local.get(LEGACY_CULL, function (legacy) {
    if (legacy && legacy[LEGACY_CULL]) {
      chrome.storage.local.get(DEFAULTS, function (cur) {
        cur.blockPerf = true;
        chrome.storage.local.set(cur, function () {
          chrome.storage.local.remove(LEGACY_CULL, function () {
            pushToPage(cur);
          });
        });
      });
    } else {
      chrome.storage.local.get(DEFAULTS, function (settings) {
        if (settings && settings[LEGACY_CULL]) delete settings[LEGACY_CULL];
        pushToPage(settings);
      });
    }
  });

  // 一次性清理 v2.1.4 移除的旧开关（云变量 / 云列表）
  chrome.storage.local.remove(REMOVED_KEYS);

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') return;
    var hit = false;
    for (var i = 0; i < KEYS.length; i++) {
      if (KEYS[i] in changes) { hit = true; break; }
    }
    if (!hit) return;
    chrome.storage.local.get(DEFAULTS, function (settings) {
      pushToPage(settings);
    });
  });
})();
