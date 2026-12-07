(() => {
  let debounce = null;
  let lastPublished = '';
  const editableSelector = '[contenteditable="true"],[contenteditable=""],textarea,input[type="text"],[role="textbox"]';
  const findEditor = target => {
    if (!target || target.nodeType !== 1) return null;
    return target.closest(editableSelector) || (target.isContentEditable ? target : null);
  };

  function textBeforeCaret(editor) {
    if (!editor) return '';
    if ('value' in editor) {
      const value = String(editor.value || '');
      const pos = Number.isInteger(editor.selectionStart) ? editor.selectionStart : value.length;
      return value.slice(0, pos).slice(-2400);
    }
    const doc = editor.ownerDocument || document;
    const selection = doc.getSelection?.();
    if (selection?.rangeCount) {
      const range = selection.getRangeAt(0);
      if (editor.contains(range.startContainer)) {
        const prefix = range.cloneRange();
        prefix.selectNodeContents(editor);
        try { prefix.setEnd(range.startContainer, range.startOffset); return prefix.toString().slice(-2400); } catch (_) {}
      }
    }
    return String(editor.innerText || editor.textContent || '').slice(-2400);
  }

  function publish(editor, spaceConfirmed = false) {
    if (!editor?.isConnected) return;
    const context = textBeforeCaret(editor);
    // Read the whole phrase after the latest $. Spaces are valid parts of a
    // search phrase; a new $ starts a new phrase. Newlines end the phrase.
    const markerIndex = context.lastIndexOf('$');
    let rawToken = markerIndex >= 0
      ? context.slice(markerIndex + 1).split(/\r?\n/, 1)[0]
      : '';

    rawToken = rawToken.slice(0, 240);

    // $ 뒤에 공백이 입력되면 공백 전까지만 검색어로 확정
    const hasSpace = spaceConfirmed || /\s/.test(rawToken);
    const token = rawToken.trim().split(/\s+/u)[0] || '';
    const signature = `${context}\n$${token}\n${hasSpace}`;
    if (signature === lastPublished) return;
    lastPublished = signature;
    chrome.runtime.sendMessage({
      type: 'BLOG_CONTEXT',
      text: context,
      token,
      hasSpace,
      updatedAt: Date.now()
    }).catch(() => {});
  }

  function requestSearchAtSpace(editor) {
    if (!editor?.isConnected) return;
    const context = textBeforeCaret(editor);
    const markerIndex = context.lastIndexOf('$');
    if (markerIndex < 0) return;
    const raw = context.slice(markerIndex + 1).split(/\r?\n/, 1)[0];
    const query = raw.trim().split(/\s+/u)[0] || '';
    if (query.length < 2) return;
    chrome.runtime.sendMessage({
      type: 'BLOG_SEARCH_NOW',
      query,
      text: context,
      updatedAt: Date.now()
    }).catch(() => {});
    publish(editor, true);
  }

  function schedule(target) {
    const editor = findEditor(target);
    if (!editor) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => publish(editor), 100);
  }

  // Detect the first space at both keydown and actual input time.
  // Naver SmartEditor/IME can deliver these events in different orders.
  function resolveEditor(target) {
    return findEditor(target)
      || findEditor(document.activeElement)
      || (document.designMode === 'on' ? document.body : null);
  }

  document.addEventListener('keydown', event => {
    if ((event.code !== 'Space' && event.key !== ' ') || event.repeat || event.isComposing) return;
    const editor = resolveEditor(event.target);
    if (editor) requestSearchAtSpace(editor);
  }, true);

  document.addEventListener('beforeinput', event => {
    if (event.inputType !== 'insertText' || !/\s/.test(event.data || '')) return;
    const editor = resolveEditor(event.target);
    if (editor) requestSearchAtSpace(editor);
  }, true);

  document.addEventListener('input', event => {
    const editor = resolveEditor(event.target);
    if (!editor) return;
    const data = event.data || '';
    if (/\s/.test(data) || /insertText/.test(event.inputType || '')) {
      const context = textBeforeCaret(editor);
      const markerIndex = context.lastIndexOf('$');
      const raw = markerIndex >= 0 ? context.slice(markerIndex + 1).split(/\r?\n/, 1)[0] : '';
      if (/\s/.test(raw)) requestSearchAtSpace(editor);
    }
    schedule(event.target);
  }, true);

  document.addEventListener('keyup', e => schedule(e.target), true);
  document.addEventListener('compositionend', e => schedule(e.target), true);
  document.addEventListener('paste', e => schedule(e.target), true);
  document.addEventListener('focusin', e => { if (findEditor(e.target)) schedule(e.target); }, true);
  document.addEventListener('selectionchange', () => {
    const active = document.activeElement;
    if (findEditor(active)) schedule(active);
  }, true);

  // Blog-page shortcuts: Option(Alt) + Shift + key (3 keys total).
  // The side panel must be open to act on its currently displayed results.
  document.addEventListener('keydown', event => {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.repeat || event.isComposing) return;
    const code = event.code || '';
    let action = '';
    let index = 0;
    if (code === 'KeyG') action = 'google';
    else if (code === 'KeyS') action = 'saved';
    else {
      const copyKeys = ['KeyQ','KeyW','KeyE','KeyR','KeyT','KeyY','KeyU','KeyI'];
      const keyIndex = copyKeys.indexOf(code);
      if (keyIndex >= 0) { action = 'copy'; index = keyIndex + 1; }
    }
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    chrome.runtime.sendMessage({ type: 'BLOG_SHORTCUT', action, index }).catch(() => {});
  }, true);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'WRITE_IMAGE_CLIPBOARD') return;
    (async () => {
      try {
        if (!message.blob) throw new Error('이미지 데이터가 없습니다.');
        if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
          throw new Error('페이지에서 이미지 클립보드 쓰기를 지원하지 않습니다.');
        }
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': message.blob })
        ]);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true;
  });
})();
