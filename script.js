(() => {
  'use strict';

  const API_URL = 'https://script.google.com/macros/s/AKfycbxlSZS2VpaUdAagVqeipAejradEK_TeVO9l687gyQdnctklWGgcCXmMMQxIKGlMy-bj/exec';
  const GOOGLE_CLIENT_ID = '399222596717-ljv56e4s1lp1db8g68tp6rmrg05boafb.apps.googleusercontent.com';
  const TOKEN_KEY = '1k_access_token';
  const WORKSPACE_CACHE_KEY = '1k_access_workspace_cache_v1';

  let googleTokenClient = null;

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null,
    users: [],
    items: [],
    fileServerUrl: '',
    currentFolderId: null,
    nfTagged: [],
    nnTagged: [],
    ufTagged: [],
    ufFile: null,
    editingNoteId: null,
    viewingFileId: null,
    accessItemId: null,
    pendingMutations: 0,
    uploadTicketPromise: null,
    uploadTicketFolderId: null,
  };

  const tempIdMap = new Map();
  const tempIdWaiters = new Map();
  let preconnectedFileOrigin = '';

  function preconnectFileServer(url) {
    if (!url) return;
    try {
      const origin = new URL(url).origin;
      if (origin === preconnectedFileOrigin) return;
      preconnectedFileOrigin = origin;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      link.crossOrigin = 'anonymous';
      document.head.appendChild(link);
    } catch (_) {}
  }

  async function resolveRealId(id) {
    if (!String(id || '').startsWith('tmp_')) return id;
    if (tempIdMap.has(id)) return tempIdMap.get(id);
    if (tempIdWaiters.has(id)) {
      await tempIdWaiters.get(id);
      return tempIdMap.get(id) || id;
    }
    return id;
  }

  function prefetchUploadTicket(folderId) {
    const fid = folderId || '';
    state.uploadTicketFolderId = fid;
    state.uploadTicketPromise = api('getUploadTicket', { parentId: fid }).catch((err) => {
      state.uploadTicketPromise = null;
      throw err;
    });
  }

  /* ===========================
   * Utilities
   * =========================== */

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatRelativeTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const diff = Math.max(0, Date.now() - n);
    const min = 60 * 1000;
    const hr = 60 * min;
    const day = 24 * hr;
    if (diff < min) return 'Just now';
    if (diff < hr) return Math.floor(diff / min) + 'm ago';
    if (diff < day) return Math.floor(diff / hr) + 'h ago';
    if (diff < 30 * day) return Math.floor(diff / day) + 'd ago';
    return new Date(n).toLocaleDateString();
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
    return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function isImageMime(mime, name) {
    if (String(mime || '').startsWith('image/')) return true;
    return /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(String(name || ''));
  }

  function isVideoMime(mime, name) {
    if (String(mime || '').startsWith('video/')) return true;
    return /\.(mp4|mov|webm|m4v|mkv)$/i.test(String(name || ''));
  }

  function isAudioMime(mime, name) {
    if (String(mime || '').startsWith('audio/')) return true;
    return /\.(mp3|wav|flac|m4a|ogg|aac)$/i.test(String(name || ''));
  }

  function getFileExt(name) {
    const m = String(name || '').match(/\.([a-z0-9]{1,5})$/i);
    return m ? m[1].toUpperCase() : 'FILE';
  }

  function uploadBinaryWithProgress(uploadUrl, file, ticket, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.setRequestHeader('X-Upload-File-Id', ticket.fileId);
      xhr.setRequestHeader('X-Upload-Exp', ticket.exp);
      xhr.setRequestHeader('X-Upload-Sig', ticket.sig);
      xhr.setRequestHeader('X-Upload-Name', encodeURIComponent(file.name));
      xhr.setRequestHeader('X-Upload-Mime', file.type || 'application/octet-stream');

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && typeof onProgress === 'function') {
          onProgress(Math.round((e.loaded / e.total) * 100));
        }
      };

      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
            resolve(data);
          } else {
            reject(new Error(data.error || `Upload failed (HTTP ${xhr.status})`));
          }
        } catch (_) {
          reject(new Error(`Upload failed (HTTP ${xhr.status})`));
        }
      };

      xhr.onerror = () => reject(new Error('Could not reach local file server.'));
      xhr.send(file);
    });
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function setAuthError(msg) {
    const el = document.getElementById('auth-error');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function getUser(id) {
    return state.users.find((u) => u.id === id) || null;
  }

  async function api(action, payload = {}) {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: state.token, ...payload }),
    });
    const data = await res.json();
    if (!data.ok) {
      if (data.code === 'UNAUTHORIZED') {
        clearSession();
      }
      throw new Error(data.error || 'Request failed');
    }
    return data;
  }

  function loadCachedWorkspace() {
    try {
      const raw = localStorage.getItem(WORKSPACE_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.token !== state.token || !Array.isArray(parsed.items)) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function saveWorkspaceCache() {
    if (!state.token || !state.user) return;
    try {
      localStorage.setItem(
        WORKSPACE_CACHE_KEY,
        JSON.stringify({
          token: state.token,
          savedAt: Date.now(),
          user: state.user,
          users: state.users,
          items: state.items,
          fileServerUrl: state.fileServerUrl,
        })
      );
    } catch (_) {}
  }

  function clearWorkspaceCache() {
    try {
      localStorage.removeItem(WORKSPACE_CACHE_KEY);
    } catch (_) {}
  }

  function clearSession() {
    state.token = '';
    state.user = null;
    state.users = [];
    state.items = [];
    state.currentFolderId = null;
    localStorage.removeItem(TOKEN_KEY);
    clearWorkspaceCache();
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        window.google.accounts.id.disableAutoSelect();
      } catch (_) {}
    }
    showAuthScreen();
  }

  /* ===========================
   * Gmail Sign-In (Google OAuth)
   * =========================== */

  function initGoogleSignIn() {
    if (googleTokenClient || !GOOGLE_CLIENT_ID) return;
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      googleTokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: 'openid email profile',
        callback: async (tokenResponse) => {
          const btn = document.getElementById('btn-google-signin');
          const label = document.getElementById('btn-google-signin-label');
          if (!tokenResponse || tokenResponse.error || !tokenResponse.access_token) {
            if (tokenResponse && tokenResponse.error !== 'popup_closed_by_user') {
              setAuthError('Gmail sign-in cancelled or failed.');
            }
            return;
          }
          try {
            setAuthError('');
            btn.disabled = true;
            label.textContent = 'Signing in...';
            const res = await api('googleLogin', { accessToken: tokenResponse.access_token });
            state.token = res.token;
            localStorage.setItem(TOKEN_KEY, res.token);
            if (Array.isArray(res.items)) {
              state.user = res.user;
              state.users = res.users || [];
              state.items = res.items;
              state.fileServerUrl = res.fileServerUrl || '';
              saveWorkspaceCache();
              showAppShell();
              renderWorkspace();
            } else {
              await loadWorkspace();
            }
          } catch (err) {
            setAuthError(err.message || 'Sign-in failed.');
          } finally {
            btn.disabled = false;
            label.textContent = 'Sign in with Gmail';
          }
        },
      });
    }
  }

  function triggerGoogleSignIn() {
    setAuthError('');
    initGoogleSignIn();
    if (!googleTokenClient) {
      setAuthError('Google Sign-In is still loading. Tap again in a second.');
      return;
    }
    googleTokenClient.requestAccessToken({ prompt: 'select_account' });
  }

  /* ===========================
   * Screen Visibility
   * =========================== */

  function showAuthScreen() {
    document.getElementById('app-shell').classList.add('hidden');
    document.getElementById('auth-screen').classList.remove('hidden');
    setAuthError('');
  }

  function showAppShell() {
    document.getElementById('auth-screen').classList.add('hidden');
    document.getElementById('app-shell').classList.remove('hidden');
  }

  /* ===========================
   * Folder Hierarchy & Rendering
   * =========================== */

  function getAccessibleFolderIds() {
    const set = new Set();
    state.items.forEach((item) => {
      if (item.type === 'folder') set.add(item.id);
    });
    return set;
  }

  function getFolderPath(folderId) {
    const path = [];
    const byId = new Map(state.items.filter((x) => x.type === 'folder').map((f) => [f.id, f]));
    let curr = byId.get(folderId);
    const seen = new Set();
    while (curr && !seen.has(curr.id)) {
      seen.add(curr.id);
      path.unshift(curr);
      curr = curr.parentId ? byId.get(curr.parentId) : null;
    }
    return path;
  }

  function renderBreadcrumbs() {
    const el = document.getElementById('breadcrumbs');
    const brandName = document.getElementById('brand-name');
    const path = state.currentFolderId ? getFolderPath(state.currentFolderId) : [];

    if (!path.length) {
      if (brandName) brandName.textContent = '1K Access';
      el.innerHTML = '';
      return;
    }

    const current = path[path.length - 1];
    if (brandName) brandName.textContent = current.name || '1K Access';

    const ancestors = path.slice(0, -1);
    if (!ancestors.length) {
      el.innerHTML = '';
      return;
    }

    el.innerHTML = ancestors
      .map((f) => {
        return `<span class="crumb-sep">/</span>
          <button type="button" data-crumb="${escapeHtml(f.id)}" class="crumb-btn">${escapeHtml(f.name)}</button>`;
      })
      .join('');

    el.querySelectorAll('[data-crumb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.currentFolderId = btn.dataset.crumb;
        renderWorkspace();
      });
    });
  }

  function renderTagControl(item) {
    if (!item.taggedIds || item.taggedIds.length === 0) {
      return `<button type="button" data-manage-access="${escapeHtml(item.id)}" class="tag-icon-btn" title="Tag people">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="8.5" cy="7" r="4"></circle><line x1="20" y1="8" x2="20" y2="14"></line><line x1="23" y1="11" x2="17" y2="11"></line></svg>
      </button>`;
    }
    const handles = item.taggedIds
      .map((id) => getUser(id)?.handle)
      .filter(Boolean)
      .slice(0, 2)
      .join(', ');
    const extra = item.taggedIds.length > 2 ? ` +${item.taggedIds.length - 2}` : '';
    return `<button type="button" data-manage-access="${escapeHtml(item.id)}" class="tag-pill-btn" title="Manage tagged people">
      <span class="tag-pill">${escapeHtml(handles || item.taggedIds.length + ' tagged')}${extra}</span>
    </button>`;
  }

  function renderFileCard(item, timeStr) {
    const isImg = isImageMime(item.mimeType, item.name);
    const isVid = isVideoMime(item.mimeType, item.name);
    const ext = getFileExt(item.name);

    let mediaHtml = '';
    if (isImg && (item.thumbUrl || item.fileUrl)) {
      const imgSrc = item.thumbUrl || item.fileUrl;
      mediaHtml = `<div class="file-thumb-wrap">
        <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(item.name)}" class="file-thumb-img" loading="lazy" decoding="async" />
      </div>`;
    } else if (isVid) {
      mediaHtml = `<div class="file-thumb-wrap">
        <div class="file-play-circle">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
        </div>
        <span class="file-media-badge">${escapeHtml(ext)}</span>
      </div>`;
    } else {
      mediaHtml = `<div class="folder-icon-box">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#d8dadc" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>
      </div>`;
    }

    return `
      <article data-open-file="${escapeHtml(item.id)}" class="tactile-card">
        <div>
          ${mediaHtml}
          <h3 class="card-title">${escapeHtml(item.name)}</h3>
          <div class="card-meta">${escapeHtml(formatBytes(item.size))}</div>
        </div>
        <div class="card-footer">
          <div class="card-footer-left">${renderTagControl(item)}</div>
          <span class="card-time">${escapeHtml(timeStr)}</span>
        </div>
      </article>
    `;
  }

  function renderWorkspace() {
    renderBreadcrumbs();
    const isInsideFolder = Boolean(state.currentFolderId);
    const newFileBtn = document.getElementById('btn-new-file');
    if (newFileBtn) {
      newFileBtn.classList.toggle('hidden', !isInsideFolder);
    }

    const accessibleFolders = getAccessibleFolderIds();

    const visible = state.items
      .filter((item) => {
        if (state.currentFolderId === null) {
          return !item.parentId || !accessibleFolders.has(item.parentId);
        }
        return item.parentId === state.currentFolderId;
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    const grid = document.getElementById('items-grid');
    const empty = document.getElementById('empty-state');
    const emptyCopy = empty.querySelector('.empty-copy');
    if (emptyCopy) {
      emptyCopy.textContent = isInsideFolder
        ? 'Create a folder, note, or upload a file to get started.'
        : 'Create a folder or note to get started.';
    }

    if (!visible.length) {
      grid.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }

    empty.classList.add('hidden');
    grid.innerHTML = visible
      .map((item) => {
        const timeStr = formatRelativeTime(item.createdAt);
        if (item.type === 'folder') {
          const childCount = state.items.filter((x) => x.parentId === item.id).length;
          return `
            <div data-open-folder="${escapeHtml(item.id)}" class="tactile-card">
              <div>
                <div class="folder-icon-box">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#d8dadc" stroke-width="1.7"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
                </div>
                <h3 class="card-title">${escapeHtml(item.name)}</h3>
                <div class="card-meta">${childCount} ${childCount === 1 ? 'item' : 'items'}</div>
              </div>
              <div class="card-footer">
                <div class="card-footer-left">${renderTagControl(item)}</div>
                <span class="card-time">${escapeHtml(timeStr)}</span>
              </div>
            </div>
          `;
        }

        if (item.type === 'file') {
          return renderFileCard(item, timeStr);
        }

        return `
          <article data-open-note="${escapeHtml(item.id)}" class="tactile-card">
            <div>
              <h3 class="card-title">${escapeHtml(item.title || 'Untitled')}</h3>
              <p class="card-body">${escapeHtml(item.body)}</p>
            </div>
            <div class="card-footer">
              <div class="card-footer-left">${renderTagControl(item)}</div>
              <span class="card-time">${escapeHtml(timeStr)}</span>
            </div>
          </article>
        `;
      })
      .join('');

    grid.querySelectorAll('[data-open-folder]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-manage-access]')) return;
        state.currentFolderId = card.dataset.openFolder;
        renderWorkspace();
      });
    });

    grid.querySelectorAll('[data-open-note]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-manage-access]')) return;
        openNoteModal(card.dataset.openNote);
      });
    });

    grid.querySelectorAll('[data-open-file]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-manage-access]')) return;
        openFileViewer(card.dataset.openFile);
      });
    });

    grid.querySelectorAll('[data-manage-access]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAccessModal(btn.dataset.manageAccess);
      });
    });
  }

  /* ===========================
   * Modals
   * =========================== */

  function renderTagSelector(containerId, selectedIds, onToggle) {
    const el = document.getElementById(containerId);
    const others = state.users.filter((u) => state.user && u.id !== state.user.id);
    if (!others.length) {
      el.innerHTML = '<span class="muted-hint">No other users signed in yet.</span>';
      return;
    }
    el.innerHTML = others
      .map((u) => {
        const selected = selectedIds.includes(u.id);
        return `<button type="button" data-tag-uid="${escapeHtml(u.id)}" class="tag-option-btn ${selected ? 'tag-option-btn-active' : ''}">${escapeHtml(u.handle)}</button>`;
      })
      .join('');

    el.querySelectorAll('[data-tag-uid]').forEach((btn) => {
      btn.addEventListener('click', () => onToggle(btn.dataset.tagUid));
    });
  }

  function openNoteModal(noteId) {
    const note = state.items.find((x) => x.type === 'note' && x.id === noteId);
    if (!note) return;
    state.editingNoteId = noteId;

    document.getElementById('nm-title').value = note.title || '';
    document.getElementById('nm-body').value = note.body || '';

    const accessBtn = document.getElementById('nm-access-btn');
    accessBtn.textContent = note.taggedIds.length ? `Tagged (${note.taggedIds.length})` : 'Tag people';
    accessBtn.onclick = () => {
      closeModal('note-modal');
      openAccessModal(note.id);
    };

    const delBtn = document.getElementById('nm-delete-btn');
    const isCreator = state.user && note.creatorId === state.user.id;
    delBtn.classList.toggle('hidden', !isCreator);
    delBtn.onclick = async () => {
      const idx = state.items.findIndex((x) => x.id === note.id);
      const snapshot = idx !== -1 ? state.items[idx] : null;
      state.items = state.items.filter((x) => x.id !== note.id);
      saveWorkspaceCache();
      closeModal('note-modal');
      renderWorkspace();
      showToast('Note deleted');

      state.pendingMutations++;
      try {
        const realId = await resolveRealId(note.id);
        await api('deleteNote', { id: realId });
      } catch (err) {
        if (snapshot && !state.items.some((x) => x.id === snapshot.id)) {
          state.items.splice(Math.min(idx, state.items.length), 0, snapshot);
          saveWorkspaceCache();
          renderWorkspace();
        }
        showToast('Delete failed: ' + err.message);
      } finally {
        state.pendingMutations = Math.max(0, state.pendingMutations - 1);
      }
    };

    document.getElementById('note-modal').classList.remove('hidden');
  }

  function openFileViewer(fileId) {
    const file = state.items.find((x) => x.type === 'file' && x.id === fileId);
    if (!file) return;
    state.viewingFileId = fileId;

    document.getElementById('fv-title').textContent = file.name;
    document.getElementById('fv-meta').textContent = `${formatBytes(file.size)} • ${formatRelativeTime(file.createdAt)}`;

    const stage = document.getElementById('fv-stage');
    if (!file.fileUrl) {
      stage.innerHTML = `<div class="empty-state"><div class="empty-title">File server offline</div></div>`;
    } else if (isImageMime(file.mimeType, file.name)) {
      stage.innerHTML = `<img src="${escapeHtml(file.fileUrl)}" alt="${escapeHtml(file.name)}" class="file-viewer-img" />`;
    } else if (isVideoMime(file.mimeType, file.name)) {
      stage.innerHTML = `<video controls playsinline preload="metadata" class="file-viewer-video" src="${escapeHtml(file.fileUrl)}"></video>`;
    } else if (isAudioMime(file.mimeType, file.name)) {
      stage.innerHTML = `<div style="padding: 32px; width: 100%;"><audio controls style="width: 100%;" src="${escapeHtml(file.fileUrl)}"></audio></div>`;
    } else {
      stage.innerHTML = `<iframe src="${escapeHtml(file.fileUrl)}" class="file-viewer-iframe"></iframe>`;
    }

    const downloadBtn = document.getElementById('fv-download-btn');
    downloadBtn.href = file.downloadUrl || '#';
    downloadBtn.setAttribute('download', file.name || 'file');

    const accessBtn = document.getElementById('fv-access-btn');
    accessBtn.textContent = file.taggedIds.length ? `Tagged (${file.taggedIds.length})` : 'Tag people';
    accessBtn.onclick = () => {
      closeModal('file-viewer-modal');
      openAccessModal(file.id);
    };

    const delBtn = document.getElementById('fv-delete-btn');
    const isCreator = state.user && file.creatorId === state.user.id;
    delBtn.classList.toggle('hidden', !isCreator);
    delBtn.onclick = async () => {
      if (!confirm(`Delete "${file.name}"?`)) return;
      const idx = state.items.findIndex((x) => x.id === file.id);
      const snapshot = idx !== -1 ? state.items[idx] : null;
      state.items = state.items.filter((x) => x.id !== file.id);
      saveWorkspaceCache();
      closeModal('file-viewer-modal');
      renderWorkspace();
      showToast('File deleted');

      state.pendingMutations++;
      try {
        const realId = await resolveRealId(file.id);
        await api('deleteFile', { id: realId });
      } catch (err) {
        if (snapshot && !state.items.some((x) => x.id === snapshot.id)) {
          state.items.splice(Math.min(idx, state.items.length), 0, snapshot);
          saveWorkspaceCache();
          renderWorkspace();
        }
        showToast('Delete failed: ' + err.message);
      } finally {
        state.pendingMutations = Math.max(0, state.pendingMutations - 1);
      }
    };

    document.getElementById('file-viewer-modal').classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
    if (id === 'file-viewer-modal') {
      document.getElementById('fv-stage').innerHTML = '';
    }
  }

  function openAccessModal(itemId) {
    const item = state.items.find((x) => x.id === itemId);
    if (!item) return;
    state.accessItemId = itemId;

    const owner = getUser(item.creatorId);
    const isCreator = state.user && item.creatorId === state.user.id;

    document.getElementById('am-item-title').textContent = item.type === 'note' ? item.title : item.name;
    document.getElementById('am-owner-name').textContent = owner ? `${owner.name} (${owner.handle})` : 'Creator';
    document.getElementById('am-readonly-hint').classList.toggle('hidden', isCreator);

    const folderActions = document.getElementById('am-folder-actions');
    folderActions.classList.toggle('hidden', !(item.type === 'folder' && isCreator));

    const delFolderBtn = document.getElementById('am-delete-folder');
    delFolderBtn.onclick = async () => {
      if (!confirm(`Delete folder "${item.name}" and everything inside it?`)) return;
      const removedFolderIds = new Set([item.id]);
      let added = true;
      while (added) {
        added = false;
        state.items.forEach((x) => {
          if (x.type === 'folder' && !removedFolderIds.has(x.id) && removedFolderIds.has(x.parentId)) {
            removedFolderIds.add(x.id);
            added = true;
          }
        });
      }
      const prevItems = state.items.slice();
      const prevFolderId = state.currentFolderId;
      state.items = state.items.filter((x) => !removedFolderIds.has(x.id) && !removedFolderIds.has(x.parentId));
      saveWorkspaceCache();
      closeModal('access-modal');
      if (removedFolderIds.has(state.currentFolderId)) state.currentFolderId = null;
      renderWorkspace();
      showToast('Folder deleted');

      state.pendingMutations++;
      try {
        const realId = await resolveRealId(item.id);
        await api('deleteFolder', { id: realId });
      } catch (err) {
        state.items = prevItems;
        state.currentFolderId = prevFolderId;
        saveWorkspaceCache();
        renderWorkspace();
        showToast('Delete failed: ' + err.message);
      } finally {
        state.pendingMutations = Math.max(0, state.pendingMutations - 1);
      }
    };

    const list = document.getElementById('am-users-list');
    const candidates = state.users.filter((u) => u.id !== item.creatorId);

    if (!candidates.length) {
      list.innerHTML = '<span class="muted-hint">No other users signed in yet.</span>';
    } else {
      list.innerHTML = candidates
        .map((u) => {
          const tagged = item.taggedIds.includes(u.id);
          return `
            <div class="user-access-row">
              <span>${escapeHtml(u.name)}<span class="user-handle-muted">${escapeHtml(u.handle)}</span></span>
              <button type="button" data-toggle-access="${escapeHtml(u.id)}" ${isCreator ? '' : 'disabled'} class="tag-option-btn ${tagged ? 'tag-option-btn-active' : ''}">
                ${tagged ? 'Tagged' : 'Tag'}
              </button>
            </div>
          `;
        })
        .join('');

      if (isCreator) {
        list.querySelectorAll('[data-toggle-access]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const uid = btn.dataset.toggleAccess;
            const prevTagged = item.taggedIds.slice();
            const nextTagged = item.taggedIds.includes(uid)
              ? item.taggedIds.filter((x) => x !== uid)
              : [...item.taggedIds, uid];

            item.taggedIds = nextTagged;
            saveWorkspaceCache();
            openAccessModal(itemId);
            renderWorkspace();

            state.pendingMutations++;
            try {
              const realId = await resolveRealId(item.id);
              const res = await api('updateAccess', {
                type: item.type,
                id: realId,
                taggedIds: nextTagged,
              });
              item.taggedIds = res.taggedIds || nextTagged;
              saveWorkspaceCache();
              renderWorkspace();
            } catch (err) {
              item.taggedIds = prevTagged;
              saveWorkspaceCache();
              if (!document.getElementById('access-modal').classList.contains('hidden') && state.accessItemId === itemId) {
                openAccessModal(itemId);
              }
              renderWorkspace();
              showToast(err.message);
            } finally {
              state.pendingMutations = Math.max(0, state.pendingMutations - 1);
            }
          });
        });
      }
    }

    document.getElementById('access-modal').classList.remove('hidden');
  }

  /* ===========================
   * Data Loading
   * =========================== */

  async function loadWorkspace({ silent = false } = {}) {
    const loading = document.getElementById('loading-state');
    const grid = document.getElementById('items-grid');
    const empty = document.getElementById('empty-state');
    if (!silent) {
      loading.classList.remove('hidden');
      grid.innerHTML = '';
      empty.classList.add('hidden');
    }
    try {
      const data = await api('bootstrap');
      state.user = data.user;
      state.users = data.users || [];
      state.fileServerUrl = data.fileServerUrl || '';
      preconnectFileServer(state.fileServerUrl);
      if (state.pendingMutations === 0 || !silent) {
        state.items = data.items || [];
        if (state.currentFolderId && !state.items.some((x) => x.type === 'folder' && x.id === state.currentFolderId)) {
          state.currentFolderId = null;
        }
        saveWorkspaceCache();
        showAppShell();
        renderWorkspace();
      }
    } catch (err) {
      if (state.token && !silent) {
        showToast(err.message);
      }
    } finally {
      if (!silent) {
        loading.classList.add('hidden');
      }
    }
  }

  /* ===========================
   * Event Bindings
   * =========================== */

  document.getElementById('btn-google-signin').addEventListener('click', triggerGoogleSignIn);

  document.getElementById('brand-home').addEventListener('click', () => {
    state.currentFolderId = null;
    renderWorkspace();
  });

  document.getElementById('btn-logout').addEventListener('click', async () => {
    try {
      await api('logout');
    } catch (_) {}
    clearSession();
  });

  // New Folder
  function renderNfTags() {
    renderTagSelector('nf-tag-options', state.nfTagged, (uid) => {
      state.nfTagged = state.nfTagged.includes(uid)
        ? state.nfTagged.filter((x) => x !== uid)
        : [...state.nfTagged, uid];
      renderNfTags();
    });
  }

  document.getElementById('btn-new-folder').addEventListener('click', () => {
    state.nfTagged = [];
    document.getElementById('nf-name').value = '';
    renderNfTags();
    document.getElementById('folder-modal').classList.remove('hidden');
    document.getElementById('nf-name').focus();
  });

  document.getElementById('nf-create').addEventListener('click', async () => {
    const name = document.getElementById('nf-name').value.trim();
    if (!name) return;
    const parentId = state.currentFolderId || null;
    const taggedIds = state.nfTagged.slice();
    const now = Date.now();
    const tempId = 'tmp_f_' + now + '_' + Math.random().toString(36).slice(2, 6);
    const optimistic = {
      id: tempId,
      type: 'folder',
      name,
      parentId,
      creatorId: state.user ? state.user.id : '',
      taggedIds,
      createdAt: now,
      updatedAt: now,
    };

    state.items.unshift(optimistic);
    saveWorkspaceCache();
    closeModal('folder-modal');
    renderWorkspace();

    state.pendingMutations++;
    let resolveWaiter;
    tempIdWaiters.set(tempId, new Promise((r) => { resolveWaiter = r; }));
    try {
      const realParentId = parentId ? await resolveRealId(parentId) : '';
      const res = await api('createFolder', {
        name,
        parentId: realParentId,
        taggedIds,
      });
      tempIdMap.set(tempId, res.item.id);
      const idx = state.items.findIndex((x) => x.id === tempId);
      if (idx !== -1) {
        state.items[idx] = { ...res.item, taggedIds: state.items[idx].taggedIds };
      }
      if (state.currentFolderId === tempId) state.currentFolderId = res.item.id;
      state.items.forEach((x) => {
        if (x.parentId === tempId) x.parentId = res.item.id;
      });
      saveWorkspaceCache();
      renderWorkspace();
    } catch (err) {
      state.items = state.items.filter((x) => x.id !== tempId);
      if (state.currentFolderId === tempId) state.currentFolderId = parentId;
      saveWorkspaceCache();
      renderWorkspace();
      showToast(err.message);
    } finally {
      if (resolveWaiter) resolveWaiter();
      tempIdWaiters.delete(tempId);
      state.pendingMutations = Math.max(0, state.pendingMutations - 1);
    }
  });

  // New Note
  function renderNnTags() {
    renderTagSelector('nn-tag-options', state.nnTagged, (uid) => {
      state.nnTagged = state.nnTagged.includes(uid)
        ? state.nnTagged.filter((x) => x !== uid)
        : [...state.nnTagged, uid];
      renderNnTags();
    });
  }

  document.getElementById('btn-new-note').addEventListener('click', () => {
    state.nnTagged = [];
    document.getElementById('nn-title').value = '';
    document.getElementById('nn-body').value = '';
    renderNnTags();
    document.getElementById('new-note-modal').classList.remove('hidden');
    document.getElementById('nn-title').focus();
  });

  document.getElementById('nn-create').addEventListener('click', async () => {
    const title = document.getElementById('nn-title').value.trim();
    const body = document.getElementById('nn-body').value.trim();
    if (!title && !body) return;
    const parentId = state.currentFolderId || null;
    const taggedIds = state.nnTagged.slice();
    const now = Date.now();
    const tempId = 'tmp_n_' + now + '_' + Math.random().toString(36).slice(2, 6);
    const optimistic = {
      id: tempId,
      type: 'note',
      title: title || 'Untitled',
      body,
      parentId,
      creatorId: state.user ? state.user.id : '',
      taggedIds,
      createdAt: now,
      updatedAt: now,
    };

    state.items.unshift(optimistic);
    saveWorkspaceCache();
    closeModal('new-note-modal');
    renderWorkspace();

    state.pendingMutations++;
    let resolveWaiter;
    tempIdWaiters.set(tempId, new Promise((r) => { resolveWaiter = r; }));
    try {
      const realParentId = parentId ? await resolveRealId(parentId) : '';
      const res = await api('createNote', {
        title,
        body,
        parentId: realParentId,
        taggedIds,
      });
      tempIdMap.set(tempId, res.item.id);
      const idx = state.items.findIndex((x) => x.id === tempId);
      if (idx !== -1) {
        const cur = state.items[idx];
        state.items[idx] = { ...res.item, title: cur.title, body: cur.body, taggedIds: cur.taggedIds };
      }
      if (state.editingNoteId === tempId) state.editingNoteId = res.item.id;
      saveWorkspaceCache();
      renderWorkspace();
    } catch (err) {
      state.items = state.items.filter((x) => x.id !== tempId);
      saveWorkspaceCache();
      renderWorkspace();
      showToast(err.message);
    } finally {
      if (resolveWaiter) resolveWaiter();
      tempIdWaiters.delete(tempId);
      state.pendingMutations = Math.max(0, state.pendingMutations - 1);
    }
  });

  // Upload File (Direct to Local Server via Cloudflare Tunnel)
  function renderUfTags() {
    renderTagSelector('uf-tag-options', state.ufTagged, (uid) => {
      state.ufTagged = state.ufTagged.includes(uid)
        ? state.ufTagged.filter((x) => x !== uid)
        : [...state.ufTagged, uid];
      renderUfTags();
    });
  }

  function resetUploadModal() {
    state.ufTagged = [];
    state.ufFile = null;
    document.getElementById('uf-input').value = '';
    document.getElementById('uf-file-label').textContent = 'Choose an image, MP4, or file';
    document.getElementById('uf-file-meta').textContent = 'Stored on your local server';
    document.getElementById('uf-progress-wrap').classList.add('hidden');
    document.getElementById('uf-progress-bar').style.width = '0%';
    document.getElementById('uf-upload').disabled = true;
    document.getElementById('uf-upload').textContent = 'Upload';
    renderUfTags();
  }

  document.getElementById('btn-new-file').addEventListener('click', () => {
    if (!state.currentFolderId) {
      showToast('Open a folder to upload files.');
      return;
    }
    resetUploadModal();
    document.getElementById('upload-file-modal').classList.remove('hidden');
    // Pre-fetch upload ticket while user chooses a file so Upload starts immediately
    resolveRealId(state.currentFolderId).then((realFolderId) => {
      prefetchUploadTicket(realFolderId);
    });
  });

  document.getElementById('uf-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) {
      state.ufFile = null;
      document.getElementById('uf-upload').disabled = true;
      return;
    }
    state.ufFile = file;
    document.getElementById('uf-file-label').textContent = file.name;
    document.getElementById('uf-file-meta').textContent = formatBytes(file.size);
    document.getElementById('uf-upload').disabled = false;
  });

  document.getElementById('uf-upload').addEventListener('click', async () => {
    if (!state.ufFile || !state.currentFolderId) return;
    const file = state.ufFile;
    const parentId = state.currentFolderId;
    const taggedIds = state.ufTagged.slice();
    const btn = document.getElementById('uf-upload');
    const progWrap = document.getElementById('uf-progress-wrap');
    const progBar = document.getElementById('uf-progress-bar');
    try {
      btn.disabled = true;
      btn.textContent = 'Preparing...';
      const realParentId = await resolveRealId(parentId);
      let ticket;
      if (state.uploadTicketPromise && state.uploadTicketFolderId === realParentId) {
        const p = state.uploadTicketPromise;
        state.uploadTicketPromise = null;
        try {
          ticket = await p;
        } catch (_) {
          ticket = await api('getUploadTicket', { parentId: realParentId });
        }
      } else {
        ticket = await api('getUploadTicket', { parentId: realParentId });
      }

      progWrap.classList.remove('hidden');
      progBar.style.width = '0%';
      btn.textContent = 'Uploading 0%';

      const uploaded = await uploadBinaryWithProgress(ticket.uploadUrl, file, ticket, (pct) => {
        progBar.style.width = pct + '%';
        btn.textContent = `Uploading ${pct}%`;
      });

      // Immediately show uploaded file in workspace while registerFile syncs in background
      const localPreviewUrl = isImageMime(file.type, file.name) ? URL.createObjectURL(file) : '';
      const now = Date.now();
      const optimisticFile = {
        id: ticket.fileId,
        type: 'file',
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: uploaded.size || file.size,
        fileUrl: localPreviewUrl,
        thumbUrl: localPreviewUrl,
        downloadUrl: localPreviewUrl,
        parentId: realParentId || null,
        creatorId: state.user ? state.user.id : '',
        taggedIds,
        createdAt: now,
        updatedAt: now,
      };
      state.items.unshift(optimisticFile);
      closeModal('upload-file-modal');
      renderWorkspace();
      showToast('File uploaded');

      state.pendingMutations++;
      try {
        const res = await api('registerFile', {
          fileId: ticket.fileId,
          name: file.name,
          mimeType: file.type || 'application/octet-stream',
          size: uploaded.size || file.size,
          parentId: realParentId || '',
          taggedIds,
        });
        const idx = state.items.findIndex((x) => x.id === ticket.fileId);
        if (idx !== -1) {
          state.items[idx] = { ...res.item, taggedIds: state.items[idx].taggedIds };
        }
        if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
        saveWorkspaceCache();
        renderWorkspace();
      } catch (regErr) {
        state.items = state.items.filter((x) => x.id !== ticket.fileId);
        if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
        saveWorkspaceCache();
        renderWorkspace();
        showToast('Save failed: ' + regErr.message);
      } finally {
        state.pendingMutations = Math.max(0, state.pendingMutations - 1);
      }
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
      btn.textContent = 'Upload';
    }
  });

  // Save Note
  document.getElementById('nm-save-btn').addEventListener('click', async () => {
    const note = state.items.find((x) => x.type === 'note' && x.id === state.editingNoteId);
    if (!note) return;
    const title = document.getElementById('nm-title').value.trim() || 'Untitled';
    const body = document.getElementById('nm-body').value;
    const prev = { title: note.title, body: note.body, updatedAt: note.updatedAt };

    note.title = title;
    note.body = body;
    note.updatedAt = Date.now();
    saveWorkspaceCache();
    closeModal('note-modal');
    renderWorkspace();

    state.pendingMutations++;
    try {
      const realId = await resolveRealId(note.id);
      await api('updateNote', { id: realId, title, body });
    } catch (err) {
      note.title = prev.title;
      note.body = prev.body;
      note.updatedAt = prev.updatedAt;
      saveWorkspaceCache();
      renderWorkspace();
      showToast('Save failed: ' + err.message);
    } finally {
      state.pendingMutations = Math.max(0, state.pendingMutations - 1);
    }
  });

  // Close Modals
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeModal(btn.dataset.close);
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ['folder-modal', 'new-note-modal', 'upload-file-modal', 'note-modal', 'file-viewer-modal', 'access-modal'].forEach(closeModal);
    }
  });

  // Init
  initGoogleSignIn();
  window.addEventListener('load', initGoogleSignIn);
  if (state.token) {
    const cached = loadCachedWorkspace();
    if (cached) {
      state.user = cached.user;
      state.users = cached.users || [];
      state.items = cached.items || [];
      state.fileServerUrl = cached.fileServerUrl || '';
      preconnectFileServer(state.fileServerUrl);
      showAppShell();
      renderWorkspace();
      loadWorkspace({ silent: true });
    } else {
      showAppShell();
      loadWorkspace({ silent: false });
    }
  } else {
    showAuthScreen();
  }
})();
