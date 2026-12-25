// 后台服务：负责在后台标签页中打开抖音页面，并接收内容脚本截获的视频详情数据。
//
// 背景：2025 年后抖音分享页（iesdouyin.com/share/video/…）不再在 HTML 中内嵌视频数据，
// 所有数据都改为由页面 JS 通过带签名（a_bogus / msToken 等）的接口拉取。
// 直接请求接口会返回空响应，因此这里让抖音自己的页面去发请求，我们只负责截获结果。

importScripts('collections-core.js');

const PARSE_TIMEOUT_MS = 30000;
// tabId -> { resolve, reject, timer }
const pending = new Map();

function extractAweme(url) {
  const m =
    url.match(/\/(video|note|slides)\/(\d+)/) ||
    url.match(/[?&](modal_id|aweme_id|item_ids?)=(\d+)/);
  if (!m) return null;
  const type = m[1] === 'note' ? 'note' : 'video';
  return { type, id: m[2] };
}

// 把 v.douyin.com 短链解析成 www.douyin.com/video/<id>，避免受 UA 影响的多次跳转
async function resolvePageUrl(shareUrl) {
  const direct = extractAweme(shareUrl);
  if (direct) return `https://www.douyin.com/${direct.type}/${direct.id}`;
  try {
    const res = await fetch(shareUrl, { redirect: 'follow', credentials: 'omit' });
    const info = extractAweme(res.url);
    if (info) return `https://www.douyin.com/${info.type}/${info.id}`;
  } catch (e) {
    console.warn('短链解析失败，改由标签页自行跳转:', e);
  }
  return shareUrl;
}

function finish(tabId, data, error) {
  const p = pending.get(tabId);
  if (!p) return;
  pending.delete(tabId);
  clearTimeout(p.timer);
  chrome.tabs.remove(tabId).catch(() => {});
  if (error) p.reject(error);
  else p.resolve(data);
}

function captureInTab(pageUrl) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url: pageUrl, active: false }).then((tab) => {
      const timer = setTimeout(() => {
        finish(
          tab.id,
          null,
          new Error('解析超时：抖音页面未返回视频数据。请在浏览器中打开 douyin.com 完成验证码或登录后重试')
        );
      }, PARSE_TIMEOUT_MS);
      pending.set(tab.id, { resolve, reject, timer });
    }, reject);
  });
}

// 把抖音接口的 aweme_detail 转成 popup 原来使用的数据结构，历史记录与展示代码无需改动
// 把单个 bit_rate 档位整理成清晰度选项
function toQuality(br) {
  const pa = br.play_addr || {};
  const urls = (pa.url_list || []).map((u) => u.replace('/playwm/', '/play/'));
  if (!urls.length) return null;
  const w = pa.width || 0;
  const h = pa.height || 0;
  // gear_name 里的数字即抖音 UI 的清晰度标签（540 / 720 / 1080）
  const m = String(br.gear_name || '').match(/(\d{3,4})/);
  const p = m ? Number(m[1]) : Math.min(w, h) || 0;
  const isH265 = br.is_bytevc1 === 1 || br.is_h265 === 1;
  const size = pa.data_size || 0;
  return {
    gear_name: br.gear_name || '',
    p, // 清晰度数值，用于排序/去重
    label: p ? `${p >= 1080 ? '高清' : p >= 720 ? '高清' : '标清'} ${p}P` : '未知清晰度',
    codec: isH265 ? 'H265' : 'H264',
    isH265,
    width: w,
    height: h,
    bitrate: br.bit_rate || 0,
    size,
    sizeText: size ? (size < 1024 * 1024 ? `${(size / 1024).toFixed(0)}KB` : `${(size / 1048576).toFixed(1)}MB`) : '',
    url_list: urls,
  };
}

// 从 bit_rate 构建清晰度列表：同一 (清晰度P + 编码) 只保留码率最高的一条，
// 排序规则：分辨率高在前；同分辨率下 H.264 优先（兼容性更好），再按码率降序。
function buildQualities(video) {
  const list = (video.bit_rate || []).map(toQuality).filter(Boolean);
  const best = new Map();
  for (const q of list) {
    const key = `${q.p}-${q.codec}`;
    const prev = best.get(key);
    if (!prev || q.bitrate > prev.bitrate) best.set(key, q);
  }
  const arr = [...best.values()];
  arr.sort((a, b) => b.p - a.p || (a.isH265 - b.isH265) || b.bitrate - a.bitrate);
  return arr;
}

function normalize(item) {
  // 图文的 video.play_addr 可能指向配乐/动态预览，不能作为作品视频保存。
  if (item.aweme_type === 68 || item.images?.length) {
    throw new Error('这是图文作品，接口中的 MP4 是配乐；请在收藏夹批量下载页保存原图');
  }
  const video = item.video || {};
  const qualities = buildQualities(video);

  // 无水印兜底直链（部分场景 bit_rate 为空时仍可用）
  const play = video.play_addr || {};
  const uri = play.uri || video.vid;
  const fallback = [];
  if (uri) {
    fallback.push(`https://aweme.snssdk.com/aweme/v1/play/?video_id=${uri}&ratio=1080p&line=0`);
  }
  for (const u of play.url_list || []) {
    fallback.push(u.replace('/playwm/', '/play/'));
  }

  if (!qualities.length && !fallback.length) throw new Error('未在返回数据中找到视频地址');

  // 默认选分辨率最高的 H.264 档（兼容性最好）；没有 H.264 时退回列表首项
  const defaultQuality = qualities.find((q) => !q.isH265) || qualities[0];
  const primaryUrls = defaultQuality ? defaultQuality.url_list : [];

  const author = item.author || {};
  const avatar = author.avatar_thumb || author.avatar_medium || {};
  return {
    aweme_id: item.aweme_id,
    // 默认地址：优先所选清晰度，其后接兜底直链，供逐个重试
    video_url: (primaryUrls[0]) || fallback[0],
    video_urls: [...primaryUrls, ...fallback],
    qualities,
    default_gear: defaultQuality ? defaultQuality.gear_name : '',
    additional_data: [
      {
        url: (avatar.url_list || [])[0] || '',
        nickname: author.nickname || '',
        signature: author.signature || '',
        desc: item.desc || '',
        duration: video.duration || item.duration || 0,
      },
    ],
  };
}

const COLLECTION_PAGE_URL = 'https://www.douyin.com/user/self?from_tab_name=main&showSubTab=favorite_folder&showTab=favorite_collection';

async function waitForTab(tabId) {
  await new Promise((resolve, reject) => {
    let settled = false;
    function finishWait(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      if (error) reject(error);
      else resolve();
    }
    const timer = setTimeout(() => {
      finishWait(new Error('抖音页面加载超时'));
    }, 30000);
    function updated(id, info) {
      if (id !== tabId || info.status !== 'complete') return;
      finishWait();
    }
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') finishWait();
    }, finishWait);
  });
}

// 使用同一浏览器配置中的抖音页面。旧页面尚未注入新版桥接脚本时，
// 自动改用临时标签页；只关闭扩展自己创建的页面。
async function withDouyinPage(work) {
  const tabs = await chrome.tabs.query({ url: 'https://www.douyin.com/*' });
  let tab = tabs.find((t) => t.status === 'complete' && t.url?.includes('/user/self'))
    || tabs.find((t) => t.status === 'complete');
  let owned = false;
  async function createTemporaryTab() {
    tab = await chrome.tabs.create({ url: COLLECTION_PAGE_URL, active: false });
    owned = true;
    await waitForTab(tab.id);
  }
  async function requestPage(kind, cursor, folderId) {
    const payload = { type: 'DOUYIN_COLLECTION_FETCH', kind, cursor, folderId };
    let result;
    try {
      result = await chrome.tabs.sendMessage(tab.id, payload);
    } catch (error) {
      if (owned) throw new Error('无法连接抖音页面，请刷新后重试');
      await createTemporaryTab();
      result = await chrome.tabs.sendMessage(tab.id, payload);
    }
    if (!result && !owned) {
      await createTemporaryTab();
      result = await chrome.tabs.sendMessage(tab.id, payload);
    }
    if (result?.data?.loginRequired) {
      const error = new Error('请先登录抖音，再返回此页面刷新收藏夹');
      error.loginRequired = true;
      throw error;
    }
    if (!result?.ok) throw new Error(result?.error || '抖音页面未返回收藏夹数据');
    return result.data;
  }
  try {
    if (!tab) await createTemporaryTab();
    return await work(requestPage);
  } finally {
    if (owned && tab?.id) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function loadCollection(kind, folderId, requestId) {
  return withDouyinPage(async (requestPage) => {
    const result = await CollectionsCore.collectPages(
      (cursor) => requestPage(kind, cursor, folderId),
      (item) => kind === 'folders' ? item.id : item.aweme_id,
      (progress) => chrome.runtime.sendMessage({ type: 'COLLECTION_LOAD_PROGRESS', requestId, kind, ...progress }).catch(() => {})
    );
    if (kind === 'folders') return result;
    return {
      total: result.total,
      items: result.items.map((item) => {
        const isImagePost = item.aweme_type === 68 || Boolean(item.images?.length);
        const entry = {
          id: String(item.aweme_id),
          title: item.desc || (isImagePost ? '无标题图文' : '无标题视频'),
          author: item.author?.nickname || '',
          mediaType: isImagePost ? '图文' : '视频',
          urls: [],
          images: [],
          quality: '',
        };
        try {
          const httpsUrls = (urls) => [...new Set(urls || [])].filter((url) => {
            try { return new URL(url).protocol === 'https:'; } catch (_) { return false; }
          });
          if (isImagePost) {
            // 图文的 video.play_addr 是配乐/预览，不进入视频地址和 MP4 去重流程。
            entry.images = (item.images || []).map((image) => ({
              width: Number(image.width) || 0,
              height: Number(image.height) || 0,
              urls: httpsUrls([
                ...(image.watermark_free_download_url_list || []),
                ...(image.url_list || []),
              ]),
            }));
            if (!entry.images.length || entry.images.some((image) => !image.urls.length)) {
              throw new Error('图文作品未返回完整的无水印原图地址');
            }
            entry.quality = `${entry.images.length} 张原图`;
          } else {
            const video = normalize(item);
            entry.urls = httpsUrls(video.video_urls);
            entry.quality = video.qualities.find((q) => q.gear_name === video.default_gear)?.label || '';
            if (!entry.urls.length) throw new Error('没有可用的视频地址');
          }
        } catch (error) {
          entry.unavailable = error.message || String(error);
        }
        return entry;
      }),
    };
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'PARSE_DOUYIN') {
    (async () => {
      try {
        const pageUrl = await resolvePageUrl(msg.url);
        const detail = await captureInTab(pageUrl);
        sendResponse({ ok: true, data: normalize(detail) });
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    })();
    return true; // 异步响应
  }

  if (msg.type === 'DOUYIN_COLLECTIONS') {
    (async () => {
      try {
        const kind = msg.kind === 'folders' ? 'folders' : 'videos';
        if (kind === 'videos' && !/^\d{10,20}$/.test(String(msg.folderId))) {
          throw new Error('收藏夹 ID 无效');
        }
        const data = await loadCollection(kind, msg.folderId, msg.requestId);
        sendResponse({ ok: true, data });
      } catch (error) {
        sendResponse({ ok: false, error: error.message || String(error), loginRequired: Boolean(error.loginRequired) });
      }
    })();
    return true;
  }

  if (msg.type === 'DOUYIN_DETAIL_CAPTURED' && sender.tab && pending.has(sender.tab.id)) {
    finish(sender.tab.id, msg.detail, null);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (pending.has(tabId)) finish(tabId, null, new Error('解析页面被关闭'));
});
