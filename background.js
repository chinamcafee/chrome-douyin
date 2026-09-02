// 后台服务：负责在后台标签页中打开抖音页面，并接收内容脚本截获的视频详情数据。
//
// 背景：2025 年后抖音分享页（iesdouyin.com/share/video/…）不再在 HTML 中内嵌视频数据，
// 所有数据都改为由页面 JS 通过带签名（a_bogus / msToken 等）的接口拉取。
// 直接请求接口会返回空响应，因此这里让抖音自己的页面去发请求，我们只负责截获结果。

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

  if (!qualities.length && !fallback.length) {
    throw new Error(item.images ? '该内容是图集，暂不支持下载' : '未在返回数据中找到视频地址');
  }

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

  if (msg.type === 'DOUYIN_DETAIL_CAPTURED' && sender.tab && pending.has(sender.tab.id)) {
    finish(sender.tab.id, msg.detail, null);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (pending.has(tabId)) finish(tabId, null, new Error('解析页面被关闭'));
});
