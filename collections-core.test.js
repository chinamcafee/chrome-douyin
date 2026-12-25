const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('./collections-core.js');

test('41 个收藏视频与 40 个旧版文件比对时只剩一个差集', () => {
  const videos = Array.from({ length: 41 }, (_, n) => ({
    id: String(7688000000000000000n + BigInt(n)),
    author: `作者${n}`,
    title: `第 ${n} 个收藏视频`,
  }));
  const files = videos.slice(0, 40).map((video) => ({
    name: `${core.legacyStem(video)}_1080p_H264.mp4`, size: 1024,
  }));
  const result = core.classifyVideos(videos, files);
  assert.equal(result.filter((video) => video.existingReason).length, 40);
  assert.deepEqual(result.filter((video) => !video.existingReason).map((video) => video.id), [videos[40].id]);
});

test('作品 ID 以字符串精确匹配，空文件不算已下载', () => {
  const videos = [
    { id: '7568937368154036009', title: '同名作品', author: '甲' },
    { id: '7568937368154036010', title: '同名作品', author: '乙' },
  ];
  const result = core.classifyVideos(videos, [
    { name: '已保存_7568937368154036009.mp4', size: 42 },
    { name: '7568937368154036010.mp4', size: 0 },
    { name: '同名作品.mp4', size: 42 },
  ]);
  assert.equal(result[0].existingReason, '作品 ID');
  assert.equal(result[1].existingReason, null);
  assert.match(core.makeFilename(videos[1]), /7568937368154036010/);
});

test('图文只在同一个作品子目录内按有效图片序号去重，并能补齐缺图', () => {
  const work = { id: '7666812423153033841', title: '新标题', mediaType: '图文', images: [{}, {}, {}] };
  const oldFolder = `抖音_${work.id}_旧标题`;
  const musicOnly = core.classifyWorks([work], [
    { name: `抖音_${work.id}_配乐.mp4`, size: 1000 },
  ])[0];
  assert.equal(musicOnly.existingReason, null);
  assert.deepEqual(musicOnly.imagePresent, []);
  const files = [
    { name: '001.webp', size: 100, validImage: true, folderPath: oldFolder },
    { name: '002.jpg', size: 120, validImage: true, folderPath: oldFolder },
    { name: '003.png', size: 0, validImage: false, folderPath: oldFolder },
    { name: '003.png', size: 100, validImage: true, folderPath: `其他/抖音_${work.id}_另一个残缺目录` },
    { name: `${work.id}.mp4`, size: 1000 },
  ];
  const partial = core.classifyWorks([work], files)[0];
  assert.equal(partial.existingReason, null);
  assert.equal(partial.imageFolderPath, oldFolder);
  assert.deepEqual(partial.imagePresent.sort(), [1, 2]);
  const complete = core.classifyWorks([work], [...files, {
    name: '003.webp', size: 150, validImage: true, folderPath: oldFolder,
  }])[0];
  assert.equal(complete.existingReason, '原图齐全');
  assert.match(core.makeImageFolderName(work), new RegExp(work.id));
  assert.equal(core.imageFileIndex('001.webp'), 1);
  assert.equal(core.imageFileIndex('封面.webp'), null);
});

test('按接口游标读取全部页并去掉重复条目', async () => {
  const calls = [];
  const pages = new Map([
    [0, { items: [{ id: '1' }, { id: '2' }], cursor: 2, has_more: true, total_number: 4 }],
    [2, { items: [{ id: '2' }, { id: '3' }], cursor: 4, has_more: true, total_number: 4 }],
    [4, { items: [{ id: '4' }], cursor: 5, has_more: false, total_number: 4 }],
  ]);
  const result = await core.collectPages(async (cursor) => { calls.push(cursor); return pages.get(cursor); }, (item) => item.id);
  assert.deepEqual(calls, [0, 2, 4]);
  assert.deepEqual(result.items.map((item) => item.id), ['1', '2', '3', '4']);
  assert.equal(result.total, 4);
  await assert.rejects(core.collectPages(async () => ({ items: [{ id: 'x' }], cursor: 0, has_more: true }), (item) => item.id), /分页未前进/);
});
