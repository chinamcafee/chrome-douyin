const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('./collections-core.js');

const DETAIL_URL = 'https://www.douyin.com/video/7380000000000000001';

function makeHookPage(handler) {
  const listeners = [];
  const messages = [];
  const requests = [];
  const page = {
    addEventListener(type, callback) { if (type === 'message') listeners.push(callback); },
    postMessage(message) { messages.push(JSON.parse(JSON.stringify(message))); },
    async fetch(url, options) {
      requests.push({ url: String(url), options });
      const body = await handler(String(url));
      return { ok: true, async json() { return body; } };
    },
  };
  const context = { window: page, URLSearchParams };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'content-hook.js'), 'utf8'), context);
  return {
    requests,
    messages,
    async ask(overrides = {}) {
      for (const listener of listeners) {
        listener({ source: page, data: {
          source: 'douyin-dl-bridge', type: 'DOUYIN_DETAIL_FETCH', requestId: 'detail-test',
          awemeId: '7380000000000000001', ...overrides,
        } });
      }
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      return messages.at(-1);
    },
  };
}

function makeDetail() {
  return {
    aweme_id: '7380000000000000001', desc: '测试视频',
    author: { nickname: '作者', signature: '', avatar_thumb: { url_list: ['https://example.test/avatar.jpg'] } },
    video: {
      duration: 10000, vid: 'vid-1',
      play_addr: { uri: 'vid-1', url_list: ['https://example.test/play.mp4'] },
      bit_rate: [
        { gear_name: 'normal_1080_0', bit_rate: 2000, is_bytevc1: 0, play_addr: { width: 1920, height: 1080, data_size: 1000, url_list: ['https://example.test/1080.mp4'] } },
        { gear_name: 'normal_720_0', bit_rate: 1000, is_bytevc1: 0, play_addr: { width: 1280, height: 720, data_size: 500, url_list: ['https://example.test/720.mp4'] } },
        { gear_name: 'normal_1080_0', bit_rate: 1500, is_bytevc1: 1, is_h265: 1, play_addr: { width: 1920, height: 1080, data_size: 900, url_list: ['https://example.test/1080-h265.mp4'] } },
      ],
    },
  };
}

function loadBackground(chrome) {
  let listener;
  const chromeMock = { ...chrome, runtime: { ...chrome.runtime, onMessage: { addListener(callback) { listener = callback; } } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), {
    chrome: chromeMock, CollectionsCore: core, importScripts() {}, URL,
    get fetch() { return async () => { throw new Error('不应发起短链解析请求'); }; },
    setTimeout, clearTimeout,
  });
  return (message) => new Promise((resolve) => {
    listener(message, {}, resolve);
  });
}

test('页面主世界先确认登录，再请求详情接口并返回完整作品数据', async () => {
  const detail = makeDetail();
  const page = makeHookPage((url) => {
    if (url.startsWith('/aweme/v1/web/collects/list/')) return { status_code: 0, collects_list: [] };
    if (url.startsWith('/aweme/v1/web/aweme/detail/')) return { status_code: 0, aweme_detail: detail };
    throw new Error(`未预期的接口请求：${url}`);
  });
  const response = await page.ask();
  assert.equal(page.requests.length, 2);
  assert.match(page.requests[0].url, /^\/aweme\/v1\/web\/collects\/list\/\?/);
  assert.match(page.requests[1].url, /^\/aweme\/v1\/web\/aweme\/detail\/\?/);
  assert.match(page.requests[1].url, /aweme_id=7380000000000000001/);
  assert.match(page.requests[1].url, /aid=6383/);
  assert(page.requests.every((request) => request.options.credentials === 'include'));
  assert.equal(response.type, 'DOUYIN_DETAIL_RESULT');
  assert.equal(response.requestId, 'detail-test');
  assert.equal(response.data.detail.aweme_id, detail.aweme_id);
});

test('未登录时返回登录提示且不泄露作品详情', async () => {
  const page = makeHookPage((url) => {
    if (url.startsWith('/aweme/v1/web/collects/list/')) return { status_code: 8, status_msg: '用户未登录' };
    return { status_code: 0, aweme_detail: makeDetail() };
  });
  const response = await page.ask();
  assert.equal(page.requests.length, 2);
  assert.match(page.requests[0].url, /^\/aweme\/v1\/web\/collects\/list\/\?/);
  assert.match(page.requests[1].url, /^\/aweme\/v1\/web\/aweme\/detail\/\?/);
  assert.equal(response.data.loginRequired, true);
  assert.equal(response.data.detail, undefined);
  assert.match(response.data.error, /未登录/);
});

test('后台优先复用已登录抖音标签页，不新开页面即可返回全部清晰度', async () => {
  const detail = makeDetail();
  const sent = [];
  const created = [];
  const parse = loadBackground({
    tabs: {
      async query() { return [{ id: 7, status: 'complete', url: 'https://www.douyin.com/user/self', lastAccessed: 10 }]; },
      async sendMessage(tabId, message) {
        sent.push({ tabId, message });
        return { ok: true, data: { detail } };
      },
      async create(options) { created.push(options); throw new Error('不应新开标签页'); },
      onUpdated: { addListener() {}, removeListener() {} },
      async get() { throw new Error('不应等待页面加载'); },
    },
    runtime: { async sendMessage() {} },
  });
  const answer = await parse({ type: 'PARSE_DOUYIN', url: DETAIL_URL });
  assert.equal(answer.ok, true);
  assert.equal(created.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tabId, 7);
  assert.equal(sent[0].message.type, 'DOUYIN_DETAIL_FETCH');
  assert.equal(sent[0].message.awemeId, '7380000000000000001');
  assert.equal(answer.data.aweme_id, '7380000000000000001');
  assert.deepEqual(Array.from(answer.data.qualities, (quality) => `${quality.p}-${quality.codec}`), ['1080-H264', '1080-H265', '720-H264']);
  assert.equal(answer.data.default_gear, 'normal_1080_0');
  assert.equal(answer.data.video_urls[0], 'https://example.test/1080.mp4');
});

test('没有可用抖音标签页时打开一次页面并保留复用', async () => {
  const detail = makeDetail();
  const created = [];
  const sent = [];
  let removed = 0;
  const parse = loadBackground({
    tabs: {
      async query() { return []; },
      async sendMessage(tabId, message) {
        if (message.type === 'DOUYIN_PAGE_STATE') return { readyState: 'interactive' };
        sent.push({ tabId, message });
        return { ok: true, data: { detail } };
      },
      async create(options) { created.push(options); return { id: 9 }; },
      async get(id) { return { id, status: 'complete' }; },
      async remove() { removed++; },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    runtime: { async sendMessage() {} },
  });
  const answer = await parse({ type: 'PARSE_DOUYIN', url: DETAIL_URL });
  assert.equal(answer.ok, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].active, false);
  assert.match(created[0].url, /^https:\/\/www\.douyin\.com\//);
  assert.equal(sent[0].tabId, 9);
  assert.equal(removed, 0);
});

test('新打开页面初始化期间的瞬时失败会自动重试', async () => {
  const detail = makeDetail();
  let attempts = 0;
  const parse = loadBackground({
    tabs: {
      async query() { return []; },
      async sendMessage(tabId, message) {
        if (message.type === 'DOUYIN_PAGE_STATE') return { readyState: 'interactive' };
        attempts++;
        if (attempts === 1) return undefined;
        if (attempts === 2) return { ok: false, error: '抖音接口 HTTP 403', retryable: true };
        return { ok: true, data: { detail } };
      },
      async create() { return { id: 9 }; },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    runtime: { async sendMessage() {} },
  });
  const answer = await parse({ type: 'PARSE_DOUYIN', url: DETAIL_URL });
  assert.equal(answer.ok, true);
  assert.equal(attempts, 3);
});

test('旧标签页没有新版桥接脚本时自动换用新页面解析', async () => {
  const detail = makeDetail();
  const created = [];
  const calls = [];
  const parse = loadBackground({
    tabs: {
      async query() { return [{ id: 7, status: 'complete', url: 'https://www.douyin.com/video/1', lastAccessed: 10 }]; },
      async sendMessage(tabId, message) {
        if (message.type === 'DOUYIN_PAGE_STATE') return { readyState: 'interactive' };
        calls.push({ tabId, message });
        if (tabId === 7) throw new Error('Could not establish connection. Receiving end does not exist.');
        return { ok: true, data: { detail } };
      },
      async create(options) { created.push(options); return { id: 9 }; },
      async get(id) { return { id, status: 'complete' }; },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    runtime: { async sendMessage() {} },
  });
  const answer = await parse({ type: 'PARSE_DOUYIN', url: DETAIL_URL });
  assert.equal(answer.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(created.length, 1);
  assert.equal(calls[1].tabId, 9);
});

test('未登录时后台返回登录标记供弹窗引导用户登录', async () => {
  let created = 0;
  const parse = loadBackground({
    tabs: {
      async query() { return [{ id: 7, status: 'complete', url: 'https://www.douyin.com/user/self', lastAccessed: 10 }]; },
      async sendMessage() {
        return {
          ok: false, error: '抖音帐号未登录，请先登录后重试',
          data: { loginRequired: true, error: '抖音帐号未登录，请先登录后重试' },
        };
      },
      async create() { created++; return { id: 9 }; },
      onUpdated: { addListener() {}, removeListener() {} },
      async get(id) { return { id, status: 'complete' }; },
    },
    runtime: { async sendMessage() {} },
  });
  const answer = await parse({ type: 'PARSE_DOUYIN', url: DETAIL_URL });
  assert.equal(answer.ok, false);
  assert.equal(answer.loginRequired, true);
  assert.equal(created, 0);
  assert.match(answer.error, /登录/);
});

test('桥接脚本转发详情请求并回传主世界结果', () => {
  const listeners = [];
  const runtimeListeners = [];
  const posted = [];
  const window = {
    addEventListener(type, callback) { if (type === 'message') listeners.push(callback); },
    postMessage(message) { posted.push(message); },
  };
  const timers = new Map();
  let timerId = 0;
  const context = {
    window,
    document: { readyState: 'interactive' },
    chrome: { runtime: { onMessage: { addListener(callback) { runtimeListeners.push(callback); } } } },
    crypto: { randomUUID: () => 'req-bridge' },
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    Map,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'content-bridge.js'), 'utf8'), context);
  let readyState;
  runtimeListeners[0]({ type: 'DOUYIN_PAGE_STATE' }, {}, (value) => { readyState = value; });
  assert.deepEqual({ ...readyState }, { readyState: 'interactive' });
  let response;
  const keepOpen = runtimeListeners[0](
    { type: 'DOUYIN_DETAIL_FETCH', awemeId: '7380000000000000001' },
    {},
    (value) => { response = value; }
  );
  assert.equal(keepOpen, true);
  assert.equal(posted[0].type, 'DOUYIN_DETAIL_FETCH');
  assert.equal(posted[0].awemeId, '7380000000000000001');
  assert.equal(posted[0].requestId, 'req-bridge');
  for (const listener of listeners) {
    listener({ source: window, data: {
      source: 'douyin-dl-hook', type: 'DOUYIN_DETAIL_RESULT', requestId: 'req-bridge',
      data: { detail: { aweme_id: '7380000000000000001' } },
    } });
  }
  assert.equal(timers.size, 0);
  assert.equal(response.ok, true);
  assert.equal(response.data.detail.aweme_id, '7380000000000000001');
});
