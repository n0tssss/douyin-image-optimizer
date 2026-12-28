// ==UserScript==
// @name         抖音创作者中心 · 多图发布流畅优化与数量解除
// @namespace    local.douyin.image-optimizer
// @version      0.0.1
// @description  解除 PC 图文发布页前端 35 张图片上限，并优化多图预览：本地选图不再生成整图 base64，远程预览按需加载并复用小型缩略图，不改变上传、排序、裁剪与发布逻辑。
// @author       N0ts <1656071287@qq.com>
// @match        https://creator.douyin.com/creator-micro/content/post/image*
// @run-at       document-start
// @grant        none
// @license      MIT
// ==/UserScript==

/*
 * 免责声明
 * 本脚本仅供交流学习使用，请勿用于商业用途或任何违法违规用途。
 * 本脚本是非官方工具，与抖音 / 字节跳动没有任何关联。
 * 主要用途：缓解图文发布页多图卡顿；解除 PC 前端 35 张上传限制，让 PC 端数量体验与手机端对齐。
 * 解除的是网页前端限制，不代表服务端没有上限，也不保证一定可以成功发布。
 * 使用本脚本产生的一切后果由使用者自行承担；请遵守平台规则，建议先使用测试账号验证。
 */

(function () {
  'use strict';

  const W = window;
  const CURRENT_VERSION = '0.0.1';
  const EXISTING_FLAG = W.__DY_IMG_OPT__;
  if (EXISTING_FLAG && EXISTING_FLAG.version === CURRENT_VERSION) return;

  // ---------------------------------------------------------------------------
  // 可调参数
  // ---------------------------------------------------------------------------
  const MAX_PARALLEL = 3;                 // 同时处理的图片数，避免解码/下载瞬时打满
  const MAX_WIDTH_CSS = 280;              // 预览最多按 280 CSS px 宽生成缩略图
  const MAX_HEIGHT_CSS = 580;             // 预览最多按 580 CSS px 高生成缩略图
  const MAX_DPR = 2;                      // 缩略图清晰度上限（Retina 2x）
  const WEBP_QUALITY = 0.84;
  const MIN_LOCAL_BYTES = 300 * 1024;     // 本地预览文件小于 300KB 时不处理
  const COMPACT_MAX_WIDTH = 360;          // 渲染宽度 <= 360 且高度 <= 600 才视为小预览
  const COMPACT_MAX_HEIGHT = 600;
  const SCAN_INTERVAL = 180;
  const CAROUSEL_PREFETCH_X = 900;        // 右侧轮播预加载前方约 3-4 张
  const GRID_PREFETCH_Y = 40;             // 缩略图网格只多预取紧邻的一小条，不提前拉远处整行

  const FLAG = EXISTING_FLAG || (W.__DY_IMG_OPT__ = {
    version: CURRENT_VERSION,
    stats: {}
  });
  FLAG.version = CURRENT_VERSION;
  const DEFAULT_STATS = {
    imageLimitHooked: false,
    imageLimitOriginal: 35,
    imageLimitLiftedTo: 1000000,
    localPreviewReplaced: 0,
    localPreviewFallback: 0,
    remoteSeen: 0,
    uniqueKeys: 0,
    thumbReady: 0,
    thumbFailed: 0,
    placeholdersApplied: 0,
    thumbsApplied: 0,
    localThumbReused: 0,
    largeRestored: 0
  };
  FLAG.stats = FLAG.stats || {};
  Object.keys(DEFAULT_STATS).forEach(function (key) {
    if (typeof FLAG.stats[key] === 'undefined') FLAG.stats[key] = DEFAULT_STATS[key];
  });

  // ---------------------------------------------------------------------------
  // 解除前端 35 张上限
  //
  // 页面常量模块 523934 用 webpack getter 导出 wH（图片数量上限，原值为 35），
  // 选图校验器、继续添加按钮、重新上传、编辑图片页都读取这个导出值。
  // 这里在页面模块定义导出属性时包一层 getter：当某个 wH getter 返回 35 时，
  // 改为返回 1,000,000。只影响这一个数值，不改动标题 20 字、描述 1000 字等其他常量。
  // ---------------------------------------------------------------------------
  (function liftImageCountLimit() {
    const NATIVE_DEFINE_PROPERTY = Object.defineProperty;
    const LIFTED_LIMIT = FLAG.stats.imageLimitLiftedTo;
    Object.defineProperty = function (target, prop, descriptor) {
      try {
        if (prop === 'wH' && descriptor && typeof descriptor === 'object' && typeof descriptor.get === 'function') {
          const originalGet = descriptor.get;
          descriptor.get = function () {
            const value = originalGet.apply(this, arguments);
            if (value === 35) {
              FLAG.stats.imageLimitHooked = true;
              return LIFTED_LIMIT;
            }
            return value;
          };
        }
      } catch (e) { /* 不能改写时保持原样，绝不影响页面模块加载 */ }
      return NATIVE_DEFINE_PROPERTY(target, prop, descriptor);
    };
  })();

  const PLACEHOLDER =
    'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

  // 只匹配发布草稿里通过 creator get/url 换到的原图域名与路径
  const REMOTE_RE = /^https?:\/\/[a-z0-9.-]*creator-media-private\.douyin\.com\/[^?#]+~tplv-[^?#]+/i;

  const dprCap = () => Math.max(1, Math.min(W.devicePixelRatio || 1, MAX_DPR));
  const maxTarget = () => ({
    w: Math.max(64, Math.round(MAX_WIDTH_CSS * dprCap())),
    h: Math.max(64, Math.round(MAX_HEIGHT_CSS * dprCap()))
  });

  // ---------------------------------------------------------------------------
  // 公共：从原图直接生成一个很小的 WebP Blob
  // ---------------------------------------------------------------------------
  async function readDimensions(blob) {
    // 常见照片格式先读文件头，避免为了知道宽高而整张解码 2400 万像素原图
    const sliceLen = Math.min(blob.size, 1024 * 1024);
    const buf = await blob.slice(0, sliceLen).arrayBuffer();
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);

    // PNG
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
    }

    // JPEG: walk segments to SOF0/SOF1/SOF2...
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let off = 2;
      while (off + 9 < bytes.length) {
        if (bytes[off] !== 0xff) { off++; continue; }
        let marker = bytes[off + 1];
        while (marker === 0xff && off + 2 < bytes.length) { off++; marker = bytes[off + 1]; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
        if (marker === 0xd9 || marker === 0xda) break;
        if (off + 3 >= bytes.length) break;
        const segLen = view.getUint16(off + 2, false);
        if (segLen < 2) break;
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof && off + 8 < bytes.length) {
          return { width: view.getUint16(off + 7, false), height: view.getUint16(off + 5, false) };
        }
        off += 2 + segLen;
      }
    }

    // WebP (VP8X / VP8 / VP8L)
    if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      const four = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (four === 'VP8X') {
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return { width: w, height: h };
      }
      if (four === 'VP8 ' && bytes.length >= 30) {
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      }
      if (four === 'VP8L' && bytes.length >= 25) {
        const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
        const w = 1 + (((b1 & 0x3f) << 8) | b0);
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width: w, height: h };
      }
    }

    return null;
  }

  async function makeCompactBlob(sourceBlob) {
    let size = null;
    try { size = await readDimensions(sourceBlob); } catch (e) { size = null; }
    let fullBitmap = null;

    if (!size || !size.width || !size.height) {
      // 少见格式兜底：只解码这一张，拿到尺寸后立刻释放
      fullBitmap = await createImageBitmap(sourceBlob);
      size = { width: fullBitmap.width, height: fullBitmap.height };
    }

    const max = maxTarget();
    const scale = Math.min(max.w / size.width, max.h / size.height, 1);
    const tw = Math.max(1, Math.round(size.width * scale));
    const th = Math.max(1, Math.round(size.height * scale));

    let bitmap = null;
    try {
      if (fullBitmap) {
        bitmap = fullBitmap;
        fullBitmap = null;
      } else if (scale < 0.999) {
        // 关键：直接让浏览器解码成目标尺寸，避免常驻 4000x6000 的位图
        bitmap = await createImageBitmap(sourceBlob, {
          resizeWidth: tw,
          resizeHeight: th,
          resizeQuality: 'high'
        });
      } else {
        bitmap = await createImageBitmap(sourceBlob);
      }

      const canvas = new OffscreenCanvas(tw, th);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no-2d-context');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, tw, th);
      bitmap.close();
      bitmap = null;

      let out = null;
      try {
        out = await canvas.convertToBlob({ type: 'image/webp', quality: WEBP_QUALITY });
      } catch (e) {
        out = null;
      }
      if (!out || !out.size) {
        out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.86 });
      }
      if (!out || !out.size) throw new Error('empty-thumbnail');
      return { blob: out, width: tw, height: th, sourceWidth: size.width, sourceHeight: size.height };
    } finally {
      if (bitmap) { try { bitmap.close(); } catch (e) {} }
      if (fullBitmap) { try { fullBitmap.close(); } catch (e) {} }
    }
  }

  // ---------------------------------------------------------------------------
  // 拦截一：本地选图预览（mF 的 FileReader 预览）
  //
  // 页面组件 231 里的本地缩略图组件会调用 9927 chunk 的 mF(file)：
  //     const r = new FileReader(); r.readAsDataURL(file); r.onload = () => resolve(r.result)
  // 然后只把结果作为缩略图 <img src>。上传用的是原始 File，与此无关。
  //
  // 这里只在“调用来自 9927 chunk 且 onload 只是取结果的预览 helper”时，把读取对象
  // 换成小的 WebP Blob；上传、裁剪、测量、接口需要的 base64 全部继续走原生逻辑。
  // ---------------------------------------------------------------------------
  const nativeReadAsDataURL = FileReader.prototype.readAsDataURL;
  const PREVIEW_CALLER_RE = /\/9927\.[0-9a-f]+\.js(?::\d+:\d+)?/i;
  const NON_PREVIEW_HANDLER_RE = /canvas|getContext|drawImage|toBlob|toDataURL|naturalWidth|naturalHeight|atob|btoa|split\(|arrayBuffer|upload|XMLHttp|fetch|base64|\.blob\(/i;
  const MAX_LOCAL_PARALLEL = 2;
  const localQueue = [];
  let localRunning = 0;

  function pumpLocalQueue() {
    while (localRunning < MAX_LOCAL_PARALLEL && localQueue.length) {
      const job = localQueue.shift();
      if (job.reader.readyState !== 0) continue;
      localRunning++;
      (function (job) {
        makeCompactBlob(job.file).then(function (compact) {
          if (job.reader.readyState === 0) {
            FLAG.stats.localPreviewReplaced++;
            nativeReadAsDataURL.call(job.reader, compact.blob);
          }
        }).catch(function () {
          FLAG.stats.localPreviewFallback++;
          if (job.reader.readyState === 0) nativeReadAsDataURL.call(job.reader, job.file);
        }).finally(function () {
          localRunning--;
          pumpLocalQueue();
        });
      })(job);
    }
  }

  FileReader.prototype.readAsDataURL = function (blob) {
    let isPreviewCall = false;
    try {
      if (blob instanceof File && blob.size >= MIN_LOCAL_BYTES &&
          (/^image\/(jpeg|jpg|png|webp|avif|heic|heif|bmp|gif)/i.test(blob.type || '') ||
           (!blob.type && /\.(jpe?g|png|webp|avif|heic|heif|bmp|gif)$/i.test(blob.name || '')))) {
        const stack = String(new Error().stack || '');
        isPreviewCall = PREVIEW_CALLER_RE.test(stack);
      }
    } catch (e) { isPreviewCall = false; }

    if (!isPreviewCall) return nativeReadAsDataURL.call(this, blob);

    const reader = this;
    // 页面代码先 readAsDataURL 再挂 onload，因此放到微任务里等处理器挂好再确认
    queueMicrotask(function () {
      if (reader.readyState !== 0) return;

      const h1 = String(reader.onload || '');
      const h2 = String(reader.onloadend || '');
      if (!h1 || /console|debugger/i.test(h1)) {
        nativeReadAsDataURL.call(reader, blob);
        return;
      }
      if (NON_PREVIEW_HANDLER_RE.test(h1) || (h2 && NON_PREVIEW_HANDLER_RE.test(h2))) {
        nativeReadAsDataURL.call(reader, blob);
        return;
      }

      // 只生成小图；生成期间不再读原文件。排队执行，多选时也不瞬间打满解码器
      localQueue.push({ file: blob, reader: reader });
      pumpLocalQueue();
    });
  };

  // ---------------------------------------------------------------------------
  // 拦截二：远程预览图
  // ---------------------------------------------------------------------------
  const entries = new Map();        // key -> { status, priority, blobUrl, waiters }
  const imgRecords = new WeakMap(); // img -> record
  const tracked = new Set();        // 所有被接管的 <img>
  const tileThumbs = [];            // 缩略图网格的本地小预览，按 DOM 顺序暂存
  let pending = [];
  let running = 0;

  function remoteKey(url) {
    try {
      const u = new URL(url, location.href);
      return u.pathname.split('~')[0];
    } catch (e) { return url.split('~')[0]; }
  }

  function applySrc(img, rec, value) {
    rec.applied = value;
    if (value === PLACEHOLDER) {
      if (img.hasAttribute('srcset')) img.removeAttribute('srcset');
      img.setAttribute('src', value);
      FLAG.stats.placeholdersApplied++;
    } else {
      img.setAttribute('src', value);
      FLAG.stats.thumbsApplied++;
    }
  }

  function restoreOriginal(img, rec) {
    rec.mode = 'bypass';
    rec.applied = rec.originalUrl;
    img.setAttribute('src', rec.originalUrl);
    FLAG.stats.largeRestored++;
  }

  function getEntry(key, url) {
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        key: key,
        status: 'queued',
        priority: 9,
        latestUrl: url,
        blobUrl: '',
        waiters: new Set(),
        error: ''
      };
      entries.set(key, entry);
      FLAG.stats.uniqueKeys++;
    } else if (url) {
      entry.latestUrl = url;
    }
    return entry;
  }

  // ---------------------------------------------------------------------------
  // 本地选图 -> 上传完成后：把同一张图之前生成的小缩略图直接交给远程预览复用，
  // 不必为了重新显示缩略图再下载、解码一次整张原图。
  // ---------------------------------------------------------------------------
  function getGridTiles() {
    return Array.from(document.querySelectorAll('[draggable="true"]')).filter(function (root) {
      return !!root.querySelector('img');
    });
  }

  function syncTileThumbs() {
    const roots = getGridTiles();
    for (let i = 0; i < roots.length; i++) {
      const img = roots[i].querySelector('img');
      const src = img.getAttribute('src') || '';
      const rec = imgRecords.get(img);
      // 只记录非远程预览的本地小图（我们拦截后的预览 data URL），大图不记
      if (!rec && src.indexOf('data:image/') === 0 && src !== PLACEHOLDER && src.length < 600000) {
        tileThumbs[i] = src;
      } else {
        tileThumbs[i] = null;
      }
    }
    tileThumbs.length = roots.length;
  }

  function seedFromLocalTile(img, entry) {
    if (entry.status !== 'queued' || entry.localReuse) return;
    const root = img.closest ? img.closest('[draggable="true"]') : null;
    if (!root) return;
    const roots = getGridTiles();
    const idx = roots.indexOf(root);
    if (idx < 0) return;
    const dataUrl = tileThumbs[idx];
    if (!dataUrl || dataUrl.indexOf('data:image/') !== 0) return;
    entry.status = 'ready';
    entry.blobUrl = dataUrl;
    entry.localReuse = true;
    tileThumbs[idx] = null;
    FLAG.stats.localThumbReused++;
  }

  function pump() {
    while (running < MAX_PARALLEL) {
      let best = null;
      let bestIndex = -1;
      for (let i = 0; i < pending.length; i++) {
        const e = pending[i];
        if (e.status !== 'queued') continue;
        if (!best || e.priority < best.priority) { best = e; bestIndex = i; }
      }
      if (!best) break;
      pending.splice(bestIndex, 1);
      rawProcess(best);
    }
  }

  function rawProcess(entry) {
    entry.status = 'loading';
    running++;
    (async function () {
      try {
        const resp = await fetch(entry.latestUrl, { credentials: 'include', cache: 'force-cache' });
        if (!resp.ok) throw new Error('http-' + resp.status);
        const originalBlob = await resp.blob();
        if (!originalBlob.size) throw new Error('empty-source');
        const compact = await makeCompactBlob(originalBlob);
        // originalBlob 从这里离开作用域，不保留引用
        entry.blobBlob = compact.blob;
        entry.blobUrl = URL.createObjectURL(compact.blob);
        entry.width = compact.width;
        entry.height = compact.height;
        entry.status = 'ready';
        FLAG.stats.thumbReady++;
      } catch (err) {
        entry.status = 'error';
        entry.error = String((err && err.message) || err);
        FLAG.stats.thumbFailed++;
      } finally {
        running--;
        applyEntry(entry);
        pump();
      }
    })();
  }

  function applyEntry(entry) {
    if (entry.status !== 'ready') {
      // 失败时绝不破坏显示：可见的预览恢复原图
      entry.waiters.forEach(function (img) {
        const rec = imgRecords.get(img);
        if (rec && rec.key === entry.key && rec.mode === 'compact' && img.isConnected) restoreOriginal(img, rec);
      });
      return;
    }
    entry.waiters.forEach(function (img) {
      const rec = imgRecords.get(img);
      if (rec && rec.key === entry.key && rec.mode === 'compact' && rec.requested && img.isConnected) {
        applySrc(img, rec, entry.blobUrl);
      }
    });
  }

  function requestLoad(rec, priority) {
    const entry = getEntry(rec.key, rec.originalUrl);
    rec.requested = true;
    entry.waiters.add(rec.img);
    if (entry.status === 'ready') {
      applySrc(rec.img, rec, entry.blobUrl);
    } else if (entry.status === 'error') {
      restoreOriginal(rec.img, rec);
    } else {
      if (priority < entry.priority) entry.priority = priority;
      if (entry.status === 'queued' && pending.indexOf(entry) === -1) pending.push(entry);
      // 已经是 loading 的 entry 不重复入队；并发上限固定，等待即可
      pump();
    }
  }

  // 计算元素真正被“滚动容器 / overflow hidden 祖先 + 视口”裁剪后的可见区域
  function clippedRect(el, cache) {
    let left = 0, top = 0, right = W.innerWidth, bottom = W.innerHeight;
    let p = el.parentElement;
    while (p && p !== document.documentElement) {
      let info = cache ? cache.get(p) : null;
      if (!info) {
        const cs = getComputedStyle(p);
        const hiddenX = cs.overflowX !== 'visible';
        const hiddenY = cs.overflowY !== 'visible';
        if (hiddenX || hiddenY) {
          const r = p.getBoundingClientRect();
          info = { hiddenX: hiddenX, hiddenY: hiddenY, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        } else {
          info = { hiddenX: false, hiddenY: false };
        }
        if (cache) cache.set(p, info);
      }
      if (info.hiddenX) { if (info.left > left) left = info.left; if (info.right < right) right = info.right; }
      if (info.hiddenY) { if (info.top > top) top = info.top; if (info.bottom < bottom) bottom = info.bottom; }
      p = p.parentElement;
    }
    return { left: left, top: top, right: right, bottom: bottom };
  }

  function scan() {
    const vw = W.innerWidth, vh = W.innerHeight;
    const clipCache = new Map();
    tracked.forEach(function (img) {
      if (!img.isConnected) { tracked.delete(img); return; }
      const rec = imgRecords.get(img);
      if (!rec || rec.mode === 'bypass') return;
      if (rec.requested && rec.mode === 'compact') return;

      const r = img.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;

      // 大图（全屏预览、裁剪编辑器等原始大画面）不降质：恢复原 URL
      if (r.width > COMPACT_MAX_WIDTH || r.height > COMPACT_MAX_HEIGHT) {
        restoreOriginal(img, rec);
        return;
      }

      if (rec.mode !== 'compact') rec.mode = 'compact';
      if (rec.applied !== PLACEHOLDER && rec.applied !== (img.getAttribute('src') || '')) {
        // React 在中间又把 src 改回原图，先压回占位
        applySrc(img, rec, PLACEHOLDER);
      }

      const clip = clippedRect(img, clipCache);
      const visible = r.right > clip.left && r.left < clip.right && r.bottom > clip.top && r.top < clip.bottom;
      if (visible) { requestLoad(rec, 0); return; }

      const isCarousel = !!(img.closest && img.closest('.ant-carousel, .slick-slider'));
      const mx = isCarousel ? CAROUSEL_PREFETCH_X : 0;
      const my = isCarousel ? 0 : GRID_PREFETCH_Y;
      const near = r.right > clip.left - mx && r.left < clip.right + mx &&
                   r.bottom > clip.top - my && r.top < clip.bottom + my;
      if (near) requestLoad(rec, isCarousel ? 1 : 2);
    });
  }

  function installRemote(img, url) {
    const key = remoteKey(url);
    let rec = imgRecords.get(img);

    if (rec && rec.originalUrl === url) {
      if (rec.mode === 'bypass') return;
      // React 重复写入同一个原 URL：压回占位或已生成的缩略图
      const entry = entries.get(rec.key);
      if (rec.requested && entry && entry.status === 'ready') applySrc(img, rec, entry.blobUrl);
      else if (img.getAttribute('src') !== PLACEHOLDER) applySrc(img, rec, PLACEHOLDER);
      return;
    }

    if (rec && rec.entry) rec.entry.waiters.delete(img);

    rec = {
      img: img,
      key: key,
      originalUrl: url,
      applied: PLACEHOLDER,
      mode: 'pending',
      requested: false,
      entry: null
    };
    imgRecords.set(img, rec);
    tracked.add(img);
    FLAG.stats.remoteSeen++;

    const entry = getEntry(key, url);
    seedFromLocalTile(img, entry);
    rec.entry = entry;
    applySrc(img, rec, PLACEHOLDER);
    scheduleScanSoon();
  }

  function checkImg(img) {
    if (!img || img.tagName !== 'IMG') return;
    const raw = img.getAttribute('src') || '';
    if (!REMOTE_RE.test(raw)) return;
    const rec = imgRecords.get(img);
    if (rec && rec.mode === 'bypass' && rec.originalUrl === raw) return;
    installRemote(img, raw);
  }

  let scanTimer = 0;
  function scheduleScanSoon() {
    if (scanTimer) return;
    scanTimer = setTimeout(function () { scanTimer = 0; scan(); }, 30);
  }

  // 监听 DOM：React 插入/更新图片、轮播切换、虚拟列表复用都会经过这里
  const mo = new MutationObserver(function (mutations) {
    let needScan = false;
    for (const m of mutations) {
      if (m.type === 'attributes') {
        if (m.target && m.target.tagName === 'IMG') {
          const rec = imgRecords.get(m.target);
          const val = m.target.getAttribute('src') || '';
          if (rec && val === rec.applied) continue;
          if (REMOTE_RE.test(val)) { checkImg(m.target); needScan = true; }
        }
        continue;
      }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'IMG') { checkImg(n); needScan = true; }
        else if (n.querySelectorAll) {
          const list = n.querySelectorAll('img');
          for (let i = 0; i < list.length; i++) checkImg(list[i]);
          if (list.length) needScan = true;
        }
      }
    }
    if (needScan) scheduleScanSoon();
    syncTileThumbs();
  });
  mo.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'srcset']
  });

  // 首次已有 DOM 图片
  syncTileThumbs();
  Array.from(document.querySelectorAll('img')).forEach(checkImg);
  syncTileThumbs();

  // 定时检查可见区域 + 轮播位置变化（轮播靠 transform 移动，不触发 scroll）
  setInterval(scan, SCAN_INTERVAL);
  W.addEventListener('scroll', scheduleScanSoon, true);
  W.addEventListener('resize', scheduleScanSoon, { passive: true });
  W.addEventListener('transitionend', scheduleScanSoon, true);

  // 调试 / 验收接口
  FLAG.scanNow = scan;
  FLAG.getEntries = function () {
    const out = [];
    entries.forEach(function (e) {
      out.push({ key: e.key, status: e.status, error: e.error, width: e.width, height: e.height, waiters: e.waiters.size });
    });
    return out;
  };
  FLAG.getTracked = function () {
    let compact = 0, bypass = 0, pendingMode = 0, requested = 0;
    tracked.forEach(function (img) {
      const rec = imgRecords.get(img);
      if (!rec) return;
      if (rec.mode === 'compact') compact++;
      else if (rec.mode === 'bypass') bypass++;
      else pendingMode++;
      if (rec.requested) requested++;
    });
    return { total: tracked.size, compact: compact, bypass: bypass, pendingMode: pendingMode, requested: requested };
  };
})();
