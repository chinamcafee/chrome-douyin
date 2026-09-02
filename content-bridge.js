// 运行在隔离世界（ISOLATED world），把 content-hook.js 通过 postMessage 抛出的数据转发给后台。
window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || d.source !== 'douyin-dl-hook' || d.type !== 'DOUYIN_DETAIL_CAPTURED') return;
  chrome.runtime.sendMessage({ type: 'DOUYIN_DETAIL_CAPTURED', detail: d.detail }).catch(() => {});
});
