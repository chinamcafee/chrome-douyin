const FAVORITES_URL = 'https://www.douyin.com/user/self?from_tab_name=main&showSubTab=favorite_folder&showTab=favorite_collection';
const core = CollectionsCore;
const state = {
  folders: [], folder: null, videos: [], directory: null, files: [], localFolders: [],
  loadedFolderId: null, scanned: false, scanning: false, loading: false,
  downloading: false, requestId: null, loadToken: 0,
};
const el = (id) => document.getElementById(id);

function notice(message, tone = '') {
  const node = el('notice');
  node.textContent = message;
  node.className = `notice ${tone}`;
}

function setProgress(title, detail, percent = 0) {
  el('progressTitle').textContent = title;
  el('progressDetail').textContent = detail;
  el('progressBar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

function updateSourceGap() {
  const panel = el('sourceGap');
  const folder = state.folder;
  const gap = folder && Number.isFinite(folder.count) && state.loadedFolderId === folder.id
    ? Math.max(0, folder.count - state.videos.length) : 0;
  panel.hidden = gap === 0;
  if (!gap) return;
  const notes = state.videos.filter((video) => video.mediaType === '图文').length;
  panel.textContent = `抖音收藏夹标注 ${folder.count} 件；作品列表接口实际返回 ${state.videos.length} 件${notes ? `（含 ${notes} 件图文）` : ''}，另有 ${gap} 件未返回。接口没有提供未返回作品的 ID 和媒体地址，本页无法识别或下载这些作品。`;
}

function updateControls() {
  const ready = state.scanned && !state.scanning && !state.loading && !state.downloading;
  const selected = state.videos.filter((v) => v.selected && !v.existingReason && !v.unavailable);
  el('startDownload').disabled = !ready || selected.length === 0;
  el('startDownload').textContent = selected.length ? `下载勾选的 ${selected.length} 件作品` : '下载勾选的作品';
  el('selectNew').disabled = !ready;
  el('clearSelection').disabled = !ready;
  el('refreshFolders').disabled = state.scanning || state.loading || state.downloading;
  el('chooseDirectory').disabled = state.scanning || state.downloading;
  el('rescanDirectory').disabled = !state.directory || state.scanning || state.loading || state.downloading;
  el('totalCount').textContent = state.videos.length;
  el('existingCount').textContent = state.scanned ? state.videos.filter((v) => v.existingReason).length : 0;
  el('newCount').textContent = state.scanned ? state.videos.filter((v) => !v.existingReason && !v.unavailable).length : 0;
  el('selectedCount').textContent = selected.length;
  updateSourceGap();
}

function renderFolders() {
  const list = el('folders');
  list.replaceChildren();
  el('folderCount').textContent = `${state.folders.length} 个收藏夹`;
  if (!state.folders.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '当前帐号没有收藏夹';
    list.appendChild(empty);
    return;
  }
  for (const folder of state.folders) {
    const label = document.createElement('label');
    label.className = `folder-card${state.folder?.id === folder.id ? ' selected' : ''}`;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'folder';
    input.value = folder.id;
    input.checked = state.folder?.id === folder.id;
    input.disabled = state.scanning || state.downloading;
    input.addEventListener('change', () => selectFolder(folder));
    const copy = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = folder.name || '未命名收藏夹';
    name.title = folder.name;
    const count = document.createElement('span');
    count.textContent = `抖音标注 ${folder.count} 件作品`;
    copy.append(name, count);
    label.append(input, copy);
    list.appendChild(label);
  }
}

function renderVideos() {
  const list = el('videos');
  list.replaceChildren();
  if (!state.videos.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = state.loading ? '正在读取作品…' : state.folder ? '接口未返回可读取作品' : '选择收藏夹后显示作品';
    list.appendChild(empty);
    updateControls();
    return;
  }
  for (const video of state.videos) {
    const row = document.createElement('label');
    row.className = 'video-row';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = Boolean(video.selected);
    checkbox.disabled = !state.scanned || state.scanning || state.loading || state.downloading || Boolean(video.existingReason || video.unavailable);
    checkbox.addEventListener('change', () => {
      video.selected = checkbox.checked;
      updateControls();
    });
    const main = document.createElement('div');
    main.className = 'video-main';
    const title = document.createElement('strong');
    title.textContent = video.title || '无标题作品';
    const info = document.createElement('small');
    info.textContent = `${video.mediaType === '图文' ? '图文 · ' : ''}${video.author || '未知作者'} · 作品 ID ${video.id}${video.quality ? ` · ${video.quality}` : ''}`;
    main.append(title, info);
    const badge = document.createElement('span');
    badge.className = 'badge';
    if (video.status === 'downloading') {
      badge.classList.add('downloading');
      badge.textContent = '下载中';
    } else if (video.status === 'failed') {
      badge.classList.add('error');
      badge.textContent = '下载失败，可重试';
      badge.title = video.error || '';
    } else if (video.existingReason) {
      badge.classList.add('existing');
      badge.textContent = `已存在 · ${video.existingReason}`;
    } else if (video.unavailable) {
      badge.classList.add('error');
      badge.textContent = '无法下载';
      badge.title = video.unavailable;
    } else if (state.scanned && video.mediaType === '图文' && video.imagePresent?.length) {
      badge.textContent = `待补齐 ${video.images.length - video.imagePresent.length} 张`;
    } else {
      badge.textContent = state.scanned ? '待下载' : '待比对';
    }
    row.append(checkbox, main, badge);
    list.appendChild(row);
  }
  updateControls();
}

async function askBackend(kind, folderId) {
  const requestId = crypto.randomUUID();
  state.requestId = requestId;
  const response = await chrome.runtime.sendMessage({ type: 'DOUYIN_COLLECTIONS', kind, folderId, requestId });
  if (!response?.ok) {
    const error = new Error(response?.error || '扩展后台未返回数据');
    error.loginRequired = Boolean(response?.loginRequired);
    throw error;
  }
  return response.data;
}

function handleError(error) {
  if (error.loginRequired) {
    el('loginPanel').hidden = false;
    notice('请先在当前浏览器登录抖音，登录后点击“刷新收藏夹”。', 'error');
  } else {
    notice(error.message || String(error), 'error');
  }
}

async function loadFolders() {
  const token = ++state.loadToken;
  state.loading = true;
  el('loginPanel').hidden = true;
  notice('正在读取全部收藏夹…');
  updateControls();
  try {
    const result = await askBackend('folders');
    if (token !== state.loadToken) return;
    state.folders = result.items;
    if (state.folder && !state.folders.some((f) => f.id === state.folder.id)) {
      state.folder = null;
      state.videos = [];
      state.loadedFolderId = null;
      state.scanned = false;
      renderVideos();
    } else if (state.folder) {
      state.folder = state.folders.find((f) => f.id === state.folder.id);
    }
    renderFolders();
    notice(`已读取 ${state.folders.length} 个收藏夹。请选择一个收藏夹。`, 'success');
  } catch (error) {
    if (token === state.loadToken) handleError(error);
  } finally {
    if (token === state.loadToken) {
      state.loading = false;
      updateControls();
    }
  }
}

async function selectFolder(folder) {
  const token = ++state.loadToken;
  state.folder = folder;
  state.videos = [];
  state.loadedFolderId = null;
  state.scanned = false;
  state.loading = true;
  renderFolders();
  renderVideos();
  notice(`正在读取“${folder.name}”的全部作品…`);
  setProgress('读取作品列表', '正在翻页读取收藏夹中的作品。');
  try {
    const result = await askBackend('videos', folder.id);
    if (token !== state.loadToken) return;
    state.videos = result.items.map((v) => ({ ...v, selected: false }));
    state.loadedFolderId = folder.id;
    notice(`“${folder.name}”已读取 ${state.videos.length} 个作品。请选择下载目录进行去重比对。`, 'success');
    if (state.directory) await scanDirectory();
    else renderVideos();
    if (!state.directory) setProgress('作品列表已加载', `共 ${state.videos.length} 个作品。`);
  } catch (error) {
    if (token === state.loadToken) handleError(error);
  } finally {
    if (token === state.loadToken) {
      state.loading = false;
      renderVideos();
    }
  }
}

function imageExtension(bytes) {
  const ascii = (start, end) => String.fromCharCode(...bytes.slice(start, end));
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === 'PNG' && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) return 'png';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return 'gif';
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (/^(heic|heix|hevc|hevx|mif1)$/.test(brand)) return 'heic';
  }
  return null;
}

async function listLocalMedia(directory) {
  const files = [];
  const folders = [];
  async function visit(handle, folderPath = '') {
    for await (const entry of handle.values()) {
      if (entry.kind === 'directory') {
        const path = folderPath ? `${folderPath}/${entry.name}` : entry.name;
        if (/^抖音_\d{18,20}_/.test(entry.name)) folders.push({ path, handle: entry });
        await visit(entry, path);
      } else if (/\.(mp4|m4v|mov|webm)$/i.test(entry.name)
        || (/^抖音_\d{18,20}_/.test(folderPath.split('/').at(-1) || '')
          && /\.(jpe?g|png|webp|avif|heic|gif)$/i.test(entry.name))) {
        const file = await entry.getFile();
        const isImage = /\.(jpe?g|png|webp|avif|heic|gif)$/i.test(entry.name);
        const validImage = isImage && file.size > 0 && Boolean(imageExtension(new Uint8Array(await file.slice(0, 32).arrayBuffer())));
        files.push({ name: entry.name, size: file.size, folderPath, validImage });
      }
    }
  }
  await visit(directory);
  return { files, folders };
}

async function scanDirectory() {
  if (!state.directory || state.scanning) return;
  const hadScan = state.scanned;
  state.scanning = true;
  state.scanned = false;
  updateControls();
  renderFolders();
  notice('正在检查下载目录及子目录中的已有作品…');
  try {
    const { files, folders } = await listLocalMedia(state.directory);
    const previous = new Map(state.videos.map((v) => [v.id, v.selected]));
    const firstScan = !hadScan;
    state.files = files;
    state.localFolders = folders;
    state.videos = core.classifyWorks(state.videos, files).map((video) => ({
      ...video,
      selected: !video.existingReason && !video.unavailable && (firstScan || previous.get(video.id)),
    }));
    state.scanned = true;
    renderVideos();
    const existing = state.videos.filter((v) => v.existingReason).length;
    const available = state.videos.filter((v) => !v.existingReason && !v.unavailable).length;
    notice(`比对完成：目录中已有 ${existing} 个，可下载差集 ${available} 个。`, 'success');
    setProgress('比对完成', `检查了 ${files.length} 个本地视频或图片文件。`);
  } catch (error) {
    state.scanned = false;
    renderVideos();
    notice(`读取下载目录失败：${error.message || error}`, 'error');
  } finally {
    state.scanning = false;
    renderFolders();
    renderVideos();
  }
}

function isMp4(bytes) {
  return bytes.length >= 12 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp';
}

async function saveVideo(video, onProgress) {
  const name = core.makeFilename(video);
  const existedBefore = state.files.some((f) => f.name === name);
  const fileHandle = await state.directory.getFileHandle(name, { create: true });
  let lastError;
  for (const url of video.urls) {
    let writer;
    try {
      const response = await fetch(url, { credentials: 'omit', redirect: 'follow' });
      if (!response.ok) throw new Error(`视频地址返回 HTTP ${response.status}`);
      const type = response.headers.get('content-type') || '';
      if (/text\/|json|mpegurl/i.test(type)) throw new Error(`视频地址返回了 ${type || '非视频内容'}`);
      if (!response.body) throw new Error('视频地址没有返回可读取的数据流');
      const reader = response.body.getReader();
      const head = [];
      let headLength = 0;
      while (headLength < 12) {
        const next = await reader.read();
        if (next.done) throw new Error('视频内容不完整');
        head.push(next.value);
        headLength += next.value.length;
      }
      const first = new Uint8Array(headLength);
      let offset = 0;
      for (const part of head) { first.set(part, offset); offset += part.length; }
      if (!isMp4(first)) throw new Error('视频地址返回的不是 MP4 文件');
      writer = await fileHandle.createWritable();
      await writer.write(first);
      let received = first.length;
      const total = Number(response.headers.get('content-length')) || 0;
      onProgress(received, total);
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        await writer.write(next.value);
        received += next.value.length;
        onProgress(received, total);
      }
      if (total && received !== total) throw new Error('视频下载不完整');
      await writer.close();
      return { name, size: received };
    } catch (error) {
      lastError = error;
      if (writer) await writer.abort().catch(() => {});
    }
  }
  if (!existedBefore) await state.directory.removeEntry(name).catch(() => {});
  throw lastError || new Error('没有可用的视频地址');
}

async function saveImages(work, onProgress) {
  if (!work.images?.length) throw new Error('图文作品没有可下载的原图');
  let folder = state.localFolders.find((item) => item.path === work.imageFolderPath);
  if (!folder) {
    folder = state.localFolders.find((item) => item.path.split('/').at(-1)?.startsWith(`抖音_${work.id}_`));
  }
  if (!folder) {
    const name = core.makeImageFolderName(work);
    const handle = await state.directory.getDirectoryHandle(name, { create: true });
    folder = { path: name, handle };
    state.localFolders.push(folder);
  }

  for (let index = 1; index <= work.images.length; index++) {
    const existing = state.files.find((file) => file.folderPath === folder.path
      && core.imageFileIndex(file.name) === index && file.size > 0 && file.validImage);
    if (existing) {
      onProgress(index, work.images.length, true);
      continue;
    }
    const image = work.images[index - 1];
    let lastError;
    for (const url of image.urls || []) {
      try {
        const response = await fetch(url, { credentials: 'omit', redirect: 'follow' });
        if (!response.ok) throw new Error(`图片地址返回 HTTP ${response.status}`);
        const type = response.headers.get('content-type') || '';
        if (type && !/^image\//i.test(type) && !/octet-stream/i.test(type)) {
          throw new Error(`图片地址返回了 ${type}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length < 16) throw new Error('图片内容不完整');
        const extension = imageExtension(bytes);
        if (!extension) throw new Error('图片地址返回的不是可识别的图片文件');
        const name = `${String(index).padStart(3, '0')}.${extension}`;
        const fileHandle = await folder.handle.getFileHandle(name, { create: true });
        const writer = await fileHandle.createWritable();
        try {
          await writer.write(bytes);
          await writer.close();
        } catch (error) {
          await writer.abort().catch(() => {});
          throw error;
        }
        state.files = state.files.filter((file) => file.folderPath !== folder.path || file.name !== name);
        state.files.push({ name, size: bytes.length, folderPath: folder.path, validImage: true });
        onProgress(index, work.images.length, false);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw new Error(`第 ${index} 张原图下载失败：${lastError.message || lastError}`);
    if (!image.urls?.length) throw new Error(`第 ${index} 张原图没有可用地址`);
  }
  return { path: folder.path };
}

async function refreshVideoAddresses() {
  const result = await askBackend('videos', state.folder.id);
  const latest = new Map(result.items.map((video) => [video.id, video]));
  for (const video of state.videos) {
    const updated = latest.get(video.id);
    if (!updated) continue;
    video.urls = updated.urls;
    video.images = updated.images;
    video.mediaType = updated.mediaType;
    video.quality = updated.quality;
    video.unavailable = updated.unavailable;
  }
}

async function downloadSelected() {
  if (state.downloading || !state.directory || !state.scanned) return;
  await scanDirectory(); // 下载前再比对一次，避免目录在预览期间发生变化。
  if (!state.scanned) return;
  const queue = state.videos.filter((v) => v.selected && !v.existingReason && !v.unavailable);
  if (!queue.length) { notice('没有需要下载的新作品。', 'success'); return; }
  state.downloading = true;
  updateControls();
  renderFolders();
  let done = 0;
  let failed = 0;
  for (const video of queue) {
    video.status = 'downloading';
    renderVideos();
    setProgress(`正在下载 ${done + failed + 1} / ${queue.length}`, video.title, ((done + failed) / queue.length) * 100);
    try {
      const onProgress = (received, total) => {
        const fraction = total ? Math.min(received / total, 1) : 0;
        setProgress(`正在下载 ${done + failed + 1} / ${queue.length}`, `${video.title} · ${(received / 1048576).toFixed(1)} MB${total ? ` / ${(total / 1048576).toFixed(1)} MB` : ''}`, ((done + failed + fraction) / queue.length) * 100);
      };
      const onImageProgress = (index, count, skipped) => {
        setProgress(`正在下载 ${done + failed + 1} / ${queue.length}`,
          `${video.title} · 图片 ${index} / ${count}${skipped ? '（目录已有）' : ''}`,
          ((done + failed + index / count) / queue.length) * 100);
      };
      let saved;
      try {
        saved = video.mediaType === '图文'
          ? await saveImages(video, onImageProgress)
          : await saveVideo(video, onProgress);
      } catch (firstError) {
        setProgress('正在刷新媒体地址', `${video.title} · 首次下载失败，重新读取收藏夹后重试。`, ((done + failed) / queue.length) * 100);
        try {
          await refreshVideoAddresses();
          if (video.unavailable) throw new Error(video.unavailable);
          saved = video.mediaType === '图文'
            ? await saveImages(video, onImageProgress)
            : await saveVideo(video, onProgress);
        } catch (retryError) {
          throw new Error(`${firstError.message || firstError}；刷新后重试失败：${retryError.message || retryError}`);
        }
      }
      if (video.mediaType !== '图文') state.files.push(saved);
      video.existingReason = '本次下载';
      video.selected = false;
      video.status = 'done';
      done++;
    } catch (error) {
      video.error = error.message || String(error);
      video.status = 'failed';
      failed++;
    }
    renderVideos();
  }
  state.downloading = false;
  renderFolders();
  renderVideos();
  setProgress('批量下载已结束', `成功 ${done} 个，失败 ${failed} 个。失败项可再次点击下载重试。`, 100);
  notice(`批量下载完成：完成 ${done} 件作品，失败 ${failed} 件；已存在的作品没有重复下载。`, failed ? 'error' : 'success');
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'COLLECTION_LOAD_PROGRESS' || message.requestId !== state.requestId) return;
  const kind = message.kind === 'folders' ? '收藏夹' : '作品';
  notice(`正在读取${kind}：已读取 ${message.loaded} 个${message.total != null ? ` / 预计 ${message.total} 个` : ''}…`);
});

el('refreshFolders').addEventListener('click', loadFolders);
el('openLogin').addEventListener('click', () => chrome.tabs.create({ url: FAVORITES_URL }));
el('chooseDirectory').addEventListener('click', async () => {
  if (!window.showDirectoryPicker) {
    notice('当前浏览器不支持选择并写入目录，请在新版 Edge 或 Chrome 中使用。', 'error');
    return;
  }
  try {
    state.directory = await window.showDirectoryPicker({ mode: 'readwrite', id: 'douyin-collections' });
    el('directoryName').textContent = `已选择：${state.directory.name}`;
    el('rescanDirectory').disabled = false;
    if (state.folder && !state.loading) await scanDirectory();
    else notice('目录已选择。请选择一个收藏夹后开始比对。', 'success');
  } catch (error) {
    if (error.name !== 'AbortError') notice(`无法选择目录：${error.message || error}`, 'error');
  }
});
el('rescanDirectory').addEventListener('click', scanDirectory);
el('selectNew').addEventListener('click', () => {
  for (const video of state.videos) video.selected = !video.existingReason && !video.unavailable;
  renderVideos();
});
el('clearSelection').addEventListener('click', () => {
  for (const video of state.videos) video.selected = false;
  renderVideos();
});
el('startDownload').addEventListener('click', downloadSelected);
loadFolders();
