(() => {
  const bad = /googlelogo|favicon|profile|avatar|sprite|icon|logo|지도|youtube|검색/i;
  function collect() {
    const results = [], seen = new Set();
    const candidates = [...document.querySelectorAll('a[href*="imgres"], a:has(img), img')];
    for (const node of candidates) {
      const anchor = node.matches?.('a') ? node : node.closest?.('a');
      const img = node.tagName === 'IMG' ? node : anchor?.querySelector('img');
      if (!img) continue;
      const title = (img.alt || anchor?.getAttribute('aria-label') || '').trim();
      const thumb = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-iurl') || '';
      const rect = img.getBoundingClientRect();
      if (rect.width < 70 || rect.height < 55 || !thumb || thumb.startsWith('data:image/svg')) continue;
      if (bad.test(`${title} ${thumb}`)) continue;
      let original = '';
      try {
        const href = anchor?.href || '';
        original = new URL(href).searchParams.get('imgurl') || img.getAttribute('data-iurl') || '';
      } catch (_) {}
      const key = thumb;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ url: thumb, originalUrl: original, title: title || '관련 이미지' });
      if (results.length >= 32) break;
    }
    return results;
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'RUN_GOOGLE_IMAGE_SCAN') return;
    (async () => {
      // Google image results hydrate progressively; wait briefly for image cards.
      const deadline = Date.now() + 6500;
      let results = [];
      while (Date.now() < deadline) {
        results = collect();
        if (results.length >= 12) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      sendResponse({ ok: results.length > 0, images: results.slice(0, 12), error: results.length ? '' : 'Google 이미지 결과 DOM을 찾지 못했습니다. 로그인/동의 화면 또는 검색 제한 여부를 확인해 주세요.' });
    })().catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();