// 运行在抖音页面的主世界（MAIN world），在 document_start 时机劫持 fetch / XMLHttpRequest，
// 截获页面自己发出的、带完整签名的 /aweme/v1/web/aweme/detail/ 与 iteminfo 接口响应。
// 抓到的数据通过 postMessage 交给隔离世界的 content-bridge.js 转发给后台。
(() => {
  const MARK = '__DOUYIN_DL_HOOKED__';
  if (window[MARK]) return;
  window[MARK] = true;

  const TARGET = /\/aweme\/v1\/web\/aweme\/detail\/|\/web\/api\/v2\/aweme\/iteminfo\//;

  function pickDetail(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.aweme_detail && json.aweme_detail.aweme_id) return json.aweme_detail;
    if (Array.isArray(json.item_list) && json.item_list[0]) return json.item_list[0];
    return null;
  }

  function report(text) {
    try {
      const detail = pickDetail(JSON.parse(text));
      if (detail) {
        window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_DETAIL_CAPTURED', detail }, '*');
      }
    } catch (_) {
      /* 非 JSON 或结构不符，忽略 */
    }
  }

  // ---- fetch ----
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input && input.url;
    const p = origFetch.apply(this, arguments);
    if (url && TARGET.test(url)) {
      p.then((res) => res.clone().text().then(report)).catch(() => {});
    }
    return p;
  };

  // ---- XMLHttpRequest ----
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (url && TARGET.test(String(url))) {
      this.addEventListener('load', function () {
        if (this.responseType === '' || this.responseType === 'text') report(this.responseText);
      });
    }
    return origOpen.apply(this, arguments);
  };

  // 在抖音页面主世界发起收藏夹的只读请求。安全 SDK 会为 window.fetch 自动添加
  // 当前会话所需的动态签名；扩展从不读取、缓存或传递这些签名与登录 Cookie。
  function compactVideo(item) {
    const video = item.video || {};
    return {
      aweme_id: String(item.aweme_id || ''),
      aweme_type: item.aweme_type,
      desc: item.desc || '',
      author: { nickname: item.author?.nickname || '' },
      // 保留原图的顺序和无水印地址。download_url_list 在实测接口中带水印，不能用于原图下载。
      images: Array.isArray(item.images) ? item.images.map((image) => ({
        width: image?.width || 0,
        height: image?.height || 0,
        watermark_free_download_url_list: image?.watermark_free_download_url_list || [],
        url_list: image?.url_list || [],
      })) : [],
      video: {
        vid: video.vid || '',
        duration: video.duration || 0,
        play_addr: {
          uri: video.play_addr?.uri || '',
          url_list: video.play_addr?.url_list || [],
        },
        bit_rate: (video.bit_rate || []).map((br) => ({
          gear_name: br.gear_name,
          bit_rate: br.bit_rate,
          is_bytevc1: br.is_bytevc1,
          is_h265: br.is_h265,
          play_addr: {
            width: br.play_addr?.width,
            height: br.play_addr?.height,
            data_size: br.play_addr?.data_size,
            url_list: br.play_addr?.url_list || [],
          },
        })),
      },
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const request = event.data;
    if (request?.source !== 'douyin-dl-bridge' || request.type !== 'DOUYIN_COLLECTION_FETCH') return;
    if (typeof request.requestId !== 'string' || request.requestId.length > 100) return;

    (async () => {
      const cursor = String(request.cursor);
      if (!/^\d{1,20}$/.test(cursor)) throw new Error('分页游标无效');
      const isFolders = request.kind === 'folders';
      if (!isFolders && request.kind !== 'videos') throw new Error('请求类型无效');
      const params = new URLSearchParams({
        aid: '6383', device_platform: 'webapp', cursor, count: '10',
      });
      if (!isFolders) {
        if (!/^\d{10,20}$/.test(String(request.folderId))) throw new Error('收藏夹 ID 无效');
        params.set('collects_id', String(request.folderId));
      }
      const path = isFolders ? '/aweme/v1/web/collects/list/' : '/aweme/v1/web/collects/video/list/';
      const response = await window.fetch(`${path}?${params}`, { credentials: 'include' });
      if (!response.ok) throw new Error(`抖音接口 HTTP ${response.status}`);
      const json = await response.json();
      if (json.status_code === 8) {
        return { loginRequired: true, error: '抖音帐号未登录，请先登录后重试' };
      }
      if (json.status_code !== 0) {
        throw new Error(json.status_msg || `抖音接口返回 ${json.status_code}`);
      }
      const list = isFolders ? json.collects_list : json.aweme_list;
      if (list != null && !Array.isArray(list)) throw new Error('抖音接口列表格式不正确');
      return {
        items: isFolders
          ? (list || []).map((folder) => ({
            id: String(folder.collects_id_str || ''),
            name: folder.collects_name || '',
            count: Number(folder.total_number) || 0,
          }))
          : (list || []).map(compactVideo),
        cursor: json.cursor,
        has_more: Boolean(json.has_more),
        total_number: Number(json.total_number),
      };
    })().then((data) => {
      window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_COLLECTION_RESULT', requestId: request.requestId, data }, '*');
    }).catch((error) => {
      window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_COLLECTION_RESULT', requestId: request.requestId, error: error.message || String(error) }, '*');
    });
  });
})();
