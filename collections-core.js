// 收藏夹批量下载共用的纯函数；同时供扩展页面和后台服务使用。
(function (root) {
  const VIDEO_EXT = /\.(mp4|m4v|mov|webm)$/i;
  const IMAGE_NAME = /^(\d{3})\.(jpe?g|png|webp|avif|heic|gif)$/i;
  const QUALITY_SUFFIX = /_\d{3,4}p_H26[45]$/i;

  function safeStem(value, limit = 70) {
    return String(value || '')
      .normalize('NFC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^\.+|[.\s]+$/g, '')
      .slice(0, limit)
      .trim() || '视频';
  }

  function normalizedStem(value) {
    return String(value || '')
      .normalize('NFC')
      .replace(VIDEO_EXT, '')
      .replace(/\s*\(\d+\)$/, '')
      .replace(QUALITY_SUFFIX, '')
      .replace(/\s+/g, ' ')
      .replace(/[.\s]+$/g, '')
      .toLocaleLowerCase();
  }

  function legacyStem(video) {
    // popup.js 旧版下载名：先截取 100 字符，再替换非法字符，最后追加清晰度后缀。
    const raw = `${video.author || ''}-${video.title || ''}`.slice(0, 100)
      .replace(/[/:*?"<>|]/g, '_');
    return normalizedStem(raw);
  }

  function makeFilename(video) {
    return `抖音_${video.id}_${safeStem(video.title || video.author)}.mp4`;
  }

  function makeImageFolderName(work) {
    return `抖音_${work.id}_${safeStem(work.title || work.author || '图文')}`;
  }

  function imageFileIndex(name) {
    const match = String(name).match(IMAGE_NAME);
    return match ? Number(match[1]) : null;
  }

  function findVideoId(name) {
    const matches = String(name).match(/(?:^|\D)(\d{18,20})(?=\D|$)/g) || [];
    for (const match of matches) {
      const id = match.match(/\d{18,20}/)?.[0];
      if (id) return id;
    }
    return null;
  }

  function classifyWorks(videos, files) {
    const validFiles = files.filter((f) => {
      const name = typeof f === 'string' ? f : f.name;
      const size = typeof f === 'string' ? 1 : f.size;
      return VIDEO_EXT.test(name) && size > 0;
    });
    const ids = new Set(validFiles.map((f) => findVideoId(typeof f === 'string' ? f : f.name)).filter(Boolean));
    const stems = new Set(validFiles.map((f) => normalizedStem(typeof f === 'string' ? f : f.name)));
    const titleCounts = new Map();
    for (const video of videos) {
      if (video.mediaType === '图文') continue;
      const title = normalizedStem(video.title);
      if (title) titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
    }
    return videos.map((video) => {
      if (video.mediaType === '图文') {
        // 图文按完整子目录作为一件作品去重。旧版配乐 MP4 不参与判断，
        // 也不能把两个残缺目录的图片拼成一件“已下载”的作品。
        const folders = new Map();
        for (const file of files) {
          if (typeof file === 'string' || !file.folderPath || file.size <= 0 || file.validImage !== true) continue;
          const folderName = file.folderPath.split('/').at(-1);
          if (!folderName?.startsWith(`抖音_${video.id}_`)) continue;
          const index = imageFileIndex(file.name);
          if (index == null) continue;
          if (!folders.has(file.folderPath)) folders.set(file.folderPath, new Set());
          folders.get(file.folderPath).add(index);
        }
        const best = [...folders].sort((a, b) => b[1].size - a[1].size)[0];
        const count = video.images?.length || 0;
        const imagePresent = best ? [...best[1]].filter((index) => index >= 1 && index <= count) : [];
        const complete = count > 0 && imagePresent.length === count;
        return {
          ...video,
          imageFolderPath: best?.[0] || null,
          imagePresent,
          existingReason: complete ? '原图齐全' : null,
        };
      }
      let existingReason = null;
      if (ids.has(String(video.id))) existingReason = '作品 ID';
      else if (stems.has(legacyStem(video))) existingReason = '旧版文件名';
      else {
        const title = normalizedStem(video.title);
        if (title && titleCounts.get(title) === 1 && stems.has(title)) existingReason = '唯一标题';
      }
      return { ...video, existingReason };
    });
  }

  const classifyVideos = classifyWorks;

  async function collectPages(fetchPage, keyOf, onPage) {
    const items = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = 0;
    let total = null;
    for (let page = 0; page < 500; page++) {
      if (seenCursors.has(String(cursor))) throw new Error('收藏夹分页游标重复，已停止以避免漏项');
      seenCursors.add(String(cursor));
      const result = await fetchPage(cursor);
      if (!result || !Array.isArray(result.items)) throw new Error('收藏夹接口返回的数据格式不正确');
      if (Number.isFinite(result.total_number)) total = result.total_number;
      for (const item of result.items) {
        const key = keyOf(item);
        if (!key || seenIds.has(key)) continue;
        seenIds.add(key);
        items.push(item);
      }
      if (onPage) onPage({ page: page + 1, loaded: items.length, total });
      if (!result.has_more) return { items, total };
      if (!result.items.length || result.cursor == null || String(result.cursor) === String(cursor)) {
        throw new Error('收藏夹分页未前进，已停止以避免漏项');
      }
      cursor = result.cursor;
    }
    throw new Error('收藏夹页数超出限制，已停止以避免漏项');
  }

  const api = { safeStem, normalizedStem, legacyStem, makeFilename, makeImageFolderName, imageFileIndex, findVideoId, classifyVideos, classifyWorks, collectPages };
  root.CollectionsCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
