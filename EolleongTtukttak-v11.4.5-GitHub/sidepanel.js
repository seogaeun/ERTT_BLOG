const $ = id => document.getElementById(id);
const DB_NAME = 'jjalckak-local-v2';
const STORE = 'images';
let dbPromise;
let allRecords = [];
let currentContext = '';
let currentToken = '';
let activeSource = 'google';
let googleTimer;
let googleTabId = null;
let searchRequestId = 0;
let googleSearchQueue = Promise.resolve();
let lastAutoSearchToken = '';
let toastTimer;
let memeStyle = '';
const copiedIds = new Set();
const objectUrls = new Map();
const previewUrls = new Map();
const previewPromises = new Map();

function db() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}
async function putRecord(record) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(record);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
async function getRecords() {
  const database = await db();
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function deleteRecords(ids) {
  if (!ids.length) return;
  const database = await db();
  await new Promise((resolve, reject) => {
    const tx = database.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    ids.forEach(id => store.delete(id));
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  ids.forEach(id => {
    const url = objectUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    objectUrls.delete(id);
  });
}
async function undoLatestBatch(kind) {
  const records = allRecords.filter(x => x.kind === kind);
  if (!records.length) { showToast('되돌릴 항목이 없습니다.'); return; }
  const latest = records.reduce((a,b) => (b.createdAt || 0) > (a.createdAt || 0) ? b : a);
  let batch = latest.batchId
    ? records.filter(x => x.batchId === latest.batchId)
    : kind === 'meme'
      ? records.filter(x => x.sourceUrl === latest.sourceUrl && Math.abs((x.createdAt||0)-(latest.createdAt||0)) < 120000)
      : records.filter(x => x.relativePath?.split('/')[0] === latest.relativePath?.split('/')[0] && Math.abs((x.createdAt||0)-(latest.createdAt||0)) < 600000);
  if (!batch.length) batch = [latest];
  await deleteRecords(batch.map(x => x.id));
  await reloadRecords();
  showToast(`${kind === 'meme' ? '최근 링크 수집' : '최근 사진 폴더'} ${batch.length}개 항목을 되돌렸습니다.`);
}

function imageUrl(record) {
  if (record.blob) {
    if (!objectUrls.has(record.id)) objectUrls.set(record.id, URL.createObjectURL(record.blob));
    return objectUrls.get(record.id);
  }
  return record.remoteUrl || '';
}
function showToast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2600);
}
function stableHash(value) {
  let hash = 2166136261;
  for (let i = 0; i < String(value).length; i++) { hash ^= String(value).charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(16);
}
function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
async function waitForTab(tabId, timeout = 18000, expectedUrl = '') {
  const tab = await chrome.tabs.get(tabId);
  const matchesExpected = currentUrl => {
    if (!expectedUrl) return true;
    try { return new URL(currentUrl).searchParams.get('q') === new URL(expectedUrl).searchParams.get('q'); }
    catch (_) { return currentUrl === expectedUrl; }
  };
  if (tab.status === 'complete' && matchesExpected(tab.url || '')) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); reject(new Error('페이지 로딩 시간이 초과됐습니다.')); }, timeout);
    function listener(id, info, updatedTab) {
      if (id !== tabId || info.status !== 'complete') return;
      const url = updatedTab?.url || '';
      if (!matchesExpected(url)) return;
      clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}
async function messageTab(tabId, type) {
  await new Promise(resolve => setTimeout(resolve, 250));
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, tabId }, response => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });
}
async function fetchImage(url) {
  const response = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
  if (!response.ok) throw new Error(`이미지 다운로드 실패 (${response.status})`);
  const blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error('이미지 파일이 아닙니다.');
  return blob;
}
function niceFileName(url, index, prefix) {
  let ext = 'jpg';
  try { const path = new URL(url).pathname; const match = path.match(/\.(jpe?g|png|webp|gif)(?:$|\?)/i); if (match) ext = match[1].replace('jpeg','jpg'); } catch (_) {}
  return `${prefix}-${String(index + 1).padStart(2, '0')}.${ext}`;
}
async function collectInstagram() {
  const input = $('instagramUrl').value.trim();
  if (!/^https?:\/\/(www\.)?instagram\.com\/(p|reel|tv)\//i.test(input)) {
    $('uploadStatus').textContent = '인스타그램 게시물 또는 릴스 링크를 입력해 주세요.'; return;
  }
  $('collectBtn').disabled = true;
  $('uploadStatus').textContent = '인스타그램 게시물을 열고 이미지 슬라이드를 확인하고 있어요…';
  let tab;
  try {
    tab = await chrome.tabs.create({ url: input, active: false });
    await waitForTab(tab.id);
    const result = await messageTab(tab.id, 'SCAN_INSTAGRAM');
    if (!result?.ok || !result.images?.length) throw new Error(result?.error || '이미지를 가져오지 못했습니다.');
    const images = result.images.slice(0, 20);
    let saved = 0;
    const batchId = crypto.randomUUID();
    for (let i = 0; i < images.length; i++) {
      const item = images[i];
      try {
        const blob = await fetchImage(item.url);
        await putRecord({
          id: crypto.randomUUID(), batchId, kind: 'meme', name: niceFileName(item.url, i, 'instagram-meme'),
          blob, mime: blob.type, sourceUrl: input, remoteUrl: '', title: item.alt || `인스타그램 짤 ${i + 1}`,
          createdAt: Date.now(), date: new Date().toISOString().slice(0,10), place: 'Instagram', time: ''
        });
        saved++;
      } catch (error) {
        console.warn('image save failed', item.url, error);
      }
      $('uploadStatus').textContent = `이미지 저장 중… ${i + 1}/${images.length}`;
    }
    await reloadRecords();
    $('uploadStatus').textContent = `${saved}장 저장 완료 · 슬라이드 ${result.slidesScanned || images.length}개 확인`;
    showToast(`${saved}장의 짤을 로컬 보관함에 저장했습니다.`);
  } catch (error) {
    $('uploadStatus').textContent = `수집 실패: ${error.message} 로그인/공개 게시물인지 확인해 주세요.`;
  } finally {
    if (tab?.id) chrome.tabs.remove(tab.id).catch(() => {});
    $('collectBtn').disabled = false;
  }
}

function folderPlace(file) {
  const parts = (file.webkitRelativePath || '').split('/').filter(Boolean);
  return parts.length > 2 ? parts[1] : '장소 정보 없음';
}
async function readExif(file) {
  // Read common JPEG EXIF fields (capture date and GPS). Unsupported formats fall back gracefully.
  if (!/^image\/jpeg$/i.test(file.type) && !/\.jpe?g$/i.test(file.name)) return {};
  try {
    const buffer = await file.arrayBuffer();
    const view = new DataView(buffer);
    if (view.getUint16(0) !== 0xFFD8) return {};
    let offset = 2, tiff = -1;
    while (offset + 4 < view.byteLength) {
      if (view.getUint8(offset) !== 0xFF) break;
      const marker = view.getUint8(offset + 1);
      const length = view.getUint16(offset + 2);
      if (marker === 0xE1 && view.getUint32(offset + 4) === 0x45786966) { tiff = offset + 10; break; }
      offset += 2 + length;
    }
    if (tiff < 0) return {};
    const little = view.getUint16(tiff) === 0x4949;
    const u16 = o => view.getUint16(o, little);
    const u32 = o => view.getUint32(o, little);
    const ascii = (o, n) => { let s=''; for(let i=0;i<n;i++){const c=view.getUint8(o+i);if(!c)break;s+=String.fromCharCode(c);} return s; };
    const valueOffset = (entry, type, count) => {
      if (type === 2 && count <= 4) return entry + 8;
      return tiff + u32(entry + 8);
    };
    function entries(ifd) {
      const count = u16(ifd), out = new Map();
      for (let i=0;i<count;i++) { const e=ifd+2+i*12; if(e+12>view.byteLength) break; out.set(u16(e), { e, type:u16(e+2), count:u32(e+4) }); }
      return out;
    }
    const root = entries(tiff + u32(tiff + 4));
    let date = '';
    const exifPtr = root.get(0x8769);
    if (exifPtr) {
      const exif = entries(tiff + u32(exifPtr.e + 8));
      const dateTag = exif.get(0x9003) || exif.get(0x9004);
      if (dateTag) date = ascii(valueOffset(dateTag.e, dateTag.type, dateTag.count), Math.min(dateTag.count, 32));
    }
    if (!date && root.has(0x0132)) { const tag=root.get(0x0132); date=ascii(valueOffset(tag.e,tag.type,tag.count),Math.min(tag.count,32)); }
    let lat = null, lon = null;
    const gpsPtr = root.get(0x8825);
    if (gpsPtr) {
      const gps = entries(tiff + u32(gpsPtr.e + 8));
      const ref = tag => { const x=gps.get(tag); return x ? ascii(valueOffset(x.e,x.type,x.count),4).trim() : ''; };
      const rationals = tag => {
        const x=gps.get(tag); if(!x) return null; const base=tiff+u32(x.e+8); const values=[];
        for(let i=0;i<Math.min(x.count,3);i++){const n=u32(base+i*8),d=u32(base+i*8+4);values.push(d?n/d:0);} return values.length===3?values:null;
      };
      const toDecimal = (v, r) => v ? (v[0]+v[1]/60+v[2]/3600)*(r==='S'||r==='W'?-1:1) : null;
      lat=toDecimal(rationals(2),ref(1)); lon=toDecimal(rationals(4),ref(3));
    }
    let dateObj = null;
    const m = date.match(/(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (m) dateObj = new Date(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6]);
    return { date: dateObj && !Number.isNaN(dateObj.getTime()) ? dateObj.toISOString().slice(0,10) : '', time: dateObj && !Number.isNaN(dateObj.getTime()) ? dateObj.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false}) : '', gps: lat !== null && lon !== null ? `${lat.toFixed(4)}, ${lon.toFixed(4)}` : '' };
  } catch (_) { return {}; }
}


let heifReadyPromise = null;
async function ensureHeifDecoder() {
  if (heifReadyPromise) return heifReadyPromise;
  const factory = globalThis.libheif;
  if (typeof factory !== 'function') {
    throw new Error('vendor/libheif.js 초기화 함수가 로드되지 않았습니다.');
  }
  // The loaded script exports an Emscripten factory. The verified browser
  // console test confirms HeifDecoder is exposed by the resolved Module.
  heifReadyPromise = (async () => {
    const module = await factory();
    if (typeof module?.HeifDecoder !== 'function') {
      const apiNames = Object.keys(module || {}).filter(k => /heif|decoder/i.test(k)).slice(0, 20);
      throw new Error(`libheif 초기화 후 HeifDecoder가 없습니다. 반환된 API: ${apiNames.join(', ') || '없음'}`);
    }
    return module;
  })();
  try {
    return await heifReadyPromise;
  } catch (error) {
    heifReadyPromise = null;
    throw error;
  }
}

async function decodeHeicWithBundledCodec(file) {
  const libheif = await ensureHeifDecoder();
  const decoder = new libheif.HeifDecoder();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const images = decoder.decode(bytes);
  if (!images?.length) throw new Error('HEIC/HEIF 이미지 스트림을 찾지 못했습니다.');
  const image = images[0];
  const width = image.get_width(), height = image.get_height();
  if (!width || !height) throw new Error('HEIC 이미지 크기를 읽지 못했습니다.');
  // Decode HEIC only for display/copy. The original HEIC blob in IndexedDB
  // is never replaced or re-encoded.
  let canvas;
  if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(width, height);
  else { canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; }
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('HEIC 미리보기용 Canvas를 만들지 못했습니다.');
  const imageData = context.createImageData(width, height);
  await new Promise((resolve, reject) => {
    image.display(imageData, displayData => displayData ? resolve() : reject(new Error('HEIC 픽셀 디코딩 실패')));
  });
  context.putImageData(imageData, 0, 0);
  const blob = typeof canvas.convertToBlob === 'function'
    ? await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
    : await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('HEIC 미리보기 생성 실패')), 'image/jpeg', 0.9));
  if (!blob || blob.size < 100) throw new Error('HEIC 미리보기 결과가 비어 있습니다.');
  return { blob, width, height };
}

function looksLikeHeif(bytes) {
  // ISO-BMFF/HEIF files identify themselves with an ftyp box and brands such
  // as heic, heix, hevc, hevx, mif1 or msf1. Do not rely on extension/MIME only.
  if (bytes.length < 12 || String.fromCharCode(...bytes.slice(4, 8)) !== 'ftyp') return false;
  const brands = String.fromCharCode(...bytes.slice(8, Math.min(bytes.length, 40)));
  return /hei[cf]|hev[ctx]|mif1|msf1/i.test(brands);
}

async function decodeWithHtmlImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    if (typeof image.decode === 'function') await image.decode();
    else await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('브라우저 이미지 로더가 파일을 읽지 못했습니다.'));
    });
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('이미지 크기가 0입니다.');
    return { width: image.naturalWidth, height: image.naturalHeight, source: image, close() {} };
  } finally {
    // Keep the object URL alive until the image has decoded; the caller draws
    // synchronously before this function's returned object is consumed.
    // The source image itself remains decoded after URL revocation.
    URL.revokeObjectURL(url);
  }
}

async function decodeImageFile(file) {
  const head = new Uint8Array(await file.slice(0, 40).arrayBuffer());
  const isHeif = /\.(heic|heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type) || looksLikeHeif(head);
  if (isHeif) {
    const decoded = await decodeHeicWithBundledCodec(file);
    return { width: decoded.width, height: decoded.height, __normalizedBlob: decoded.blob };
  }
  try {
    return await createImageBitmap(file);
  } catch (bitmapError) {
    // createImageBitmap can fail on otherwise browser-displayable JPEGs
    // (e.g. certain iPhone color profiles/metadata). Retry via HTMLImageElement.
    try {
      return await decodeWithHtmlImage(file);
    } catch (imageError) {
      throw new Error(`일반 이미지 디코딩 실패 (createImageBitmap: ${bitmapError.message}; Image 로더: ${imageError.message})`);
    }
  }
}

async function canvasToJpeg(source, width, height, quality = 0.92) {
  let canvas, context;
  if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(width, height);
    context = canvas.getContext('2d', { alpha: false });
    if (context) {
      context.drawImage(source, 0, 0, width, height);
      return await canvas.convertToBlob({ type: 'image/jpeg', quality });
    }
  }
  canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('이미지 변환용 Canvas를 생성하지 못했습니다.');
  context.drawImage(source, 0, 0, width, height);
  return await new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('JPEG 인코딩 실패')), 'image/jpeg', quality));
}
const geocodeCache = new Map();
let geocodeLastAt = 0;
async function reverseGeocode(gps) {
  if (!gps) return '';
  const [lat, lon] = gps.split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  if (geocodeCache.has(key)) return geocodeCache.get(key);
  const wait = Math.max(0, 1100 - (Date.now() - geocodeLastAt));
  if (wait) await new Promise(resolve => setTimeout(resolve, wait));
  geocodeLastAt = Date.now();
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=16&addressdetails=1`;
    const response = await fetch(url, { headers: { 'Accept-Language': 'ko' } });
    if (!response.ok) throw new Error(`주소 조회 ${response.status}`);
    const data = await response.json();
    const a = data.address || {};
    const city = a.city || a.state || a.province || '';
    const district = a.city_district || a.county || a.borough || '';
    const dong = a.suburb || a.neighbourhood || a.quarter || a.village || a.hamlet || '';
    const label = [city, district, dong].filter(Boolean).join(' ');
    geocodeCache.set(key, label || data.display_name || '');
    return label || data.display_name || '';
  } catch (e) {
    console.warn('reverse geocode failed', e);
    return '';
  }
}
function imageMimeFromFile(file) {
  if (file.type && file.type.startsWith('image/')) return file.type;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  return ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff' })[ext] || 'application/octet-stream';
}

function showImportOverlay(title, detail = '') {
  let overlay = $('importOverlay');
  if (!overlay) {
    overlay = document.createElement('div'); overlay.id = 'importOverlay'; overlay.className = 'import-overlay';
    overlay.innerHTML = '<div class="import-dialog"><div class="import-spinner"></div><h3 id="importOverlayTitle"></h3><p id="importOverlayDetail"></p><div class="import-progress"><i id="importProgressBar"></i></div></div>';
    document.body.append(overlay);
  }
  $('importOverlayTitle').textContent = title;
  $('importOverlayDetail').textContent = detail;
  overlay.classList.add('show');
}
function updateImportOverlay(title, detail, percent) {
  showImportOverlay(title, detail);
  $('importProgressBar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
}
function hideImportOverlay() { $('importOverlay')?.classList.remove('show'); }
function askEncodingChoice(count) {
  return new Promise(resolve => {
    const overlay = document.createElement('div'); overlay.className = 'import-choice-overlay';
    overlay.innerHTML = `<div class="import-choice"><h3>변환이 필요한 사진이 있습니다</h3><p>${count}개 파일은 현재 브라우저에서 바로 미리보기할 수 없어 인코딩이 필요합니다.</p><p class="sub">인코딩에는 사진 수와 용량에 따라 시간이 다소 걸릴 수 있습니다.</p><div class="choice-actions"><button data-choice="skip">인코딩 없이 가져오기</button><button class="primary" data-choice="encode">인코딩해서 모두 가져오기</button></div></div>`;
    overlay.addEventListener('click', e => { const choice = e.target.closest('[data-choice]')?.dataset.choice; if (choice) { overlay.remove(); resolve(choice); } });
    document.body.append(overlay);
  });
}
async function canDecodeInBrowser(file) {
  try { const bitmap = await createImageBitmap(file); bitmap.close?.(); return true; }
  catch (_) { return false; }
}
async function importPhotoFolder(files) {
  const candidates = [...files].filter(file => file.type.startsWith('image/') || /\.(heic|heif|jpe?g|png|webp|gif|avif|tiff?)$/i.test(file.name));
  if (!candidates.length) { showToast('선택한 폴더에 이미지 파일이 없습니다.'); return; }
  showImportOverlay('사진 파일 확인 중', `총 ${candidates.length}개 파일의 형식과 미리보기 지원 여부를 확인하고 있습니다.`, 0);
  const needsEncoding = [];
  for (let i = 0; i < candidates.length; i++) {
    const f = candidates[i];
    const heif = /\.(heic|heif)$/i.test(f.name) || /image\/hei[cf]/i.test(f.type);
    if (heif || !(await canDecodeInBrowser(f))) needsEncoding.push(f);
    updateImportOverlay('사진 파일 확인 중', `${i+1}/${candidates.length}개 확인 완료`, (i+1)/candidates.length*100);
  }
  let encodeAll = false;
  if (needsEncoding.length) {
    hideImportOverlay();
    const choice = await askEncodingChoice(needsEncoding.length);
    encodeAll = choice === 'encode';
    if (!encodeAll) {
      const excluded = new Set(needsEncoding);
      candidates.splice(0, candidates.length, ...candidates.filter(f => !excluded.has(f)));
    }
  }
  if (!candidates.length) { $('uploadStatus').textContent = '가져올 수 있는 사진이 없습니다.'; $('photoFolder').value=''; return; }
  const batchId = crypto.randomUUID();
  let saved = 0, located = 0, unsupported = 0;
  const failureReasons = new Map(), imported = [];
  for (let i = 0; i < candidates.length; i++) {
    const file = candidates[i];
    try {
      let blob = file.slice(0, file.size, imageMimeFromFile(file));
      const requiresConversion = needsEncoding.includes(file);
      if (requiresConversion && encodeAll) {
        updateImportOverlay('사진 인코딩 중', `${file.name} · ${i+1}/${candidates.length}`, i/candidates.length*100);
        const converted = await decodeHeicWithBundledCodec(file);
        blob = converted.blob;
      }
      if (!blob || blob.size < 16) throw new Error('파일 크기가 너무 작거나 비어 있습니다.');
      const isJpeg = /\.(jpe?g)$/i.test(file.name) || blob.type === 'image/jpeg';
      const exif = isJpeg ? await readExif(file) : { date:'', time:'', gps:'' };
      const fallbackDate = new Date(file.lastModified || Date.now());
      const date = exif.date || fallbackDate.toISOString().slice(0,10);
      const time = exif.time || fallbackDate.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false});
      const record = { id:crypto.randomUUID(), batchId, kind:'photo', name:file.name, blob, mime:blob.type, sourceUrl:'', remoteUrl:'', title:file.name, createdAt:Date.now(), date, place:exif.gps?'':folderPlace(file), time, gps:exif.gps||'', relativePath:file.webkitRelativePath||file.name, width:0, height:0, converted:requiresConversion && encodeAll };
      await putRecord(record); imported.push(record); saved++;
    } catch(error) { unsupported++; const reason=String(error?.message||error||'알 수 없는 오류'); failureReasons.set(reason,(failureReasons.get(reason)||0)+1); console.warn('photo import skipped:',file.name,error); }
    updateImportOverlay(encodeAll ? '사진 인코딩 및 저장 중' : '사진 저장 중', `${saved+unsupported}/${candidates.length}개 처리 완료`, (saved+unsupported)/candidates.length*100);
  }
  for (const record of imported.filter(x=>x.gps)) { const place=await reverseGeocode(record.gps); if(place){record.place=place;await putRecord(record);located++;} }
  await reloadRecords();
  const suffix=unsupported?` · ${unsupported}장 실패 (${[...failureReasons].slice(0,2).map(([r,c])=>`${r} ${c}장`).join(' / ')})`:'';
  $('uploadStatus').textContent=`${saved}장 저장 완료 · 위치 주소 ${located}장 반영${suffix}`;
  hideImportOverlay(); showToast(`${saved}장 저장 완료${unsupported?` · ${unsupported}장 실패`:''}`);
  $('photoFolder').value='';
}

function isHeifRecord(record) {
  // An HEIC file converted during import keeps its original filename for
  // display, but its stored blob is now JPEG. MIME/converted must take
  // precedence over the filename or the JPEG gets decoded as HEIC again.
  if (record?.converted) return false;
  const mime = String(record?.mime || record?.blob?.type || '').toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') return false;
  if (/image\/hei[cf]/i.test(mime)) return true;
  return /\.(heic|heif)$/i.test(record?.name || '');
}
async function getPreviewBlob(record) {
  if (!record.blob) return null;
  if (!isHeifRecord(record)) return record.blob;
  if (!previewPromises.has(record.id)) {
    const promise = decodeHeicWithBundledCodec(record.blob).then(result => {
      previewUrls.set(record.id, URL.createObjectURL(result.blob));
      return result.blob;
    }).catch(error => { previewPromises.delete(record.id); throw error; });
    previewPromises.set(record.id, promise);
  }
  return previewPromises.get(record.id);
}
async function setImagePreview(img, record) {
  if (isHeifRecord(record)) {
    img.classList.add('preview-loading');
    try {
      const blob = await getPreviewBlob(record);
      img.src = previewUrls.get(record.id) || URL.createObjectURL(blob);
      img.classList.remove('preview-loading');
    } catch (error) {
      img.classList.remove('preview-loading');
      img.classList.add('image-fallback');
      img.alt = `HEIC 미리보기 실패: ${error.message}`;
    }
  } else img.src = imageUrl(record);
}
async function blobAsPng(blob) {
  let bitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch (_) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image(); img.src = url;
      if (img.decode) await img.decode();
      else await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
      const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('복사용 Canvas를 만들지 못했습니다.');
      ctx.drawImage(img, 0, 0);
      return await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('PNG 변환 실패')), 'image/png'));
    } finally { URL.revokeObjectURL(url); }
  }
  try {
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(bitmap.width, bitmap.height) : document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('복사용 Canvas를 만들지 못했습니다.');
    ctx.drawImage(bitmap, 0, 0);
    return typeof canvas.convertToBlob === 'function'
      ? await canvas.convertToBlob({ type: 'image/png' })
      : await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('PNG 변환 실패')), 'image/png'));
  } finally { bitmap.close?.(); }
}

async function copyImage(record) {
  try {
    let blob = record.blob;
    if (!blob && record.remoteUrl) blob = await fetchImage(record.remoteUrl);
    if (!blob) throw new Error('이미지 데이터가 없습니다.');
    const displayBlob = isHeifRecord(record) ? await getPreviewBlob(record) : blob;
    const clipboardBlob = displayBlob.type === 'image/png' ? displayBlob : await blobAsPng(displayBlob);

    // Prefer the active Naver page's document. The side panel document can
    // lose focus while the blog editor remains the active browser document.
    let copied = false;
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id) {
      try {
        const result = await chrome.tabs.sendMessage(activeTab.id, {
          type: 'WRITE_IMAGE_CLIPBOARD',
          blob: clipboardBlob
        });
        copied = !!result?.ok;
      } catch (_) {}
    }

    // Fallback for pages without the extension content script.
    if (!copied) {
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        throw new Error('이미지 클립보드 쓰기를 지원하지 않습니다. 네이버 블로그 탭을 활성화한 뒤 다시 시도해 주세요.');
      }
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': clipboardBlob })
      ]);
    }

    copiedIds.add(record.id);
    chrome.storage.local.set({ copiedImageIds: [...copiedIds] }).catch(() => {});
    document.querySelectorAll(`[data-record-id="${CSS.escape(record.id)}"]`).forEach(el => el.classList.add('copied'));
    showToast('이미지를 클립보드에 복사했습니다. 블로그에서 ⌘V 하세요.');
  } catch (error) {
    showToast(`클립보드 복사 실패: ${error.message}`);
  }
}
function enableDrag(element, record) {
  element.draggable = true;
  element.addEventListener('dragstart', async event => {
    event.dataTransfer.effectAllowed = 'copy';
    const url = imageUrl(record);
    event.dataTransfer.setData('text/uri-list', record.remoteUrl || url);
    event.dataTransfer.setData('text/plain', record.remoteUrl || url);
    if (record.blob) {
      const file = new File([record.blob], record.name || 'jjalckak-image.png', { type: record.blob.type || 'image/png' });
      try { event.dataTransfer.items.add(file); } catch (_) {}
      const reader = new FileReader();
      reader.onload = () => { try { event.dataTransfer.setData('text/html', `<img src="${reader.result}" alt="${escapeHtml(record.title)}">`); } catch (_) {} };
      reader.readAsDataURL(record.blob);
    }
  });
}
function createThumb(record, className = 'thumb') {
  const card = document.createElement('div'); card.className = className; card.dataset.recordId = record.id; if (copiedIds.has(record.id)) card.classList.add('copied');
  const img = document.createElement('img'); img.alt = record.title || record.name; setImagePreview(img, record);
  img.addEventListener('error', () => { img.removeAttribute('src'); img.classList.add('image-fallback'); img.alt = '미리보기 불가 · HEIC 또는 손상된 파일'; });
  img.addEventListener('click', () => copyImage(record));
  const caption = document.createElement(className === 'photo-card' ? 'small' : 'span'); caption.textContent = record.title || record.name;
  card.append(img, caption); enableDrag(card, record); return card;
}
function renderUploadRecent() {
  const target = $('uploadRecent'); target.innerHTML = '';
  const memes = allRecords.filter(x => x.kind === 'meme').sort((a,b) => (b.createdAt||0)-(a.createdAt||0)).slice(0,9);
  $('memeCount').textContent = `${allRecords.filter(x => x.kind === 'meme').length}개`;
  if (!memes.length) { target.innerHTML = '<div class="empty" style="grid-column:1/-1">아직 수집한 짤이 없습니다.</div>'; return; }
  memes.forEach(item => target.append(createThumb(item)));
}
function renderPhotoGroups() {
  const target = $('photoGroups'); target.innerHTML = '';
  const photos = allRecords.filter(x => x.kind === 'photo').sort((a,b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`));
  $('photoCount').textContent = `${photos.length}개`;
  if (!photos.length) { target.innerHTML = '<div class="empty">업로드모드에서 사진 폴더를 가져오세요.</div>'; return; }
  const byDate = new Map();
  photos.forEach(photo => {
    if (!byDate.has(photo.date)) byDate.set(photo.date, new Map());
    const places = byDate.get(photo.date);
    if (!places.has(photo.place || '장소 정보 없음')) places.set(photo.place || '장소 정보 없음', []);
    places.get(photo.place || '장소 정보 없음').push(photo);
  });
  for (const [date, places] of byDate) {
    const group = document.createElement('div'); group.className = 'date-group';
    const heading = document.createElement('div');
    heading.className = 'date-title';
    const dayNames = ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'];
    const [year, month, day] = date.split('-').map(Number);
    const dayName = dayNames[new Date(year, month - 1, day).getDay()];
    heading.textContent = `${date} (${dayName})`;
    group.append(heading);
    for (const [place, items] of places) {
      const placeBox = document.createElement('div'); placeBox.className = 'place-group';
      const placeTitle = document.createElement('div'); placeTitle.className = 'place-title'; placeTitle.textContent = `${place} · ${items.length}장`; placeBox.append(placeTitle);
      const grid = document.createElement('div'); grid.className = 'photo-grid';
      items.forEach(item => {
        const card = createThumb(item, 'photo-card');
        card.querySelector('small').textContent = `${item.time || ''} ${item.name}`.trim();
        grid.append(card);
      });
      placeBox.append(grid); group.append(placeBox);
    }
    target.append(group);
  }
}
function renderSavedMemes() {
  const target = $('memeResults'); target.innerHTML = '';
  const memes = allRecords.filter(x => x.kind === 'meme').sort((a,b) => (b.createdAt||0)-(a.createdAt||0));
  $('suggestCount').textContent = `${memes.length}개`;
  if (!memes.length) { target.innerHTML = '<div class="empty">업로드모드에서 인스타그램 링크를 수집하세요.</div>'; return; }
  const grid = document.createElement('div'); grid.className = 'result-grid';
  memes.forEach((item, index) => { const card = createResultCard(item); card.dataset.shortcut = String(index + 1); grid.append(card); });
  target.append(grid);
}
function createResultCard(record) {
  const card = document.createElement('div'); card.className = 'result-card'; card.dataset.recordId = record.id; if (copiedIds.has(record.id)) card.classList.add('copied');
  const img = document.createElement('img'); img.alt = record.title || record.name; setImagePreview(img, record);
  img.addEventListener('error', () => { img.removeAttribute('src'); img.classList.add('image-fallback'); img.alt = '이미지 미리보기 불가'; });
  img.addEventListener('click', () => copyImage(record));
  const title = document.createElement('div'); title.className = 'result-title'; title.textContent = record.title || record.name;
  card.append(img, title); enableDrag(card, record); return card;
}
async function searchGoogleImages(query) {
  const normalizedQuery = String(query || '').replace(/\s+/gu, ' ').trim();
  if (normalizedQuery.length < 2 || activeSource !== 'google') return;
  const requestId = ++searchRequestId;

  // Serialize Google tab navigation. Rapid typing must not let older requests
  // overwrite the newest query or leave the side panel waiting for a tab switch.
  const runSearch = async () => {
    if (requestId !== searchRequestId || activeSource !== 'google') return;
    const target = $('memeResults');
    target.innerHTML = '<div class="empty">관련 이미지를 찾고 있어요…</div>';
    $('suggestCount').textContent = '검색 중';
    try {
      const searchPhrase = memeStyle
        ? `${normalizedQuery} ${memeStyle.trim()}짤`
        : `${normalizedQuery}짤`;
      const url = `https://www.google.com/search?tbm=isch&udm=2&q=${encodeURIComponent(searchPhrase)}`;

      if (googleTabId) {
        try {
          await chrome.tabs.get(googleTabId);
          if (requestId !== searchRequestId) return;
          await chrome.tabs.update(googleTabId, { url, active: false });
          await waitForTab(googleTabId, 18000, url);
        } catch (_) {
          googleTabId = null;
        }
      }
      if (!googleTabId) {
        if (requestId !== searchRequestId) return;
        const tab = await chrome.tabs.create({ url, active: false });
        googleTabId = tab.id;
        await waitForTab(googleTabId, 18000, url);
      }
      if (requestId !== searchRequestId) return;
      const result = await messageTab(googleTabId, 'SCAN_GOOGLE_IMAGES');
      if (requestId !== searchRequestId || activeSource !== 'google') return;
      if (!result?.ok || !result.images?.length) throw new Error(result?.error || '검색 결과가 없습니다.');

      const selected = result.images.slice(0, 12);
      const grid = document.createElement('div');
      grid.className = 'result-grid';
      selected.forEach((item, index) => {
        const record = {
          id: `google-${stableHash(item.url)}`,
          kind: 'external',
          name: `검색 이미지 ${index + 1}`,
          title: item.title || normalizedQuery,
          remoteUrl: item.url,
          sourceUrl: item.originalUrl || '',
          blob: null
        };
        const card = createResultCard(record);
        card.dataset.shortcut = String(index + 1);
        grid.append(card);
      });
      target.innerHTML = '';
      target.append(grid);
      $('suggestCount').textContent = `${selected.length}개`;
    } catch (error) {
      if (requestId !== searchRequestId || activeSource !== 'google') return;
      target.innerHTML = `<div class="empty">이미지 검색을 불러오지 못했습니다.<br>${escapeHtml(error.message)}</div>`;
      $('suggestCount').textContent = '0개';
    }
  };

  googleSearchQueue = googleSearchQueue.catch(() => {}).then(runSearch);
  return googleSearchQueue;
}
async function reloadRecords() {
  allRecords = await getRecords();
  renderUploadRecent(); renderPhotoGroups();
  if (activeSource === 'saved') renderSavedMemes();
}
function setMode(mode) {
  document.querySelectorAll('.mode').forEach(button => button.classList.toggle('active', button.dataset.mode === mode));
  $('uploadMode').classList.toggle('hidden', mode !== 'upload');
  $('editorMode').classList.toggle('hidden', mode !== 'editor');
  if (mode === 'editor') { renderPhotoGroups(); if (activeSource === 'saved') renderSavedMemes(); }
}
function setSource(source) {
  activeSource = source;
  document.querySelectorAll('.subtab').forEach(button => button.classList.toggle('active', button.dataset.source === source));
  if (source === 'saved') {
    clearTimeout(googleTimer);
    renderSavedMemes();
  } else if (currentToken.trim().length >= 2) {
    lastAutoSearchToken = '';
    searchGoogleImages(currentToken);
  } else {
    $('memeResults').innerHTML = '<div class="empty">블로그 문장에 $검색어를 입력하면 관련 이미지를 찾아요.</div>';
  }
}

function updateContext(data) {
  currentContext = data.blogContext || '';
  currentToken = data.blogToken || '';

  $('contextPreview').textContent =
    currentContext || '네이버 블로그에 $과 함께 띄어쓰기 없이 입력하면 짤이 검색됩니다';

  $('contextState').textContent = currentToken
    ? `$${currentToken} 검색어 감지`
    : (currentContext ? '실시간 입력 문맥 감지 중' : '블로그 입력 문맥 대기 중');

  clearTimeout(googleTimer);

  const query = currentToken.trim();

  // $ 뒤에 공백이 입력된 순간 실시간 검색 탭으로 전환하고 검색
  if (!data.hasSpace || query.length < 2) {
    lastAutoSearchToken = '';
    return;
  }

  if (query === lastAutoSearchToken) return;
  lastAutoSearchToken = query;

  if (activeSource !== 'google') {
    activeSource = 'google';
    document.querySelectorAll('.subtab').forEach(button =>
      button.classList.toggle('active', button.dataset.source === 'google')
    );
  }

  googleTimer = setTimeout(() => searchGoogleImages(query), 0);
}

document.querySelectorAll('.mode').forEach(button => button.addEventListener('click', () => setMode(button.dataset.mode)));
document.querySelectorAll('.subtab').forEach(button => button.addEventListener('click', () => setSource(button.dataset.source)));
$('collectBtn').addEventListener('click', collectInstagram);
$('memeStyleBtn').addEventListener('click', () => $('memeStylePanel').classList.toggle('hidden'));
$('saveMemeStyleBtn').addEventListener('click', async () => {
  memeStyle = $('memeStyleInput').value.trim();
  await chrome.storage.local.set({ memeStyle });
  $('memeStylePanel').classList.add('hidden');
  showToast(memeStyle ? `검색 스타일을 '${memeStyle}'로 설정했습니다.` : '검색 스타일 설정을 해제했습니다.');
  if (activeSource === 'google' && currentToken.trim().length >= 2) searchGoogleImages(currentToken.trim());
});
function runPanelShortcut(action, index = 0) {
  if (action === 'google') { setSource('google'); return; }
  if (action === 'saved') { setSource('saved'); return; }
  if (action === 'copy' && index >= 1 && index <= 8) {
    const cards = [...$('memeResults').querySelectorAll('.result-card')];
    const item = cards[index - 1];
    if (item) item.querySelector('img')?.click();
    else showToast(`${index}번 이미지가 없습니다.`);
  }
}

document.addEventListener('keydown', event => {
  if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.repeat || event.isComposing) return;
  const target = event.target;
  if (target?.matches?.('input,textarea,select')) return;
  const code = event.code || '';
  if (code === 'KeyG') { event.preventDefault(); runPanelShortcut('google'); return; }
  if (code === 'KeyS') { event.preventDefault(); runPanelShortcut('saved'); return; }
  const copyKeys = ['KeyQ','KeyW','KeyE','KeyR','KeyT','KeyY','KeyU','KeyI'];
  const index = copyKeys.indexOf(code);
  if (index >= 0) { event.preventDefault(); runPanelShortcut('copy', index + 1); }
});
$('undoMemeBtn').addEventListener('click', () => undoLatestBatch('meme'));
$('undoPhotoBtn').addEventListener('click', () => undoLatestBatch('photo'));
$('instagramUrl').addEventListener('keydown', event => { if (event.key === 'Enter') collectInstagram(); });
$('photoFolder').addEventListener('change', event => importPhotoFolder(event.target.files));
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'PANEL_SEARCH_NOW') {
    const query = String(message.query || '').trim();
    if (query.length >= 2 && !(activeSource === 'google' && query === lastAutoSearchToken)) {
      currentContext = message.blogContext || currentContext;
      currentToken = query;
      activeSource = 'google';
      document.querySelectorAll('.subtab').forEach(button =>
        button.classList.toggle('active', button.dataset.source === 'google')
      );
      lastAutoSearchToken = query;
      clearTimeout(googleTimer);
      searchGoogleImages(query);
    }
  }
  if (message?.type === 'BLOG_CONTEXT_UPDATED') {
    updateContext({
      blogContext: message.blogContext,
      blogToken: message.blogToken,
      hasSpace: message.hasSpace
    });
  }
  if (message?.type === 'PANEL_SHORTCUT') {
    runPanelShortcut(message.action, Number(message.index) || 0);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.blogContext || changes.blogToken || changes.blogHasSpace)) {
    chrome.storage.local.get(['blogContext','blogToken','blogHasSpace']).then(data => {
      updateContext({
        blogContext: data.blogContext,
        blogToken: data.blogToken,
        hasSpace: data.blogHasSpace
      });
    });
  }
});

(async () => {
  await reloadRecords();
  const context = await chrome.storage.local.get([
    'blogContext',
    'blogToken',
    'blogHasSpace',
    'memeStyle',
    'copiedImageIds'
  ]);
  memeStyle = context.memeStyle || '';
  (context.copiedImageIds || []).forEach(id => copiedIds.add(id));
  updateContext({
    blogContext: context.blogContext,
    blogToken: context.blogToken,
    hasSpace: context.blogHasSpace
  });
  $('memeStyleInput').value = memeStyle;
})();
