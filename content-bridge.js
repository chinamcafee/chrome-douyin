// 运行在隔离世界（ISOLATED world），把后台发来的页面接口请求转发给 content-hook.js，
// 再把主世界返回的结果回传给后台。
const pageRequests = new Map();

window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || d.source !== 'douyin-dl-hook') return;
  if (d.type !== 'DOUYIN_COLLECTION_RESULT' && d.type !== 'DOUYIN_DETAIL_RESULT') return;
  const pending = pageRequests.get(d.requestId);
  if (!pending) return;
  pageRequests.delete(d.requestId);
  clearTimeout(pending.timer);
  pending.respond({
    ok: !d.error && !d.data?.loginRequired,
    data: d.data,
    error: d.error || d.data?.error,
    retryable: Boolean(d.retryable || d.data?.retryable),
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'DOUYIN_PAGE_STATE') {
    sendResponse({ readyState: document.readyState });
    return;
  }
  if (message?.type !== 'DOUYIN_COLLECTION_FETCH' && message?.type !== 'DOUYIN_DETAIL_FETCH') return;
  const requestId = crypto.randomUUID();
  const timeoutMs = message.type === 'DOUYIN_DETAIL_FETCH' ? 30000 : 20000;
  const timer = setTimeout(() => {
    pageRequests.delete(requestId);
    sendResponse({ ok: false, error: '抖音页面请求超时，请刷新抖音页面后重试', retryable: true });
  }, timeoutMs);
  pageRequests.set(requestId, { timer, respond: sendResponse });
  window.postMessage({
    source: 'douyin-dl-bridge', type: message.type, requestId,
    kind: message.kind, folderId: message.folderId, cursor: message.cursor,
    awemeId: message.awemeId,
  }, '*');
  return true;
});
