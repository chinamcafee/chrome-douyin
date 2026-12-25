// 运行在隔离世界（ISOLATED world），把 content-hook.js 通过 postMessage 抛出的数据转发给后台。
const collectionRequests = new Map();

window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || d.source !== 'douyin-dl-hook') return;
  if (d.type === 'DOUYIN_DETAIL_CAPTURED') {
    chrome.runtime.sendMessage({ type: 'DOUYIN_DETAIL_CAPTURED', detail: d.detail }).catch(() => {});
    return;
  }
  if (d.type === 'DOUYIN_COLLECTION_RESULT') {
    const pending = collectionRequests.get(d.requestId);
    if (!pending) return;
    collectionRequests.delete(d.requestId);
    clearTimeout(pending.timer);
    pending.respond({ ok: !d.error && !d.data?.loginRequired, data: d.data, error: d.error || d.data?.error });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'DOUYIN_COLLECTION_FETCH') return;
  const requestId = crypto.randomUUID();
  const timer = setTimeout(() => {
    collectionRequests.delete(requestId);
    sendResponse({ ok: false, error: '抖音页面请求超时，请刷新抖音页面后重试' });
  }, 20000);
  collectionRequests.set(requestId, { timer, respond: sendResponse });
  window.postMessage({
    source: 'douyin-dl-bridge', type: 'DOUYIN_COLLECTION_FETCH', requestId,
    kind: message.kind, folderId: message.folderId, cursor: message.cursor,
  }, '*');
  return true;
});
