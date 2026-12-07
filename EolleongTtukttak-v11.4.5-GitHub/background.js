
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'BLOG_SEARCH_NOW' && sender?.tab) {
    chrome.runtime.sendMessage({
      type: 'PANEL_SEARCH_NOW',
      query: String(message.query || '').trim(),
      blogContext: message.text || ''
    }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === 'BLOG_CONTEXT') {
    chrome.storage.local.set({
      blogContext: message.text || '',
      blogToken: message.token || '',
      blogHasSpace: !!message.hasSpace,
      contextUpdatedAt: Date.now()
    }).then(() => {
      chrome.runtime.sendMessage({
        type: 'BLOG_CONTEXT_UPDATED',
        blogContext: message.text || '',
        blogToken: message.token || '',
        hasSpace: !!message.hasSpace,
        updatedAt: message.updatedAt || Date.now()
      }).catch(() => {});
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message?.type === 'BLOG_SHORTCUT' && sender?.tab) {
    // Relay page-level shortcuts to the open extension side panel.
    chrome.runtime.sendMessage({
      type: 'PANEL_SHORTCUT',
      action: message.action,
      hasSpace: !!message.hasSpace,
      index: message.index || 0
    }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }
  if (message?.type === 'SCAN_INSTAGRAM') {
    // The side panel asks the Instagram tab's content script to inspect the visible post.
    chrome.tabs.sendMessage(message.tabId, { type: 'RUN_INSTAGRAM_SCAN' }, response => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, error: err.message } : (response || { ok: false, error: '게시물 분석 응답이 없습니다.' }));
    });
    return true;
  }
  if (message?.type === 'SCAN_GOOGLE_IMAGES') {
    chrome.tabs.sendMessage(message.tabId, { type: 'RUN_GOOGLE_IMAGE_SCAN' }, response => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, error: err.message } : (response || { ok: false, error: '이미지 검색 응답이 없습니다.' }));
    });
    return true;
  }
});
