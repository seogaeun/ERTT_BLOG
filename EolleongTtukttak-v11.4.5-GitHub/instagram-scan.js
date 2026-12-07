(() => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const norm = value => String(value || '').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  const isImageUrl = value => typeof value === 'string' && /^https:\/\//i.test(value) && /(?:cdninstagram|fbcdn|instagram)/i.test(value);

  // Instagram often embeds the complete carousel in its page-state JSON even
  // though only one slide is mounted in the visible DOM at a time.
  function collectEmbeddedCarousel() {
    const found = new Map();
    const seen = new WeakSet();
    let visited = 0;
    const add = (url, alt = '') => {
      url = norm(url);
      if (isImageUrl(url) && !found.has(url)) found.set(url, { url, alt: alt || 'Instagram carousel image' });
    };
    function walk(value, depth = 0) {
      if (!value || typeof value !== 'object' || seen.has(value) || depth > 24 || visited++ > 120000) return;
      seen.add(value);
      if (Array.isArray(value)) { for (const child of value) walk(child, depth + 1); return; }
      // Only harvest media from explicit carousel collections, not every
      // suggested-post image that may exist elsewhere in the page state.
      for (const key of ['edge_sidecar_to_children', 'carousel_media', 'carousel_media_items']) {
        const collection = value[key];
        const items = Array.isArray(collection) ? collection : collection?.edges?.map(edge => edge?.node).filter(Boolean);
        if (items?.length) {
          for (const item of items) {
            const node = item?.node || item;
            const candidates = node?.image_versions2?.candidates || node?.image_versions2?.additional_candidates?.igtv_first_frame || [];
            const best = [...candidates].sort((a,b) => (b.width||0)*(b.height||0) - (a.width||0)*(a.height||0))[0];
            add(best?.url || node?.display_url || node?.thumbnail_src, node?.accessibility_caption || node?.alt_text || 'Instagram carousel image');
          }
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === 'display_url' || key === 'thumbnail_src') add(child, value.accessibility_caption || value.alt_text || 'Instagram image');
        walk(child, depth + 1);
      }
    }
    const scripts = [...document.scripts];
    for (const script of scripts) {
      const raw = script.textContent?.trim();
      if (!raw || raw.length < 20 || raw.length > 15_000_000) continue;
      if (script.type === 'application/json' || /^[{[]/.test(raw)) {
        try { walk(JSON.parse(raw)); } catch (_) {}
      }
    }
    // A few Instagram builds expose state on these globals.
    for (const key of ['_sharedData', '__additionalDataLoaded', '__initialData']) {
      try { walk(window[key]); } catch (_) {}
    }
    return [...found.values()].slice(0, 20);
  }

  function visibleMainImage() {
    const dialog = document.querySelector('[role="dialog"]');
    const article = dialog || document.querySelector('article') || document.querySelector('main') || document.body;
    const images = [...article.querySelectorAll('img')].filter(img => {
      const rect = img.getBoundingClientRect();
      return img.complete && img.naturalWidth >= 250 && img.naturalHeight >= 180 && rect.width >= 180 && rect.height >= 150 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    });
    images.sort((a,b) => {
      const ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
      const score = r => r.width * r.height + (r.width > 350 && r.height > 300 ? 1e7 : 0);
      return score(br) - score(ar);
    });
    const img = images[0];
    return img ? { url: img.currentSrc || img.src, alt: img.alt || 'Instagram image' } : null;
  }

  function nextButton(current) {
    const root = document.querySelector('[role="dialog"]') || document.querySelector('article') || document;
    const labeled = [...root.querySelectorAll('button,[role="button"]')].find(button => {
      const label = `${button.getAttribute('aria-label') || ''} ${button.innerText || ''}`.toLowerCase();
      return /next|다음|다음 사진|다음 슬라이드/.test(label) && !button.disabled;
    });
    if (labeled) return labeled;
    // Fallback for Instagram's icon-only carousel arrow: choose a button
    // centered vertically at the right edge of the currently displayed image.
    const img = current && [...root.querySelectorAll('img')].find(item => (item.currentSrc || item.src) === current.url);
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return [...root.querySelectorAll('button,[role="button"]')].filter(button => {
      const b = button.getBoundingClientRect();
      return !button.disabled && b.width >= 20 && b.height >= 20 && Math.abs((b.top+b.height/2)-(r.top+r.height/2)) < r.height*.25 && b.left > r.left+r.width*.55 && b.left < r.right+80;
    }).sort((a,b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0] || null;
  }

  async function scanVisibleCarousel() {
    const found = new Map();
    let current = visibleMainImage();
    if (!current?.url) return [];
    for (let i = 0; i < 20 && current?.url; i++) {
      found.set(current.url, current);
      const button = nextButton(current);
      if (!button || i === 19) break;
      button.click();
      let next = null;
      for (let wait = 0; wait < 18; wait++) {
        await sleep(180);
        next = visibleMainImage();
        if (next?.url && next.url !== current.url) break;
      }
      if (!next?.url || next.url === current.url) break;
      current = next;
    }
    return [...found.values()];
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'RUN_INSTAGRAM_SCAN') return;
    (async () => {
      const embedded = collectEmbeddedCarousel();
      const visible = await scanVisibleCarousel();
      const merged = new Map();
      // Prefer carousel-state images, then fill any gaps with visibly traversed slides.
      [...embedded, ...visible].forEach(item => { if (item?.url) merged.set(item.url, item); });
      const images = [...merged.values()].slice(0, 20);
      sendResponse({ ok: images.length > 0, images, slidesScanned: images.length,
        method: embedded.length ? 'embedded-carousel+visible-slides' : 'visible-slides',
        error: images.length ? '' : '캐러셀 이미지를 찾지 못했습니다. 인스타그램에 로그인한 상태로 게시물 화면을 열어 다시 시도해 주세요.' });
    })().catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
