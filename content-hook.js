// 运行在抖音页面的主世界（MAIN world）。安全 SDK 会为页面内的 window.fetch
// 自动添加当前会话所需的动态签名，因此由这里代替扩展后台发起只读接口请求，
// 再把结果通过 postMessage 交给隔离世界的 content-bridge.js 转发给后台。
(() => {
  const MARK = '__DOUYIN_DL_HOOKED__';
  if (window[MARK]) return;
  window[MARK] = true;

  const DETAIL_PATH = '/aweme/v1/web/aweme/detail/';
  const COLLECTS_PATH = '/aweme/v1/web/collects/list/';
  const COLLECTS_VIDEO_PATH = '/aweme/v1/web/collects/video/list/';

  function pickDetail(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.aweme_detail && json.aweme_detail.aweme_id) return json.aweme_detail;
    if (Array.isArray(json.item_list) && json.item_list[0]) return json.item_list[0];
    return null;
  }

  function failIfNotOk(json) {
    if (json.status_code === 8) {
      return { loginRequired: true, error: '抖音帐号未登录，请先登录后重试' };
    }
    if (json.status_code !== 0) {
      throw new Error(json.status_msg || `抖音接口返回 ${json.status_code}`);
    }
    return null;
  }

  async function fetchSignedJson(path, params) {
    let response;
    try {
      response = await window.fetch(`${path}?${params}`, { credentials: 'include' });
    } catch (error) {
      const failure = new Error('抖音页面请求失败，请稍后重试');
      failure.retryable = true;
      throw failure;
    }
    if (!response.ok) {
      const failure = new Error(`抖音接口 HTTP ${response.status}`);
      failure.retryable = response.status === 403 || response.status === 429 || response.status >= 500;
      throw failure;
    }
    try {
      return await response.json();
    } catch (error) {
      const failure = new Error('抖音页面尚未就绪，请稍后重试');
      failure.retryable = true;
      throw failure;
    }
  }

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

  async function fetchCollections(request) {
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
    const path = isFolders ? COLLECTS_PATH : COLLECTS_VIDEO_PATH;
    const json = await fetchSignedJson(path, params);
    const needLogin = failIfNotOk(json);
    if (needLogin) return needLogin;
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
  }

  async function fetchDetail(awemeId) {
    if (!/^\d{1,20}$/.test(awemeId)) throw new Error('作品 ID 无效');

    // 只读收藏夹接口用于确认登录态；与详情请求并行发出，不影响解析速度。
    const probeParams = new URLSearchParams({
      aid: '6383', device_platform: 'webapp', cursor: '0', count: '10',
    });
    const params = new URLSearchParams({
      aweme_id: awemeId, aid: '6383', device_platform: 'webapp',
    });
    const probePromise = fetchSignedJson(COLLECTS_PATH, probeParams);
    const detailPromise = fetchSignedJson(DETAIL_PATH, params);
    detailPromise.catch(() => {});

    const probeJson = await probePromise;
    const needLogin = failIfNotOk(probeJson);
    if (needLogin) return needLogin;

    const json = await detailPromise;
    const detailLogin = failIfNotOk(json);
    if (detailLogin) return detailLogin;
    const detail = pickDetail(json);
    if (!detail) throw new Error('作品不存在、已删除或暂时无法访问');
    return { detail };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const request = event.data;
    if (request?.source !== 'douyin-dl-bridge') return;
    if (typeof request.requestId !== 'string' || request.requestId.length > 100) return;

    if (request.type === 'DOUYIN_DETAIL_FETCH') {
      fetchDetail(String(request.awemeId))
        .then((data) => {
          window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_DETAIL_RESULT', requestId: request.requestId, data }, '*');
        })
        .catch((error) => {
          window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_DETAIL_RESULT', requestId: request.requestId, error: error.message || String(error), retryable: Boolean(error.retryable) }, '*');
        });
      return;
    }

    if (request.type !== 'DOUYIN_COLLECTION_FETCH') return;

    fetchCollections(request)
      .then((data) => {
        window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_COLLECTION_RESULT', requestId: request.requestId, data }, '*');
      })
      .catch((error) => {
        window.postMessage({ source: 'douyin-dl-hook', type: 'DOUYIN_COLLECTION_RESULT', requestId: request.requestId, error: error.message || String(error), retryable: Boolean(error.retryable) }, '*');
      });
  });
})();
