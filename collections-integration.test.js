const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('./collections-core.js');

function makePage(responseBody) {
  const listeners = [];
  const messages = [];
  const requests = [];
  const page = {
    addEventListener(type, callback) { if (type === 'message') listeners.push(callback); },
    postMessage(message) { messages.push(JSON.parse(JSON.stringify(message))); },
    async fetch(url, options) {
      requests.push({ url: String(url), options });
      return { ok: true, async json() { return responseBody; } };
    },
  };
  const context = { window: page, XMLHttpRequest: { prototype: { open() {} } }, URLSearchParams };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'content-hook.js'), 'utf8'), context);
  return {
    requests,
    messages,
    async ask(kind, folderId) {
      for (const listener of listeners) {
        listener({ source: page, data: { source: 'douyin-dl-bridge', type: 'DOUYIN_COLLECTION_FETCH', requestId: 'test', kind, folderId, cursor: 0 } });
      }
      await new Promise((resolve) => setImmediate(resolve));
      return messages.at(-1);
    },
  };
}

test('页面主世界使用登录态请求收藏夹，并保留精确的字符串 ID', async () => {
  const page = makePage({
    status_code: 0, cursor: 10, has_more: true, total_number: 29,
    collects_list: [{ collects_id: 7568937368154036000, collects_id_str: '7568937368154036009', collects_name: '示例收藏夹', total_number: 41 }],
  });
  const response = await page.ask('folders');
  assert.equal(page.requests.length, 1);
  assert.match(page.requests[0].url, /^\/aweme\/v1\/web\/collects\/list\/\?/);
  assert.match(page.requests[0].url, /count=10/);
  assert.equal(page.requests[0].options.credentials, 'include');
  assert.deepEqual(response.data.items, [{ id: '7568937368154036009', name: '示例收藏夹', count: 41 }]);
  assert.equal(response.data.has_more, true);
});

test('视频接口传入精确收藏夹 ID，未登录状态能被识别', async () => {
  const folderId = '7568937368154036009';
  const page = makePage({ status_code: 8, status_msg: '用户未登录' });
  const response = await page.ask('videos', folderId);
  assert.match(page.requests[0].url, /^\/aweme\/v1\/web\/collects\/video\/list\/\?/);
  assert.match(page.requests[0].url, new RegExp(`collects_id=${folderId}`));
  assert.equal(response.data.loginRequired, true);
});

test('页面主世界保留有序无水印原图地址，不带出带水印下载地址', async () => {
  const clean = 'https://example.test/full-size.webp';
  const watermarked = 'https://example.test/watermarked.webp';
  const page = makePage({
    status_code: 0, has_more: false,
    aweme_list: [{ aweme_id: '7666812423153033841', aweme_type: 68, images: [
      { width: 2160, height: 2880, url_list: [clean], download_url_list: [watermarked] },
      { width: 2160, height: 2880, url_list: [clean + '?second=1'], download_url_list: [watermarked] },
    ] }],
  });
  const response = await page.ask('videos', '7568937368154036009');
  assert.equal(response.data.items[0].images.length, 2);
  assert.equal(response.data.items[0].images[0].url_list[0], clean);
  assert.equal(response.data.items[0].images[1].url_list[0], clean + '?second=1');
  assert.equal(JSON.stringify(response.data.items).includes(watermarked), false);
});

test('后台将 41 个跨页作品完整整理为可下载条目', async () => {
  let listener;
  const requested = [];
  const chrome = {
    runtime: {
      onMessage: { addListener(callback) { listener = callback; } },
      async sendMessage() {},
    },
    tabs: {
      async query() { return [{ id: 7, status: 'complete', url: 'https://www.douyin.com/user/self' }]; },
      async sendMessage(_tabId, message) {
        requested.push(message);
        const cursor = Number(message.cursor);
        const items = Array.from({ length: Math.min(10, 41 - cursor) }, (_, n) => {
          const id = String(7688000000000000000n + BigInt(cursor + n));
          return {
            aweme_id: id, desc: `视频 ${cursor + n}`, author: { nickname: '作者' },
            video: { bit_rate: [{ gear_name: 'normal_1080', bit_rate: 1200, play_addr: { width: 1920, height: 1080, url_list: [`https://example.test/${id}.mp4`] } }] },
          };
        });
        return { ok: true, data: { items, cursor: cursor + items.length, has_more: cursor + items.length < 41, total_number: 41 } };
      },
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {} },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), {
    chrome, CollectionsCore: core, importScripts() {}, URL, fetch, setTimeout, clearTimeout,
  });
  const answer = await new Promise((resolve) => {
    listener({ type: 'DOUYIN_COLLECTIONS', kind: 'videos', folderId: '7568937368154036009', requestId: 'test' }, {}, resolve);
  });
  assert.equal(answer.ok, true);
  assert.equal(answer.data.items.length, 41);
  assert.deepEqual(requested.map((request) => request.cursor), [0, 10, 20, 30, 40]);
  assert(requested.every((request) => request.folderId === '7568937368154036009'));
  assert.equal(answer.data.items[40].urls.length, 1);
});

test('后台把图文整理为原图列表，不把动态预览 MP4 当作原图', async () => {
  let listener;
  const chrome = {
    runtime: { onMessage: { addListener(callback) { listener = callback; } }, async sendMessage() {} },
    tabs: {
      async query() { return [{ id: 7, status: 'complete', url: 'https://www.douyin.com/user/self' }]; },
      async sendMessage() {
        return { ok: true, data: { items: [{
          aweme_id: '7666812423153033841', aweme_type: 68, desc: '两张图片',
          images: [
            { width: 2160, height: 2880, url_list: ['https://example.test/001.webp'] },
            { width: 2160, height: 2880, url_list: ['https://example.test/002.webp'] },
          ],
          video: { play_addr: { url_list: ['https://example.test/preview.mp4'] } },
        }], has_more: false } };
      },
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {} },
    },
  };
  const context = vm.createContext({
    chrome, CollectionsCore: core, importScripts() {}, URL, fetch, setTimeout, clearTimeout,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), context);
  const answer = await new Promise((resolve) => {
    listener({ type: 'DOUYIN_COLLECTIONS', kind: 'videos', folderId: '7568937368154036009' }, {}, resolve);
  });
  assert.equal(answer.ok, true);
  assert.equal(answer.data.items[0].mediaType, '图文');
  assert.equal(answer.data.items[0].images.length, 2);
  assert.equal(answer.data.items[0].urls.length, 0);
  assert.equal(answer.data.items[0].unavailable, undefined);
  assert.throws(() => vm.runInContext(`normalize({
    aweme_type: 68, images: [{}], video: { play_addr: { url_list: ['https://example.test/music.mp4'] } }
  })`, context), /MP4 是配乐/);
});

test('批量页只写入差集，并区分收藏夹标注数量与接口返回数量', async () => {
  const saved = new Map();
  const videos = Array.from({ length: 41 }, (_, n) => ({
    id: String(7688000000000000000n + BigInt(n)),
    author: `作者${n}`,
    title: `视频 ${n}`,
    urls: [`https://example.test/${n}.mp4`],
  }));
  for (const video of videos.slice(0, 40)) saved.set(`${core.legacyStem(video)}.mp4`, new Uint8Array(24));
  const directory = {
    name: '目标目录',
    async *values() {
      for (const [name, bytes] of saved) yield { kind: 'file', name, async getFile() { return { size: bytes.length }; } };
    },
    async getFileHandle(name) {
      let chunks = [];
      return {
        async createWritable() {
          return {
            async write(bytes) { chunks.push(bytes); },
            async close() {
              const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
              saved.set(name, new Uint8Array(size));
            },
            async abort() { chunks = []; },
          };
        },
      };
    },
    async removeEntry(name) { saved.delete(name); },
  };
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      textContent: '', className: '', style: {}, hidden: false,
      classList: { add() {} },
      addEventListener() {}, replaceChildren() {}, appendChild() {}, append() {},
    });
    return elements.get(id);
  }
  let fetchCount = 0;
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      async sendMessage(message) {
        return { ok: true, data: { items: message.kind === 'videos'
          ? [{ ...videos[40], urls: ['https://example.test/refreshed.mp4'] }]
          : [] } };
      },
    },
  };
  const context = vm.createContext({
    chrome, CollectionsCore: core,
    crypto: { randomUUID: () => 'test' },
    document: { getElementById: element, createElement: () => element(Symbol()) },
    window: {},
    async fetch(url) {
      fetchCount++;
      if (fetchCount === 1) {
        assert.equal(url, videos[40].urls[0]);
        return { ok: false, status: 403 };
      }
      assert.equal(url, 'https://example.test/refreshed.mp4');
      const bytes = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109]);
      return {
        ok: true, headers: new Headers({ 'content-type': 'video/mp4', 'content-length': String(bytes.length) }),
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'collections.js'), 'utf8'), context);
  await new Promise((resolve) => setImmediate(resolve));
  const state = vm.runInContext('state', context);
  state.folder = { id: '1', name: '测试收藏夹' };
  state.directory = directory;
  state.videos = videos;
  await vm.runInContext('scanDirectory()', context);
  assert.equal(state.videos.filter((video) => video.existingReason).length, 40);
  assert.deepEqual(state.videos.filter((video) => video.selected).map((video) => video.id), [videos[40].id]);
  await vm.runInContext('downloadSelected()', context);
  assert.equal(fetchCount, 2);
  assert.equal(saved.size, 41);
  assert(saved.has(core.makeFilename(videos[40])));
  assert.equal(state.videos.filter((video) => video.existingReason).length, 41);

  state.folder.count = 40;
  state.loadedFolderId = state.folder.id;
  state.videos = videos.slice(0, 36).map((video, index) => ({
    ...video, mediaType: index < 2 ? '图文' : '视频', selected: false,
  }));
  vm.runInContext('updateControls()', context);
  assert.equal(element('totalCount').textContent, 36);
  assert.equal(element('sourceGap').hidden, false);
  assert.match(element('sourceGap').textContent, /标注 40 件.*返回 36 件.*含 2 件图文.*另有 4 件未返回/);
});

test('图文多图写入同一作品子目录，已有图片不重下且补齐后去重', async () => {
  function directory(name) {
    const files = new Map();
    const children = new Map();
    const handle = {
      kind: 'directory', name, files, children,
      async *values() {
        for (const child of children.values()) yield child;
        for (const filename of files.keys()) yield await this.getFileHandle(filename);
      },
      async getDirectoryHandle(filename, options = {}) {
        if (!children.has(filename) && options.create) children.set(filename, directory(filename));
        if (!children.has(filename)) throw new Error('目录不存在');
        return children.get(filename);
      },
      async getFileHandle(filename, options = {}) {
        if (!files.has(filename) && options.create) files.set(filename, new Uint8Array());
        if (!files.has(filename)) throw new Error('文件不存在');
        return {
          kind: 'file', name: filename,
          async getFile() {
            const bytes = files.get(filename);
            return { size: bytes.length, slice(start, end) {
              return { async arrayBuffer() { return bytes.slice(start, end).buffer; } };
            } };
          },
          async createWritable() {
            let bytes;
            return {
              async write(value) { bytes = new Uint8Array(value); },
              async close() { files.set(filename, bytes); },
              async abort() {},
            };
          },
        };
      },
    };
    return handle;
  }

  const firstImage = new Uint8Array([82, 73, 70, 70, 8, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 32]);
  const secondImage = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 0, 0, 0, 0]);
  const work = {
    id: '7666812423153033841', title: '新标题', author: '作者', mediaType: '图文', quality: '2 张原图',
    images: [
      { urls: ['https://example.test/001.webp'] },
      { urls: ['https://example.test/002.jpg'] },
    ], urls: [],
  };
  const root = directory('目标目录');
  root.files.set(`抖音_${work.id}_旧版配乐.mp4`, new Uint8Array(32));
  const oldFolder = await root.getDirectoryHandle(`抖音_${work.id}_旧标题`, { create: true });
  oldFolder.files.set('001.webp', firstImage);
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      textContent: '', className: '', style: {}, hidden: false,
      classList: { add() {} }, addEventListener() {}, replaceChildren() {}, appendChild() {}, append() {},
    });
    return elements.get(id);
  }
  const fetched = [];
  const context = vm.createContext({
    chrome: { runtime: { onMessage: { addListener() {} }, async sendMessage(message) {
      return { ok: true, data: { items: message.kind === 'videos' ? [work] : [] } };
    } } },
    CollectionsCore: core, crypto: { randomUUID: () => 'test' },
    document: { getElementById: element, createElement: () => element(Symbol()) }, window: {},
    async fetch(url) {
      fetched.push(url);
      assert.equal(url, work.images[1].urls[0]);
      return { ok: true, headers: new Headers({ 'content-type': 'image/jpeg' }),
        async arrayBuffer() { return secondImage.slice().buffer; } };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'collections.js'), 'utf8'), context);
  await new Promise((resolve) => setImmediate(resolve));
  const state = vm.runInContext('state', context);
  state.folder = { id: '7568937368154036009', name: '测试收藏夹' };
  state.directory = root;
  state.videos = [work];
  await vm.runInContext('scanDirectory()', context);
  assert.equal(state.videos[0].existingReason, null);
  assert.deepEqual(state.videos[0].imagePresent, [1]);
  assert.equal(state.videos[0].selected, true);
  await vm.runInContext('downloadSelected()', context);
  assert.deepEqual(fetched, [work.images[1].urls[0]]);
  assert.deepEqual([...oldFolder.files.keys()].sort(), ['001.webp', '002.jpg']);
  assert.equal(root.files.size, 1); // 旧版配乐 MP4 保留，但不会阻止原图下载，也不会新增 MP4。
  await vm.runInContext('scanDirectory()', context);
  assert.equal(state.videos[0].existingReason, '原图齐全');
  assert.equal(state.videos[0].selected, false);
});
