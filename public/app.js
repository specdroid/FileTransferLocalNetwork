'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const els = { messages: $('messages'), composer: $('composer'), input: $('messageInput'), fileInput: $('fileInput'), connection: $('connection'), connectionDetail: $('connectionDetail'), typing: $('typing'), loading: $('historyLoading'), empty: $('emptyState'), scroll: $('scrollBottom'), toast: $('toast'), nameDialog: $('nameDialog'), displayName: $('displayName'), passcode: $('passcode'), passLabel: $('passcodeLabel'), online: $('onlinePanel') };
  const DB_NAME = 'lantern-chat-v2', DB_STORE = 'pending';
  let db, ws, identity, connected = false, config = {}, typingTimer, toastTimer, userList = [], closeByUser = false, retryTimer;
  const debugLog = [];
  window.addEventListener('error', (e) => logStep('window:error', `${e.message} @ line ${e.lineno}`));
  window.addEventListener('unhandledrejection', (e) => logStep('promise:error', String(e.reason?.message || e.reason)));
  function logStep(step, detail = '') {
    const entry = `${new Date().toISOString()} ${step}${detail ? `: ${detail}` : ''}`;
    debugLog.push(entry); if (debugLog.length > 40) debugLog.shift();
    console.info('[Lantern]', entry);
  }
  let debugShown = false;
  function openDebugDialog(summary) { const ta = $('debugText'); if (ta) ta.value = debugLog.join('\n'); const s = $('debugSummary'); if (s) s.textContent = summary; const d = $('debugDialog'); if (d) d.showModal(); }
  function reportDebug(summary) { if (debugShown) return; debugShown = true; openDebugDialog(summary); }
  const uuid = () => {
    const c = globalThis.crypto;
    if (typeof c?.randomUUID === 'function') return c.randomUUID();
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = b[6] & 0x0f | 0x40; b[8] = b[8] & 0x3f | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  const pendingMessages = new Map();
  const openDb = () => new Promise((resolve) => {
    try {
      if (!('indexedDB' in window)) return resolve(null);
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => { const opened = request.result; if (!opened.objectStoreNames.contains(DB_STORE)) opened.createObjectStore(DB_STORE, { keyPath: 'id' }); };
      request.onsuccess = () => { const opened = request.result; opened.onversionchange = () => opened.close(); resolve(opened); };
      request.onerror = () => { logStep('idb:error', request.error?.message || 'open error'); resolve(null); }; request.onblocked = () => { logStep('idb:blocked', 'another tab has an older database open'); resolve(null); };
    } catch (error) { console.warn('Local queue unavailable:', error); resolve(null); }
  });
  const dbAction = (action, value) => new Promise((resolve) => {
    if (!db) return resolve(null);
    try {
      const mode = action === 'put' || action === 'delete' ? 'readwrite' : 'readonly';
      const tx = db.transaction(DB_STORE, mode), store = tx.objectStore(DB_STORE);
      const req = action === 'put' ? store.put(value) : action === 'delete' ? store.delete(value) : store.getAll();
      req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null); tx.onabort = () => resolve(null);
    } catch (error) { console.warn('Local queue unavailable:', error); resolve(null); }
  });
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isRtlText = (s) => { for (const ch of String(s || '')) { const c = ch.codePointAt(0); if ((c >= 0x590 && c <= 0x7ff) || (c >= 0xfb1d && c <= 0xfdff) || (c >= 0xfe70 && c <= 0xfeff)) return true; } return false; };
  function syncDir(el) { if (!el) return; const dir = isRtlText(el.value) ? 'rtl' : 'ltr'; if (el.dir !== dir) el.dir = dir; return dir; }

  const authHeaders = () => (identity?.token ? { Authorization: `Bearer ${identity.token}` } : {});
  const fileUrl = (id) => { const base = `/api/files/${encodeURIComponent(id)}`; return config.passcodeRequired && identity?.token ? `${base}?token=${encodeURIComponent(identity.token)}` : base; };
  const formatSize = (n) => { if (!Number.isFinite(n)) return ''; if (n < 1024) return `${n} B`; const units = ['KB','MB','GB','TB']; let x = n / 1024, i = 0; while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; } return `${x.toFixed(x < 10 ? 1 : 0)} ${units[i]}`; };
  const fmtTime = (value) => { try { return new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date(value)); } catch { return ''; } };
  const showToast = (msg) => { els.toast.textContent = msg; els.toast.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 5000); };
  function askConfirm(text, { title = 'Are you sure?', okLabel = 'Confirm' } = {}) {
    return new Promise((resolve) => {
      const d = $('confirmDialog'); if (!d) return resolve(window.confirm(text));
      $('confirmTitle').textContent = title; $('confirmText').textContent = text; $('confirmOk').textContent = okLabel;
      d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
      d.showModal();
    });
  }
  const nearBottom = () => els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 110;
  function scrollNewest(force = false) { if (force || nearBottom()) els.messages.scrollTop = els.messages.scrollHeight; }
  function statusText(item) { return item.localStatus === 'pending' ? '◷ pending' : item.localStatus === 'sending' ? '◌ sending' : item.localStatus === 'sent' ? '✓ sent' : '✓✓ delivered'; }
  function renderMessage(item, anchor) {
    if ($(`msg-${item.id}`)) return;
    const mine = item.userId === identity?.userId;
    const bubble = document.createElement('article'); bubble.className = `bubble${mine ? ' mine' : ''}`; bubble.id = `msg-${item.id}`; bubble.dataset.userId = String(item.userId || ''); bubble.dataset.msgType = String(item.type || 'message'); bubble.dir = isRtlText([item.text, item.caption, ...(item.files || []).map((f) => f && f.name)].join(' ')) ? 'rtl' : 'ltr'; if (bubble.dir === 'rtl') bubble.classList.add('rtl');
    const body = item.type === 'file' ? renderFiles(item) : item.type === 'sticker' ? `<img class="sticker-img" src="${escapeHtml(item.src || '')}" alt="sticker" loading="lazy">` : `<div class="msg-text">${escapeHtml(item.text || '')}</div>`;
    const edited = item.edited ? '<span class="edited-tag">edited</span>' : '';
    const actions = mine ? '<button class="msg-action" type="button" aria-label="Message options">⋯</button>' : '';
    const meta = `<div class="meta">${edited}<span>${fmtTime(item.createdAt || new Date())}</span>${mine ? `<span class="status-mark" data-status="${escapeHtml(item.id)}">${statusText(item)}</span>` : ''}</div>`;
    bubble.innerHTML = `${actions}${mine ? '' : `<div class="sender">${escapeHtml(item.name || 'Guest')}</div>`}${body}${meta}`;
    if (anchor && anchor.isConnected) els.messages.insertBefore(bubble, anchor); else els.messages.append(bubble);
    if (item.type === 'file') attachVideoPosters(bubble);
    if (!mine && item.seq && connected) send({ type: 'delivered', id: item.id });
  }
  function attachVideoPosters(bubble) {
    bubble.querySelectorAll('video[data-thumb]').forEach((v) => {
      if (v.dataset.thumbDone) return; v.dataset.thumbDone = '1';
      const grab = () => { try { if (!v.videoWidth) return; const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0); v.poster = c.toDataURL('image/jpeg', 0.6); } catch {} };
      v.addEventListener('loadeddata', () => { try { v.currentTime = Math.min(1, (v.duration || 2) / 2); } catch {} }, { once: true });
      v.addEventListener('seeked', grab, { once: true });
    });
  }
  function applyEdit(bubble, msg) {
    const textEl = bubble.querySelector('.msg-text'); if (textEl) textEl.textContent = msg.text || '';
    bubble.dir = isRtlText(msg.text) ? 'rtl' : 'ltr'; bubble.classList.toggle('rtl', bubble.dir === 'rtl');
    const meta = bubble.querySelector('.meta'); if (meta && !meta.querySelector('.edited-tag')) meta.insertAdjacentHTML('afterbegin', '<span class="edited-tag">edited</span>');
    bubble.querySelector('.msg-edit-ui')?.remove();
  }
  function closeMsgMenus(except) { document.querySelectorAll('.msg-menu').forEach((m) => { if (m.parentElement !== except) m.remove(); }); }
  function openMsgMenu(bubble) {
    if (bubble.querySelector('.msg-menu')) return closeMsgMenus();
    closeMsgMenus(bubble);
    const menu = document.createElement('div'); menu.className = 'msg-menu';
    const canEdit = bubble.dataset.msgType === 'message';
    menu.innerHTML = `${canEdit ? '<button type="button" data-a="edit">✎ Edit</button>' : ''}<button type="button" data-a="del">🗑 Delete</button>`;
    bubble.append(menu);
  }
  function startEdit(bubble, id) {
    if (bubble.querySelector('.msg-edit-ui')) return;
    const textEl = bubble.querySelector('.msg-text'); if (!textEl) return;
    const ui = document.createElement('div'); ui.className = 'msg-edit-ui';
    ui.innerHTML = `<textarea class="msg-edit-input" rows="3" aria-label="Edit message"></textarea><div class="msg-edit-buttons"><button type="button" data-a="save">Save</button><button type="button" data-a="cancel">Cancel</button></div>`;
    const ta = ui.querySelector('textarea');
    ta.value = textEl.textContent;
    ta.dir = isRtlText(ta.value) ? 'rtl' : 'ltr';
    ta.addEventListener('input', () => syncDir(ta));
    textEl.replaceWith(ui);
    ta.focus();
  }
  els.messages.addEventListener('click', (e) => {
    const actionButton = e.target.closest('.msg-action');
    if (actionButton) { e.stopPropagation(); return openMsgMenu(actionButton.closest('.bubble')); }
    const menuItem = e.target.closest('.msg-menu button');
    if (menuItem) {
      const bubble = menuItem.closest('.bubble'); const id = bubble.id.slice(4);
      if (menuItem.dataset.a === 'edit') { startEdit(bubble, id); closeMsgMenus(); }
      else if (menuItem.dataset.a === 'del') { closeMsgMenus(); askConfirm('Delete this message for everyone?', { title: 'Delete message', okLabel: 'Delete' }).then((yes) => { if (yes) send({ type: 'remove', id }) || showToast('Offline: reconnect to delete messages'); }); }
      return;
    }
    const editButton = e.target.closest('.msg-edit-buttons button');
    if (editButton) {
      const bubble = editButton.closest('.bubble'); const id = bubble.id.slice(4);
      if (editButton.dataset.a === 'save') {
        const text = bubble.querySelector('.msg-edit-input').value.trim();
        if (!text) return showToast('Message cannot be empty');
        send({ type: 'edit', id, text }) || showToast('Offline: reconnect to edit messages');
        bubble.querySelector('.msg-edit-ui').remove();
        const restored = document.createElement('div'); restored.className = 'msg-text'; restored.textContent = text;
        bubble.insertBefore(restored, bubble.querySelector('.meta'));
        bubble.dir = isRtlText(text) ? 'rtl' : 'ltr'; bubble.classList.toggle('rtl', bubble.dir === 'rtl');
      } else bubble.querySelector('.msg-edit-ui').remove();
    }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.bubble')) closeMsgMenus(); });
  function renderFiles(item) {
    const files = (Array.isArray(item.files) && item.files.length ? item.files : (item.file ? [item.file] : [])).filter((f) => f && f.id);
    const isType = (f, p) => String(f.mime || '').toLowerCase().startsWith(p) || (p === 'image/' && /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(String(f.name)));
    const images = files.filter((f) => isType(f, 'image/'));
    const others = files.filter((f) => !isType(f, 'image/'));
    let html = '';
    if (images.length) html += `<div class="gallery${images.length === 1 ? ' single' : ''}">${images.map((f) => { const u = fileUrl(f.id); return `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="${escapeHtml(f.name || 'image')}" loading="lazy"></a>`; }).join('')}</div>`;
    html += others.map((f) => {
      const url = fileUrl(f.id), dl = `${url}${url.includes('?') ? '&' : '?'}download=1`, name = escapeHtml(f.name || 'File'), size = formatSize(Number(f.size));
      if (isType(f, 'video/')) return `<video class="file-media" controls preload="metadata" playsinline data-thumb="1" src="${url}"></video>`;
      if (isType(f, 'audio/')) return `<audio controls preload="metadata" src="${url}"></audio>`;
      const icon = /\.apk$/i.test(f.name || '') ? '📦' : /\.(zip|rar|7z|tar|gz)$/i.test(f.name || '') ? '🗜️' : /\.pdf$/i.test(f.name || '') ? '📕' : '📄';
      return `<div class="file-card"><div class="file-icon">${icon}</div><div class="file-info"><div class="file-name">${name}</div><div class="file-size">${size}</div></div><a href="${dl}" download="${name}" aria-label="Download ${name}">⬇</a></div>`;
    }).join('');
    if (item.caption) html += `<div class="caption">${escapeHtml(item.caption)}</div>`;
    return html || '<div class="file-card"><div class="file-info"><div class="file-name">File unavailable</div></div></div>';
  }
  function updateEmpty() { const count = els.messages.querySelectorAll('.bubble').length; els.empty.classList.toggle('hidden', count > 0); }
  function send(data) { if (ws?.readyState === WebSocket.OPEN && connected) { ws.send(JSON.stringify(data)); return true; } return false; }
  let historyHasMore = false, oldestSeq = null;
  function toggleLoadOlder() { const b = $('loadOlder'); if (b) b.classList.toggle('hidden', !historyHasMore || !oldestSeq); }
  async function fetchHistory(before) {
    const r = await fetch(before ? `/api/history?before=${encodeURIComponent(before)}` : '/api/history', { cache: 'no-store', headers: authHeaders() });
    if (r.status === 401) { const err = new Error('Session expired — reload and re-enter the passcode'); err.status = 401; throw err; }
    if (!r.ok) throw new Error(`History request returned HTTP ${r.status}`);
    return r.json();
  }
  async function loadHistory() {
    logStep('history:start', location.origin);
    try {
      const data = await fetchHistory(); logStep('history:parsed', `${(data.messages || []).length} messages, hasMore=${Boolean(data.hasMore)}`);
      for (const msg of data.messages || []) renderMessage(msg);
      historyHasMore = Boolean(data.hasMore); oldestSeq = data.messages?.length ? data.messages[0].seq : null;
      els.loading.textContent = (data.messages || []).length ? '' : 'No messages yet'; els.loading.classList.add('hidden');
    } catch (error) {
      logStep('history:error', `${error.name}: ${error.message}`);
      console.warn('History load failed:', error); els.loading.textContent = error.status === 401 ? 'Session expired. Reload and re-enter the passcode.' : 'Could not load history. Check Wi-Fi and reload.'; els.loading.classList.remove('hidden'); showToast(`History failed: ${error.message}`);
    } finally { toggleLoadOlder(); updateEmpty(); scrollNewest(true); }
  }
  $('loadOlder')?.addEventListener('click', async () => {
    if (!oldestSeq) return;
    try {
      const data = await fetchHistory(oldestSeq);
      const anchor = els.messages.querySelector('.bubble');
      for (const msg of data.messages || []) renderMessage(msg, anchor);
      historyHasMore = Boolean(data.hasMore); if (data.messages?.length) oldestSeq = data.messages[0].seq;
      toggleLoadOlder(); scrollNewest();
    } catch (error) { showToast(`Could not load older messages: ${error.message}`); }
  });
  async function connect() {
    clearTimeout(retryTimer); if (!identity?.name) { logStep('ws:skip', 'display name missing'); setConnection('offline'); return; }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'; logStep('ws:connecting', `${proto}//${location.host}`); setConnection('reconnecting', `Trying ${proto}//${location.host}`);
    try { ws = new WebSocket(`${proto}//${location.host}`); }
    catch (error) { connected = false; logStep('ws:constructor-error', `${error.name}: ${error.message}`); setConnection('offline', error.message); showToast(`WebSocket could not start: ${error.message}`); retryTimer = setTimeout(connect, 2500); return; }
    ws.onopen = () => { logStep('ws:open', `readyState=${ws.readyState}`); setConnection('auth', 'Socket open; sending auth'); sendRaw({ type: 'auth', userId: identity.userId, name: identity.name, passcode: identity.passcode, token: identity.token }); };
    ws.onmessage = async (event) => {
      let msg; try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'auth') {
        logStep('ws:auth-response', `ok=${Boolean(msg.ok)}`);
        if (!msg.ok) { connected = false; setConnection('offline', 'Passcode rejected'); showToast('Incorrect passcode. Clear site data, reload, and enter it again.'); return; }
        connected = true; identity.userId = msg.userId; if (msg.token) identity.token = msg.token; try { localStorage.setItem('lantern.user', JSON.stringify(identity)); } catch (error) { console.warn(error); }
        setConnection('online', 'Connected to laptop'); reportDebug('Connected successfully. You can close this window.'); await flushQueue(); return;
      }
      if (msg.type === 'presence') { userList = msg.users || []; renderPresence(); }
      else if (msg.type === 'message' || msg.type === 'file' || msg.type === 'sticker') {
        const existing = $(`msg-${msg.id}`);
        if (existing) { if (msg.type === 'message' && msg.edited) applyEdit(existing, msg); }
        else { renderMessage(msg); updateEmpty(); scrollNewest(); if (msg.userId !== identity.userId) showToast(`${msg.name} sent ${msg.type === 'file' ? (Array.isArray(msg.files) && msg.files.length > 1 ? `${msg.files.length} files` : 'a file') : msg.type === 'sticker' ? 'a sticker' : 'a message'}`); }
      }
      else if (msg.type === 'removed') { const b = $(`msg-${msg.id}`); if (b) { b.classList.add('removing'); setTimeout(() => { b.remove(); updateEmpty(); }, 160); } }
      else if (msg.type === 'cleared') { els.messages.querySelectorAll('.bubble').forEach((b) => b.remove()); closeMsgMenus(); updateEmpty(); showToast(`${msg.by || 'Someone'} cleared the chat history`); }
      else if (msg.type === 'ack') { const mark = document.querySelector(`[data-status="${CSS.escape(msg.id)}"]`); if (mark && /pending|sending/.test(mark.textContent)) mark.textContent = '✓ sent'; await dbAction('delete', msg.id); pendingMessages.delete(msg.id); }
      else if (msg.type === 'delivered') { const mark = document.querySelector(`[data-status="${CSS.escape(msg.id)}"]`); if (mark && mark.textContent.trim() === '✓ sent') mark.textContent = '✓✓ delivered'; }
      else if (msg.type === 'typing' && msg.userId !== identity.userId && msg.active) { els.typing.textContent = `${msg.name} is typing…`; els.typing.classList.remove('hidden'); clearTimeout(typingTimer); typingTimer = setTimeout(() => els.typing.classList.add('hidden'), 2200); }
      else if (msg.type === 'typing' && !msg.active) els.typing.classList.add('hidden');
      else if (msg.type === 'error') showToast(msg.error);
    };
    ws.onclose = (event) => { connected = false; const reason = event.code === 1006 ? 'Abnormal close (1006), usually network/firewall' : `Socket closed (${event.code}) ${event.reason || ''}`; logStep('ws:close', reason); setConnection('offline', reason); reportDebug(`Could not connect to ${location.host}. The app keeps retrying every few seconds. Copy the log below if you need help.`); if (event.code === 4001) { showToast('Passcode rejected. Clear saved site data, reopen the page, and enter the correct passcode.'); return; } if (!closeByUser) retryTimer = setTimeout(connect, 2000); };
    ws.onerror = () => { connected = false; logStep('ws:error', `WebSocket error at ${location.host}; readyState=${ws.readyState}`); setConnection('offline', `WebSocket error at ${location.host}; state=${ws.readyState}`); showToast(`Cannot reach ${location.host}. Check server, Wi-Fi, and firewall.`); };
  }
  function sendRaw(data) { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
  function setConnection(state, detail = '') { const labels = { online: 'Connected', offline: 'Offline', reconnecting: 'Reconnecting', auth: 'Checking access' }; els.connection.className = `connection ${state}`; const label = els.connection.querySelector('#connectionLabel'); if (label) label.textContent = labels[state] || labels.reconnecting; if (els.connectionDetail) els.connectionDetail.textContent = detail; }
  function renderPresence() { $('onlineButton').textContent = `● ${userList.length}`; els.online.innerHTML = userList.map((u) => `<div class="online-item">${escapeHtml(u.name)}${u.id === identity.userId ? ' (you)' : ''}</div>`).join('') || '<div>No devices online</div>'; }
  async function flushQueue() {
    const queue = await dbAction('all');
    for (const item of queue || []) {
      if (item.kind === 'message') { item.localStatus = 'sending'; updateStatus(item.id); pendingMessages.set(item.id, item); send({ type: 'chat', id: item.id, text: item.text }); }
      else if (item.kind === 'fileMsg') { item.localStatus = 'sending'; updateStatus(item.id); send({ type: 'file', id: item.id, files: item.files, caption: item.caption }); }
      else if (item.kind === 'sticker') { item.localStatus = 'sending'; updateStatus(item.id); send({ type: 'sticker', id: item.id, src: item.src }); }
      else if (item.kind === 'file' && item.file) { logStep('queue:drop-legacy', item.id); await dbAction('delete', item.id); }
    }
  }
  function updateStatus(id) { const el = document.querySelector(`[data-status="${CSS.escape(id)}"]`); const item = pendingMessages.get(id); if (el && item) el.textContent = statusText(item); }
  async function submitText(text) {
    const trimmed = text.trim(); if (!trimmed) return;
    const item = { type: 'message', kind: 'message', id: uuid(), userId: identity.userId, name: identity.name, text: trimmed, createdAt: new Date().toISOString(), localStatus: connected ? 'sending' : 'pending' };
    pendingMessages.set(item.id, item); renderMessage(item); updateEmpty(); scrollNewest(true); els.input.value = ''; resizeInput(); await dbAction('put', item);
    if (send({ type: 'chat', id: item.id, text: item.text })) { item.localStatus = 'sending'; updateStatus(item.id); } else { item.localStatus = 'pending'; updateStatus(item.id); showToast('Saved locally. Will send when connected.'); }
  }
  function resizeInput() { els.input.style.height = 'auto'; els.input.style.height = `${Math.min(els.input.scrollHeight, 120)}px`; }
  const STICKERS = ['ball', 'pulse', 'spin', 'heart', 'blink', 'bars'];
  let pendingFiles = [];
  function addFiles(files) {
    for (const file of files) {
      if (!file) continue;
      if (pendingFiles.length >= 10) { showToast('Maximum 10 files per message'); break; }
      if (file.size > config.maxFileSize) { showToast(`${file.name} exceeds the server file limit`); continue; }
      const entry = { file, pct: 0, loaded: 0, state: 'uploading', meta: null, error: '', url: String(file.type || '').startsWith('image/') ? URL.createObjectURL(file) : '' };
      pendingFiles.push(entry);
      const xhr = new XMLHttpRequest(); entry.xhr = xhr;
      xhr.open('POST', '/api/upload');
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
      xhr.setRequestHeader('X-File-Size', String(file.size));
      xhr.setRequestHeader('X-File-Type', file.type || 'application/octet-stream');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      if (identity?.token) xhr.setRequestHeader('X-Session-Token', identity.token);
      let lastPaint = 0;
      xhr.upload.onprogress = (e) => { if (!e.lengthComputable) return; entry.pct = Math.floor((e.loaded * 100) / e.total); entry.loaded = e.loaded; const now = Date.now(); if (now - lastPaint > 150) { lastPaint = now; renderTray(); } };
      xhr.onload = () => {
        let meta; try { meta = JSON.parse(xhr.responseText); } catch { meta = null; }
        if (xhr.status >= 200 && xhr.status < 300 && meta && meta.id) { entry.state = 'done'; entry.meta = meta; entry.pct = 100; }
        else { entry.state = 'error'; entry.error = (meta && meta.error) || `Upload failed (HTTP ${xhr.status})`; }
        renderTray();
      };
      xhr.onerror = () => { entry.state = 'error'; entry.error = 'Network interrupted'; renderTray(); };
      xhr.onabort = () => {};
      xhr.send(file);
    }
    renderTray();
  }
  function renderTray() {
    const tray = $('tray'); if (!tray) return;
    tray.classList.toggle('hidden', !pendingFiles.length);
    tray.innerHTML = pendingFiles.map((e, i) => {
      const icon = /\.apk$/i.test(e.file.name) ? '📦' : /\.(zip|rar|7z|tar|gz)$/i.test(e.file.name) ? '🗜️' : String(e.file.type).startsWith('video/') ? '🎬' : String(e.file.type).startsWith('audio/') ? '🎵' : '📄';
      const status = e.state === 'uploading' ? `<div class="chip-bar"><span style="width:${e.pct}%"></span></div><small>${e.pct}% · ${formatSize(e.loaded)} / ${formatSize(e.file.size)}</small>` : e.state === 'error' ? `<small class="chip-error-text">⚠ ${escapeHtml(e.error)}</small>` : '<small>✓ ready</small>';
      return `<div class="chip${e.state === 'error' ? ' chip-error' : ''}">${e.url ? `<img src="${e.url}" alt="">` : `<span class="chip-icon">${icon}</span>`}<div class="chip-meta"><div class="chip-name">${escapeHtml(e.file.name)}</div>${status}</div><button class="chip-x" type="button" data-x="${i}" aria-label="Remove ${escapeHtml(e.file.name)}">×</button></div>`;
    }).join('');
  }
  $('tray')?.addEventListener('click', (e) => {
    const x = e.target.closest('.chip-x'); if (!x) return;
    const i = Number(x.dataset.x); const entry = pendingFiles[i]; if (!entry) return;
    try { entry.xhr?.abort(); } catch {}
    if (entry.url) URL.revokeObjectURL(entry.url);
    pendingFiles.splice(i, 1); renderTray();
  });
  async function sendFiles() {
    if (pendingFiles.some((e) => e.state === 'uploading')) return showToast('Please wait for uploads to finish');
    const ready = pendingFiles.filter((e) => e.state === 'done');
    if (!ready.length) { pendingFiles = []; renderTray(); return; }
    const id = uuid(), caption = els.input.value.trim(), files = ready.map((e) => e.meta);
    const item = { type: 'file', kind: 'fileMsg', id, userId: identity.userId, name: identity.name, files, caption: caption || undefined, createdAt: new Date().toISOString(), localStatus: connected ? 'sending' : 'pending' };
    renderMessage(item); updateEmpty(); scrollNewest(true);
    if (send({ type: 'file', id, files, caption })) { item.localStatus = 'sending'; }
    else { item.localStatus = 'pending'; showToast('Files uploaded; the message will post automatically when reconnected.'); await dbAction('put', item); }
    pendingFiles.forEach((e) => e.url && URL.revokeObjectURL(e.url));
    pendingFiles = []; renderTray(); els.input.value = ''; resizeInput();
  }
  async function sendSticker(name) {
    const id = uuid();
    const item = { type: 'sticker', kind: 'sticker', id, userId: identity.userId, name: identity.name, src: `/stickers/${name}.gif`, createdAt: new Date().toISOString(), localStatus: connected ? 'sending' : 'pending' };
    renderMessage(item); updateEmpty(); scrollNewest(true); $('emojiPanel')?.classList.add('hidden');
    if (!send({ type: 'sticker', id, src: item.src })) { item.localStatus = 'pending'; await dbAction('put', item); showToast('Offline: sticker queued for reconnect.'); }
  }
  let pickerTab = 0;
  function buildTabs() {
    const tabs = $('emojiTabs'); if (!tabs) return;
    tabs.innerHTML = (window.LANTERN_EMOJIS || []).map((c, i) => `<button type="button" data-tab="${i}" class="${pickerTab === i ? 'on' : ''}" title="${c.cat}">${c.icon}</button>`).join('') + `<button type="button" data-tab="stickers" class="${pickerTab === 'stickers' ? 'on' : ''}" title="Animated stickers">🎟️</button>`;
  }
  function renderGrid(query = '') {
    const grid = $('emojiGrid'); if (!grid) return;
    if (pickerTab === 'stickers') { grid.className = 'emoji-grid stickers'; grid.innerHTML = STICKERS.map((n) => `<button type="button" class="sticker-tile" data-sticker="${n}" aria-label="Send ${n} sticker"><img src="/stickers/${n}.gif" alt="${n}" loading="lazy"></button>`).join(''); return; }
    grid.className = 'emoji-grid';
    const q = String(query || '').trim().toLowerCase();
    let emojis = [];
    if (q) for (const c of window.LANTERN_EMOJIS || []) for (const it of c.items) { const e = String(it).split(' ')[0], name = String(it).slice(e.length).trim().toLowerCase(); if (name.includes(q) || c.cat.toLowerCase().includes(q)) emojis.push(e); }
    else for (const it of ((window.LANTERN_EMOJIS || [])[pickerTab] || { items: [] }).items) emojis.push(String(it).split(' ')[0]);
    grid.innerHTML = emojis.map((e) => `<button type="button" data-emoji="${e}" title="${e}">${e}</button>`).join('') || '<div class="emoji-empty">No matches</div>';
  }
  function insertAtCursor(text) {
    const ta = els.input; const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? s;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e); ta.selectionStart = ta.selectionEnd = s + text.length; ta.focus(); resizeInput();
  }
  $('emojiButton').onclick = (e) => {
    e.stopPropagation(); const p = $('emojiPanel'); if (!p) return;
    const willOpen = p.classList.contains('hidden'); p.classList.toggle('hidden');
    if (willOpen) { buildTabs(); renderGrid(''); $('emojiSearch').value = ''; }
  };
  $('emojiTabs')?.addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (!b) return; pickerTab = b.dataset.tab === 'stickers' ? 'stickers' : Number(b.dataset.tab); buildTabs(); if ($('emojiSearch')) $('emojiSearch').value = ''; renderGrid(''); });
  $('emojiSearch')?.addEventListener('input', (e) => renderGrid(e.target.value));
  $('emojiGrid')?.addEventListener('click', (e) => {
    const sticker = e.target.closest('[data-sticker]'); if (sticker) return sendSticker(sticker.dataset.sticker);
    const emoji = e.target.closest('[data-emoji]'); if (emoji) insertAtCursor(emoji.dataset.emoji);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#emojiPanel') && !e.target.closest('#emojiButton')) $('emojiPanel')?.classList.add('hidden'); });
  async function initialize() {
    logStep('app:loaded', `build=feat-4; url=${location.href}; secure=${isSecureContext}; sw=${'serviceWorker' in navigator}; uuid=${typeof crypto.randomUUID === 'function' ? 'native' : 'fallback'}`);
    setConnection('reconnecting', 'Loading app configuration'); els.loading.textContent = 'Loading conversation…';
    try {
      db = await openDb(); logStep('idb:ready', db ? 'available' : 'unavailable; continue without offline queue');
      logStep('config:request', `${location.origin}/api/config`);
      const configResponse = await fetch('/api/config', { cache: 'no-store' });
      logStep('config:response', `HTTP ${configResponse.status}`);
      if (!configResponse.ok) throw new Error(`Config request returned HTTP ${configResponse.status}`);
      config = await configResponse.json(); logStep('config:parsed', `passcodeRequired=${config.passcodeRequired}`);
    } catch (error) { connected = false; logStep('config:error', `${error.name}: ${error.message}`); setConnection('offline', error.message); els.loading.classList.remove('hidden'); els.loading.textContent = `Cannot reach the laptop server at ${location.host}: ${error.message}`; showToast(`Startup failed: ${error.message}`); reportDebug(`Could not reach the laptop server at ${location.host}. Copy the log below if you need help.`); return; }
    logStep('identity:load', 'reading local device identity');
    let saved; try { saved = localStorage.getItem('lantern.user'); } catch (error) { logStep('identity:storage-error', error.message); saved = null; } if (saved) { try { identity = JSON.parse(saved); } catch (error) { logStep('identity:parse-error', error.message); } }
    if (!identity?.name) { identity = { userId: uuid(), name: '', passcode: '', token: '' }; els.displayName.value = ''; } if (!identity.userId) identity.userId = uuid(); if (!identity.name) els.displayName.value = '';
    els.passLabel.classList.toggle('hidden', !config.passcodeRequired); els.passcode.classList.toggle('hidden', !config.passcodeRequired);
    if (!identity.name || (config.passcodeRequired && !identity.passcode)) { logStep('identity:prompt', `nameMissing=${!identity.name}; passcodeRequired=${config.passcodeRequired}`); els.nameDialog.showModal(); }
    else { logStep('identity:ready', `name=${identity.name}`); try { localStorage.setItem('lantern.user', JSON.stringify(identity)); } catch (error) { logStep('identity:save-error', error.message); } await loadHistory(); logStep('ws:start', 'connecting after history load'); connect(); }
    if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').then(() => { $('pwaHint').textContent = 'Offline app shell caching is enabled on this trusted HTTPS connection.'; }).catch(() => {});
    else $('pwaHint').textContent = 'App shell caching is unavailable over plain LAN HTTP. Chat itself still works while the laptop server is reachable.';
  }
  $('nameForm').addEventListener('submit', (e) => { e.preventDefault(); const name = els.displayName.value.trim(); if (!name) return; identity.name = name; identity.passcode = els.passcode.value; identity.userId ||= uuid(); try { localStorage.setItem('lantern.user', JSON.stringify(identity)); } catch (error) { showToast(`Could not save your device name: ${error.message}`); } els.nameDialog.close(); loadHistory().then(connect); });
  els.composer.addEventListener('submit', (e) => { e.preventDefault(); if (pendingFiles.length) sendFiles(); else submitText(els.input.value); });
  els.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); els.composer.requestSubmit(); } });
  els.input.addEventListener('input', () => { resizeInput(); syncDir(els.input); send({ type: 'typing', active: true }); clearTimeout(typingTimer); typingTimer = setTimeout(() => send({ type: 'typing', active: false }), 1000); });
  $('attachButton').onclick = () => els.fileInput.click(); els.fileInput.onchange = () => { addFiles([...els.fileInput.files]); els.fileInput.value = ''; };
  $('onlineButton').onclick = () => els.online.classList.toggle('hidden'); $('menuButton').onclick = () => $('settingsDialog').showModal();
  els.messages.addEventListener('scroll', () => els.scroll.classList.toggle('hidden', nearBottom())); els.scroll.onclick = () => scrollNewest(true);
  document.addEventListener('dragover', (e) => { e.preventDefault(); if (!document.querySelector('.drag-overlay')) { const overlay = document.createElement('div'); overlay.className = 'drag-overlay'; overlay.textContent = 'Drop files to share'; overlay.id = 'dragOverlay'; document.querySelector('.app-shell').append(overlay); } });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('dragOverlay')?.remove(); }); document.addEventListener('drop', (e) => { e.preventDefault(); $('dragOverlay')?.remove(); addFiles([...(e.dataTransfer?.files || [])]); }); document.addEventListener('paste', (e) => { addFiles([...(e.clipboardData?.files || [])]); });
  window.addEventListener('beforeunload', () => { closeByUser = true; clearTimeout(retryTimer); ws?.close(); });
  initialize().catch((error) => { logStep('initialize:fatal', `${error.name}: ${error.message}`); els.loading.classList.remove('hidden'); els.loading.textContent = `Startup failed: ${error.message}`; reportDebug(`Startup failed: ${error.message}. Copy the log below if you need help.`); });
  $('copyLogButton').onclick = () => {
    const ta = $('debugText'); if (!ta) return; const ok = () => showToast('Debug log copied');
    const fallback = () => { ta.focus(); ta.select(); ta.setSelectionRange(0, ta.value.length); try { document.execCommand('copy') ? ok() : manual(); } catch { manual(); } };
    const manual = () => showToast('Copy unavailable here. Long-press the log text to copy it.');
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(ta.value).then(ok, fallback); else fallback();
  };
  $('logButton').onclick = () => { $('settingsDialog').close(); openDebugDialog('Connection log for this session.'); };
  $('clearHistoryButton').onclick = async () => {
    if (!connected) return showToast('Reconnect to the laptop before clearing history');
    $('settingsDialog').close();
    const yes = await askConfirm('Delete ALL messages and uploaded files for everyone? This cannot be undone.', { title: 'Clear chat history', okLabel: 'Delete everything' });
    if (yes) send({ type: 'clear' });
  };

  /* --- WhatsApp-style long-press action sheet (copy / share / delete) --- */
  let sheetTarget = null;
  function messagePlainText(bubble) {
    const t = bubble.querySelector('.msg-text'); if (t) return t.textContent;
    const parts = [];
    const cap = bubble.querySelector('.caption'); if (cap) parts.push(cap.textContent);
    const names = [...bubble.querySelectorAll('.file-name')].map((n) => n.textContent); parts.push(...names);
    const media = bubble.querySelector('img[src*="/api/files/"], video[src*="/api/files/"], audio[src*="/api/files/"], a[href*="/api/files/"]');
    const src = media && (media.getAttribute('src') || media.getAttribute('href'));
    if (src) { try { parts.push(new URL(src, location.origin).href); } catch { parts.push(src); } }
    return parts.join('\n');
  }
  function openSheet(bubble) {
    sheetTarget = bubble;
    $('sheetDelete').classList.toggle('hidden', !bubble.classList.contains('mine'));
    $('actionSheet').classList.remove('hidden'); $('sheetOverlay').classList.remove('hidden');
  }
  function closeSheet() { sheetTarget = null; $('actionSheet').classList.add('hidden'); $('sheetOverlay').classList.add('hidden'); }
  async function copyText(text) {
    if (!text) return showToast('Nothing to copy');
    try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return showToast('Copied'); } throw new Error('no clipboard'); }
    catch {
      const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.append(ta); ta.select();
      try { document.execCommand('copy'); showToast('Copied'); } catch { showToast('Copy unavailable — long-press the text to select it'); }
      ta.remove();
    }
  }
  $('sheetCopy').onclick = () => { const text = sheetTarget ? messagePlainText(sheetTarget) : ''; closeSheet(); copyText(text); };
  $('sheetShare').onclick = () => { const text = sheetTarget ? messagePlainText(sheetTarget) : ''; closeSheet(); if (navigator.share) navigator.share({ text }).catch(() => {}); else copyText(text); };
  $('sheetDelete').onclick = () => { const id = sheetTarget ? sheetTarget.id.slice(4) : ''; closeSheet(); if (!id) return; askConfirm('Delete this message for everyone?', { title: 'Delete message', okLabel: 'Delete' }).then((yes) => { if (yes) send({ type: 'remove', id }) || showToast('Offline: reconnect to delete messages'); }); };
  $('sheetCancel').onclick = closeSheet; $('sheetOverlay').onclick = closeSheet;
  let pressTimer = null, pressBubble = null, pressX = 0, pressY = 0;
  const clearPress = () => { clearTimeout(pressTimer); pressTimer = null; pressBubble = null; };
  const interactive = (el) => Boolean(el.closest('button, textarea, input, select'));
  els.messages.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return clearPress();
    const bubble = e.target.closest('.bubble'); if (!bubble || interactive(e.target)) return clearPress();
    pressBubble = bubble; pressX = e.touches[0].clientX; pressY = e.touches[0].clientY;
    pressTimer = setTimeout(() => { const b = pressBubble; clearPress(); if (b) { if (navigator.vibrate) { try { navigator.vibrate(25); } catch {} } openSheet(b); } }, 500);
  }, { passive: true });
  els.messages.addEventListener('touchmove', (e) => { if (pressBubble && e.touches.length === 1 && (Math.abs(e.touches[0].clientX - pressX) > 10 || Math.abs(e.touches[0].clientY - pressY) > 10)) clearPress(); }, { passive: true });
  els.messages.addEventListener('touchend', clearPress, { passive: true });
  els.messages.addEventListener('touchcancel', clearPress, { passive: true });
  els.messages.addEventListener('contextmenu', (e) => { const bubble = e.target.closest('.bubble'); if (!bubble || interactive(e.target)) return; e.preventDefault(); openSheet(bubble); });
})();
