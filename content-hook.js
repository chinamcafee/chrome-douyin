// 运行在抖音页面的主世界（MAIN world），在 document_start 时机劫持 fetch / XMLHttpRequest，
// 截获页面自己发出的、带完整签名的 /aweme/v1/web/aweme/detail/ 与 iteminfo 接口响应。
// 抓到的数据通过 postMessage 交给隔离世界的 content-bridge.js 转发给后台。
(() => {
  const MARK = '__DOUYIN_DL_HOOKED__';
  if (window[MARK]) return;
  window[MARK] = true;

  const TARGET = /\/aweme\/v1\/web\/aweme\/detail\/|\/web\/api\/v2\/aweme\/iteminfo\//;

  function pickDetail(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.aweme_detail && json.aweme_detail.aweme_id) return json.aweme_detail;
    if (Array.isArray(json.item_list) && json.item_list[0]) return json.item_list[0];
    return null;
  }

  function report(text) {
    try {
      const detail = pickDetail(JSON.parse(text));
      if (detail) {
        window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_DETAIL_CAPTURED', detail }, '*');
      }
    } catch (_) {
      /* 非 JSON 或结构不符，忽略 */
    }
  }

  // ---- fetch ----
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input && input.url;
    const p = origFetch.apply(this, arguments);
    if (url && TARGET.test(url)) {
      p.then((res) => res.clone().text().then(report)).catch(() => {});
    }
    return p;
  };

  // ---- XMLHttpRequest ----
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (url && TARGET.test(String(url))) {
      this.addEventListener('load', function () {
        if (this.responseType === '' || this.responseType === 'text') report(this.responseText);
      });
    }
    return origOpen.apply(this, arguments);
  };
})();
