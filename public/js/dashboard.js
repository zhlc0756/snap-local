'use strict';

(function () {
  const state = {
    info: null,
    proto: 'https', // 'https' | 'http'
    selectedHost: '', // 'origin' or LAN IP string
    activeFolder: '__all__',
    photos: [],
    subfolders: [],
    justSavedSet: new Set(),
    browserCurrent: '',
    browserParent: null,
    lightboxIndex: -1,
    inputModalHandler: null,
    pendingDeleteRelPath: null,
    sse: null,
    nameList: null,
  };

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  function showToast(msg, type = 'success') {
    const box = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3200);
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatDateTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    if (sameDay) return `今天 ${time}`;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    // Fallback for plain HTTP LAN context
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {}
    ta.remove();
    return ok;
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.json);
      delete opts.json;
    }
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (res.status === 401 && data.pinRequired) {
      openModal('authModal');
      throw new Error('需要验证 PIN 码');
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function isExternalDomainHost() {
    const h = window.location.hostname;
    if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1') return false;
    // IPv4 address check
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Render QR Code & Connection Card
  // ---------------------------------------------------------------------------

  function populateHostSelector(info) {
    const sel = $('ifaceSelect');
    const prev = state.selectedHost;
    sel.innerHTML = '';

    const options = [];
    // If opened via an HTTPS reverse proxy / domain / mDNS, include current origin as an option
    if (isExternalDomainHost()) {
      options.push({
        value: '__origin__',
        label: `${window.location.host} (当前访问域名)`,
      });
    }

    for (const iface of info.interfaces || []) {
      options.push({
        value: iface.ip,
        label: iface.label,
      });
    }

    if (options.length === 0) {
      options.push({ value: '127.0.0.1', label: '127.0.0.1 (仅本机)' });
    }

    for (const opt of options) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      sel.appendChild(el);
    }

    if (prev && options.some((o) => o.value === prev)) {
      state.selectedHost = prev;
    } else {
      state.selectedHost = options[0].value;
    }
    sel.value = state.selectedHost;
  }

  function computeShootUrl() {
    const info = state.info;
    if (!info) return `${window.location.origin}/shoot`;

    if (state.selectedHost === '__origin__') {
      return `${window.location.origin}/shoot`;
    }

    const ip = state.selectedHost || info.primaryIp || '127.0.0.1';
    if (state.proto === 'https' && info.httpsEnabled) {
      return `https://${ip}:${info.httpsPort}/shoot`;
    }
    return `http://${ip}:${info.httpPort}/shoot`;
  }

  function renderConnectionCard() {
    const info = state.info;
    if (!info) return;

    const usingOrigin = state.selectedHost === '__origin__';
    const originIsHttps = window.location.protocol === 'https:';
    const tabs = $('protocolTabs');
    const caption = $('protoCaption');
    const certRow = $('certDownloadRow');

    if (usingOrigin) {
      tabs.classList.add('hidden');
      certRow.classList.add('hidden');
      caption.innerHTML = originIsHttps
        ? '当前已是 HTTPS 安全连接，支持<strong>网页相机多拍</strong>与<strong>系统原相机</strong>双模式'
        : '手机扫码即可打开拍照页，本地运行时自动识别局域网 Wi-Fi IP';
    } else if (info.httpsEnabled) {
      tabs.classList.remove('hidden');
      certRow.classList.remove('hidden');
      document.querySelectorAll('#protocolTabs .seg-btn').forEach((btn) => {
        const active = btn.dataset.proto === state.proto;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      if (state.proto === 'https') {
        caption.innerHTML = '支持<strong>网页相机多拍</strong>与<strong>系统原相机</strong>双模式（首次需点继续访问）';
      } else {
        caption.innerHTML = '<strong>免证书无拦截</strong>，打开即拉起手机原生相机高画质拍照';
      }
    } else {
      tabs.classList.add('hidden');
      certRow.classList.add('hidden');
      state.proto = 'http';
      caption.innerHTML = '手机连接同一 Wi-Fi 后扫码访问（连续多拍请使用 HTTPS 网页相机）';
    }

    const url = computeShootUrl();
    $('shootUrlInput').value = url;
    $('qrImage').src = `/api/qrcode?text=${encodeURIComponent(url)}`;
  }

  // ---------------------------------------------------------------------------
  // Render Save Directory, Naming & Status
  // ---------------------------------------------------------------------------

  function renderSeqPreview(number) {
    const prefix = $('prefixInput').value.trim() || 'IMG';
    const digits = Math.min(8, Math.max(1, parseInt($('seqDigitsInput').value, 10) || 3));
    const start = Math.max(0, parseInt($('seqStartInput').value, 10) || 0);
    const value = Number.isFinite(Number(number)) ? Number(number) : start;
    const preview = $('seqPreview');
    if (preview) {
      preview.textContent = `${prefix}${String(value).padStart(digits, '0')}`;
    }
  }

  function renderConfig(cfg) {
    if (!cfg) return;
    $('resolvedDirText').textContent = cfg.resolvedSaveDir;

    const badge = $('writableBadge');
    if (cfg.writable) {
      badge.textContent = '可写入';
      badge.className = 'badge badge-ok';
    } else {
      badge.textContent = '不可写';
      badge.className = 'badge badge-err';
      badge.title = cfg.writableError || '';
    }

    const pattern = cfg.namingPattern || 'IMG_compact';
    $('namingSelect').value = pattern;
    $('prefixInput').value = cfg.filenamePrefix || 'IMG';
    $('prefixGroup').classList.toggle(
      'hidden',
      pattern !== 'prefix_compact' && pattern !== 'prefix_seq'
    );
    $('seqGroup').classList.toggle('hidden', pattern !== 'prefix_seq');
    $('seqDigitsInput').value = cfg.seqDigits ?? 3;
    $('seqStartInput').value = cfg.seqStart ?? 1;
    renderSeqPreview(cfg.nextSeqNumber ?? cfg.seqNext ?? cfg.seqStart ?? 1);
    $('sampleNameText').textContent = cfg.sampleName || 'IMG_20261118_120000.jpg';

    $('pinBtnLabel').textContent = cfg.pinEnabled ? 'PIN 已开启' : '免密访问';
    $('pinEnabledCheckbox').checked = Boolean(cfg.pinEnabled);
  }

  function renderClientStatus(clients) {
    const pill = $('serverStatusPill');
    const dot = $('statusDot');
    const txt = $('statusText');
    dot.className = 'status-dot online';
    const mobileCount = clients?.mobile || 0;
    if (mobileCount > 0) {
      pill.classList.add('has-mobile');
      txt.textContent = `已连接 ${mobileCount} 台手机`;
    } else {
      pill.classList.remove('has-mobile');
      txt.textContent = '服务运行中 · 等待手机连接';
    }
  }

  // ---------------------------------------------------------------------------
  // Render Subfolder Filter Chips & Photo Gallery
  // ---------------------------------------------------------------------------

  function renderSubfolders(subfolders) {
    state.subfolders = subfolders || [];
    const bar = $('subfolderFilterBar');
    bar.innerHTML = '';

    const items = [
      { key: '__all__', label: '全部照片', count: null },
      { key: '__root__', label: '根目录', count: null },
      ...state.subfolders.map((f) => ({ key: f.name, label: f.name, count: f.count })),
    ];

    // Reset filter if active folder disappeared
    if (!items.some((i) => i.key === state.activeFolder)) {
      state.activeFolder = '__all__';
    }

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip${state.activeFolder === item.key ? ' active' : ''}`;
      btn.dataset.folder = item.key;
      btn.textContent = item.label;
      if (item.count !== null) {
        const span = document.createElement('span');
        span.className = 'chip-count';
        span.textContent = `(${item.count})`;
        btn.appendChild(span);
      }
      btn.addEventListener('click', () => {
        state.activeFolder = item.key;
        renderSubfolders(state.subfolders);
        loadPhotos();
      });
      bar.appendChild(btn);
    }
  }

  function renderGallery(totalCount, totalSize) {
    $('galleryStatsText').textContent =
      `共 ${totalCount} 张 · 占用 ${formatBytes(totalSize)}` +
      (state.activeFolder !== '__all__'
        ? `（当前筛选：${state.activeFolder === '__root__' ? '根目录' : state.activeFolder}）`
        : '');

    const empty = $('emptyState');
    const grid = $('photoGrid');

    if (!state.photos.length) {
      empty.classList.remove('hidden');
      grid.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }

    empty.classList.add('hidden');
    grid.classList.remove('hidden');
    grid.innerHTML = '';

    state.photos.forEach((photo, idx) => {
      const card = document.createElement('article');
      const isNew = state.justSavedSet.has(photo.relPath);
      card.className = `photo-card${isNew ? ' just-saved' : ''}`;

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'photo-thumb-wrap';
      thumbWrap.addEventListener('click', () => openLightbox(idx));

      const img = document.createElement('img');
      img.src = photo.url;
      img.alt = photo.name;
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        thumbWrap.innerHTML = '';
        const fb = document.createElement('div');
        fb.className = 'photo-fallback';
        const ext = (photo.name.split('.').pop() || 'IMG').toUpperCase();
        fb.innerHTML = `<strong>${ext} 原图已保存</strong><span>浏览器暂不支持直接预览</span>`;
        thumbWrap.appendChild(fb);
      });
      thumbWrap.appendChild(img);

      if (photo.subfolder) {
        const tag = document.createElement('span');
        tag.className = 'photo-folder-tag';
        tag.textContent = photo.subfolder;
        thumbWrap.appendChild(tag);
      }

      if (isNew) {
        const newTag = document.createElement('span');
        newTag.className = 'photo-new-tag';
        newTag.textContent = '刚刚保存';
        thumbWrap.appendChild(newTag);
      }

      const body = document.createElement('div');
      body.className = 'photo-body';

      const nameEl = document.createElement('div');
      nameEl.className = 'photo-name';
      nameEl.title = photo.relPath;
      nameEl.textContent = photo.name;

      const subline = document.createElement('div');
      subline.className = 'photo-subline';
      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatDateTime(photo.mtime);
      const sizeSpan = document.createElement('span');
      sizeSpan.textContent = formatBytes(photo.size);
      subline.append(timeSpan, sizeSpan);

      const actions = document.createElement('div');
      actions.className = 'photo-actions';

      const btnRename = document.createElement('button');
      btnRename.type = 'button';
      btnRename.className = 'card-action-btn';
      btnRename.textContent = '改名';
      btnRename.addEventListener('click', () => promptRenamePhoto(photo));

      const linkDl = document.createElement('a');
      linkDl.className = 'card-action-btn';
      linkDl.href = `/api/photo-file?path=${encodeURIComponent(photo.relPath)}&download=1`;
      linkDl.download = photo.name;
      linkDl.textContent = '下载';

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'card-action-btn danger';
      btnDel.textContent = '删除';
      btnDel.addEventListener('click', () => promptDeletePhoto(photo));

      actions.append(btnRename, linkDl, btnDel);
      body.append(nameEl, subline, actions);
      card.append(thumbWrap, body);
      grid.appendChild(card);
    });
  }

  // ---------------------------------------------------------------------------
  // Data Loading & SSE Real-Time Events
  // ---------------------------------------------------------------------------

  async function loadInfo() {
    const info = await api('/api/info');
    state.info = info;
    if (!info.httpsEnabled) state.proto = 'http';
    populateHostSelector(info);
    renderConnectionCard();
    renderConfig(info.config);
    renderClientStatus(info.stats?.clients);
    renderSubfolders(info.subfolders);
  }

  async function loadPhotos() {
    const data = await api(`/api/photos?subfolder=${encodeURIComponent(state.activeFolder)}&limit=300`);
    state.photos = data.photos || [];
    renderSubfolders(data.subfolders || []);
    renderGallery(data.totalCount || 0, data.totalSize || 0);
  }

  async function loadNameList() {
    try {
      const data = await api('/api/name-list');
      state.nameList = data.nameList || null;
      renderNameList();
      if (!$('nameListModal').classList.contains('hidden')) {
        renderNameListModal();
      }
    } catch (_) {}
  }

  function renderNameList() {
    const list = state.nameList;
    const card = $('nameListCard');
    const badge = $('nameListBadge');
    const box = $('nameListCurrentBox');
    const progress = $('nameListProgressBar');
    const viewBtn = $('btnViewNameList');
    const resetBtn = $('btnResetNameList');
    const clearBtn = $('btnClearNameList');

    const hasList = Boolean(list && list.total);
    card.classList.toggle('is-complete', Boolean(hasList && list.complete));

    if (!hasList) {
      badge.textContent = '未启用';
      badge.className = 'badge badge-subtle';
      box.classList.add('hidden');
      progress.style.width = '0%';
      viewBtn.disabled = true;
      resetBtn.disabled = true;
      clearBtn.disabled = true;
      return;
    }

    badge.textContent = list.complete ? '已完成' : `${list.doneCount}/${list.total}`;
    badge.className = list.complete ? 'badge badge-ok' : 'badge badge-subtle';
    box.classList.remove('hidden');
    $('nameListKicker').textContent = list.complete ? '名单已完成' : '下一位';
    $('nameListCurrentName').textContent = list.complete ? '可继续自由拍照' : list.currentName || '—';
    $('nameListMeta').textContent = `${list.doneCount} / ${list.total}`;
    progress.style.width = `${Math.round((list.doneCount / list.total) * 100)}%`;
    viewBtn.disabled = false;
    resetBtn.disabled = false;
    clearBtn.disabled = false;
  }

  function renderNameListModal() {
    const list = state.nameList;
    const body = $('nameListModalList');
    if (!list || !list.total) {
      $('nameListModalMeta').textContent = '尚未导入名单';
      body.innerHTML = '<div class="name-empty">在左侧「名单拍摄」卡片中导入 Excel 或 CSV 名单。</div>';
      return;
    }
    $('nameListModalMeta').textContent =
      `${list.title} · 已拍 ${list.doneCount} / ${list.total}` +
      (list.complete ? ' · 已完成' : ` · 下一位：${list.currentName}`);
    body.innerHTML = '';
    list.names.forEach((name, index) => {
      const row = document.createElement('div');
      row.className = 'name-modal-row';
      if (index === list.currentIndex && !list.complete) row.classList.add('is-current');
      if (list.completed[index]) row.classList.add('is-done');

      const idx = document.createElement('span');
      idx.className = 'name-modal-index';
      idx.textContent = String(index + 1);

      const nameEl = document.createElement('span');
      nameEl.className = 'name-modal-name';
      nameEl.textContent = name;

      const status = document.createElement('span');
      status.className = 'name-modal-status';
      status.textContent = list.completed[index]
        ? '已拍'
        : index === list.currentIndex && !list.complete
          ? '当前'
          : '待拍';

      row.append(idx, nameEl, status);
      body.appendChild(row);
    });
  }

  async function uploadNameListFile(file) {
    if (!file) return;
    if (!/\.(xlsx|csv|txt)$/i.test(file.name)) {
      showToast('请选择 .xlsx 或 .csv 名单文件', 'error');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showToast('名单文件不能超过 10MB', 'error');
      return;
    }
    const btn = $('btnImportNameList');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导入中...';
    try {
      const buffer = await file.arrayBuffer();
      const data = await api(`/api/name-list?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buffer,
      });
      state.nameList = data.nameList;
      renderNameList();
      showToast(`已导入 ${data.nameList.total} 个姓名，手机端可开始按名单拍照`);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = original;
      $('nameListFileInput').value = '';
    }
  }

  function connectSse() {
    if (state.sse) {
      try { state.sse.close(); } catch (_) {}
    }
    const es = new EventSource('/api/events?role=dashboard');
    state.sse = es;

    es.addEventListener('clients_updated', (ev) => {
      try {
        renderClientStatus(JSON.parse(ev.data));
      } catch (_) {}
    });

    es.addEventListener('photo_saved', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.photo?.relPath) {
          state.justSavedSet.add(data.photo.relPath);
          setTimeout(() => state.justSavedSet.delete(data.photo.relPath), 12000);
          showToast(`已保存新照片：${data.photo.relPath}`);
        }
        if (data.nextSampleName) {
          $('sampleNameText').textContent = data.nextSampleName;
          const numMatch = data.nextSampleName.match(/(\d+)\.[^.]+$/);
          renderSeqPreview(numMatch ? Number(numMatch[1]) : $('seqPreview').textContent);
          if (state.info?.config) state.info.config.sampleName = data.nextSampleName;
        }
        loadPhotos();
      } catch (_) {}
    });

    es.addEventListener('photo_renamed', () => {
      loadPhotos();
    });

    es.addEventListener('photo_deleted', () => {
      loadPhotos();
    });

    es.addEventListener('folders_updated', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        renderSubfolders(data.subfolders || []);
      } catch (_) {}
    });

    es.addEventListener('name_list_updated', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        state.nameList = data.nameList || null;
        renderNameList();
        if (!$('nameListModal').classList.contains('hidden')) renderNameListModal();
      } catch (_) {
        loadNameList();
      }
    });

    es.addEventListener('name_progress', () => {
      loadNameList();
    });

    es.addEventListener('config_updated', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.config) renderConfig(data.config);
        if (data.subfolders) renderSubfolders(data.subfolders);
        loadPhotos();
      } catch (_) {}
    });

    es.onerror = () => {
      $('statusDot').className = 'status-dot offline';
      $('statusText').textContent = '连接断开，正在重连...';
    };

    es.onopen = () => {
      $('statusDot').className = 'status-dot online';
    };
  }

  // ---------------------------------------------------------------------------
  // Local Folder Browser Modal
  // ---------------------------------------------------------------------------

  async function browseTo(targetPath) {
    try {
      const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
      const data = await api(`/api/fs/browse${q}`);
      state.browserCurrent = data.current;
      state.browserParent = data.parent;

      $('browserCurrentPath').textContent = data.current;
      $('browserCurrentPath').title = data.current;
      $('btnBrowserUp').disabled = !data.parent;

      // Shortcuts + Windows drives
      const sc = $('browserShortcuts');
      sc.innerHTML = '';
      for (const s of data.shortcuts || []) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.textContent = s.label;
        b.addEventListener('click', () => browseTo(s.path));
        sc.appendChild(b);
      }
      for (const drv of data.drives || []) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.textContent = drv;
        b.addEventListener('click', () => browseTo(drv));
        sc.appendChild(b);
      }

      // Directory list
      const list = $('browserDirList');
      list.innerHTML = '';
      if (!data.dirs || data.dirs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'browser-empty';
        empty.textContent = data.readError || '此目录下没有子文件夹，可直接点击下方「保存到此文件夹」或新建文件夹';
        list.appendChild(empty);
      } else {
        for (const dir of data.dirs) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'browser-item';
          item.innerHTML =
            '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>' +
            '<span></span>';
          item.querySelector('span').textContent = dir.name;
          item.addEventListener('click', () => browseTo(dir.path));
          list.appendChild(item);
        }
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Modals: Rename, New Subfolder, Delete, Lightbox
  // ---------------------------------------------------------------------------

  function openInputModal({ title, label, initialValue = '', placeholder = '', hint = '', onSubmit }) {
    $('inputModalTitle').textContent = title;
    $('inputModalLabel').textContent = label;
    const field = $('inputModalField');
    field.value = initialValue;
    field.placeholder = placeholder;
    $('inputModalHint').textContent = hint;
    state.inputModalHandler = onSubmit;
    openModal('inputModal');
    setTimeout(() => {
      field.focus();
      field.select();
    }, 40);
  }

  function promptRenamePhoto(photo) {
    const dotIdx = photo.name.lastIndexOf('.');
    const base = dotIdx > 0 ? photo.name.slice(0, dotIdx) : photo.name;
    const ext = dotIdx > 0 ? photo.name.slice(dotIdx) : '';
    openInputModal({
      title: '重命名照片',
      label: `新文件名（自动保留 ${ext} 后缀）`,
      initialValue: base,
      hint: '支持中文、字母、数字、下划线和短横线',
      onSubmit: async (val) => {
        const res = await api('/api/photos', {
          method: 'PATCH',
          json: { relPath: photo.relPath, newName: val },
        });
        showToast(`已重命名为 ${res.photo.name}`);
        await loadPhotos();
        if (!$('lightbox').classList.contains('hidden')) {
          const newIdx = state.photos.findIndex((p) => p.relPath === res.photo.relPath);
          if (newIdx >= 0) openLightbox(newIdx);
        }
      },
    });
  }

  function promptDeletePhoto(photo) {
    state.pendingDeleteRelPath = photo.relPath;
    $('confirmModalDesc').textContent = `确定要从本地文件夹中永久删除「${photo.relPath}」吗？`;
    openModal('confirmModal');
  }

  function openLightbox(idx) {
    if (idx < 0 || idx >= state.photos.length) return;
    state.lightboxIndex = idx;
    const photo = state.photos[idx];
    $('lbFilename').textContent = photo.relPath;
    $('lbMeta').textContent = `${formatBytes(photo.size)} · ${formatDateTime(photo.mtime)} · 第 ${idx + 1}/${state.photos.length} 张`;
    $('lbImage').src = photo.url;
    const dl = $('btnLbDownload');
    dl.href = `/api/photo-file?path=${encodeURIComponent(photo.relPath)}&download=1`;
    dl.download = photo.name;
    $('btnLbPrev').style.visibility = idx > 0 ? 'visible' : 'hidden';
    $('btnLbNext').style.visibility = idx < state.photos.length - 1 ? 'visible' : 'hidden';
    $('lightbox').classList.remove('hidden');
  }

  function closeLightbox() {
    $('lightbox').classList.add('hidden');
    state.lightboxIndex = -1;
  }

  // ---------------------------------------------------------------------------
  // Event Bindings
  // ---------------------------------------------------------------------------

  function bindEvents() {
    // Close modal buttons & backdrop click
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd && bd.id !== 'authModal') closeModal(bd.id);
      });
    });

    // Protocol segmented buttons
    document.querySelectorAll('#protocolTabs .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.proto = btn.dataset.proto;
        renderConnectionCard();
      });
    });

    // Interface dropdown
    $('ifaceSelect').addEventListener('change', (e) => {
      state.selectedHost = e.target.value;
      renderConnectionCard();
    });

    // Copy URL
    $('btnCopyUrl').addEventListener('click', async () => {
      const ok = await copyText($('shootUrlInput').value);
      showToast(ok ? '已复制手机端拍照地址' : '复制失败，请手动选中复制', ok ? 'success' : 'error');
    });

    // Manual path edit
    $('btnToggleManualPath').addEventListener('click', () => {
      const form = $('manualPathForm');
      const willShow = form.classList.contains('hidden');
      form.classList.toggle('hidden', !willShow);
      if (willShow) {
        $('manualPathInput').value = state.info?.config?.resolvedSaveDir || '';
        $('manualPathInput').focus();
      }
    });

    $('btnCancelManualPath').addEventListener('click', () => {
      $('manualPathForm').classList.add('hidden');
    });

    $('manualPathForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = $('manualPathInput').value.trim();
      if (!val) return;
      try {
        const res = await api('/api/config', { method: 'PUT', json: { saveDir: val } });
        state.info = res;
        renderConfig(res.config);
        state.activeFolder = '__all__';
        renderSubfolders(res.subfolders);
        $('manualPathForm').classList.add('hidden');
        showToast(`保存目录已更新为：${res.config.resolvedSaveDir}`);
        await loadPhotos();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Visual Folder Browser
    $('btnBrowseDir').addEventListener('click', async () => {
      $('browserMkdirForm').classList.add('hidden');
      openModal('folderModal');
      await browseTo(state.info?.config?.resolvedSaveDir || '');
    });

    $('btnBrowserUp').addEventListener('click', () => {
      if (state.browserParent) browseTo(state.browserParent);
    });

    $('btnBrowserNewDir').addEventListener('click', () => {
      const form = $('browserMkdirForm');
      form.classList.remove('hidden');
      $('browserMkdirInput').value = '';
      $('browserMkdirInput').focus();
    });

    $('btnBrowserMkdirCancel').addEventListener('click', () => {
      $('browserMkdirForm').classList.add('hidden');
    });

    $('browserMkdirForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('browserMkdirInput').value.trim();
      if (!name) return;
      try {
        const created = await api('/api/fs/mkdir', {
          method: 'POST',
          json: { parent: state.browserCurrent, name },
        });
        $('browserMkdirForm').classList.add('hidden');
        showToast(`已创建文件夹：${created.name}`);
        await browseTo(created.path);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    $('btnConfirmFolder').addEventListener('click', async () => {
      if (!state.browserCurrent) return;
      try {
        const res = await api('/api/config', {
          method: 'PUT',
          json: { saveDir: state.browserCurrent },
        });
        state.info = res;
        renderConfig(res.config);
        state.activeFolder = '__all__';
        renderSubfolders(res.subfolders);
        closeModal('folderModal');
        showToast(`保存目录已切换至：${res.config.resolvedSaveDir}`);
        await loadPhotos();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Open in OS native file explorer
    $('btnOpenNativeDir').addEventListener('click', async () => {
      try {
        const sub =
          state.activeFolder !== '__all__' && state.activeFolder !== '__root__'
            ? state.activeFolder
            : '';
        await api('/api/fs/open', { method: 'POST', json: { subfolder: sub } });
        showToast('已在系统文件管理器中打开目录');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Naming pattern & prefix
    $('namingSelect').addEventListener('change', async (e) => {
      const pattern = e.target.value;
      $('prefixGroup').classList.toggle(
        'hidden',
        pattern !== 'prefix_compact' && pattern !== 'prefix_seq'
      );
      $('seqGroup').classList.toggle('hidden', pattern !== 'prefix_seq');
      if (pattern === 'prefix_seq') renderSeqPreview(parseInt($('seqStartInput').value, 10) || 0);
      try {
        const payload = { namingPattern: pattern };
        if (pattern === 'IMG_compact') payload.filenamePrefix = 'IMG';
        const res = await api('/api/config', { method: 'PUT', json: payload });
        state.info = res;
        renderConfig(res.config);
        showToast('默认命名规则已更新');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    $('btnSavePrefix').addEventListener('click', async () => {
      const prefix = $('prefixInput').value.trim();
      if (!prefix) return showToast('请输入前缀名称', 'error');
      const pattern = $('namingSelect').value;
      try {
        const payload = { filenamePrefix: prefix };
        if (pattern === 'prefix_compact' || pattern === 'prefix_seq') {
          payload.namingPattern = pattern;
        }
        const res = await api('/api/config', { method: 'PUT', json: payload });
        state.info = res;
        renderConfig(res.config);
        showToast(`文件名前缀已设为「${res.config.filenamePrefix}」`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Prefix + sequence settings
    [$('prefixInput'), $('seqDigitsInput'), $('seqStartInput')].forEach((el) => {
      el.addEventListener('input', () => renderSeqPreview(parseInt($('seqStartInput').value, 10) || 0));
    });
    $('btnApplySeq').addEventListener('click', async () => {
      const digits = parseInt($('seqDigitsInput').value, 10);
      const start = parseInt($('seqStartInput').value, 10);
      if (!Number.isInteger(digits) || digits < 1 || digits > 8) {
        return showToast('编号位数需为 1～8 位', 'error');
      }
      if (!Number.isInteger(start) || start < 0 || start > 999999) {
        return showToast('起始编号需为 0～999999 的整数', 'error');
      }
      const prefix = $('prefixInput').value.trim() || 'IMG';
      try {
        const res = await api('/api/config', {
          method: 'PUT',
          json: {
            namingPattern: 'prefix_seq',
            filenamePrefix: prefix,
            seqDigits: digits,
            seqStart: start,
          },
        });
        state.info = res;
        renderConfig(res.config);
        showToast(
          `编号规则已更新：${digits} 位，从 ${start} 起，下一张 ${res.config.sampleName}`
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // New subfolder
    $('btnNewSubfolder').addEventListener('click', () => {
      openInputModal({
        title: '新建分类子文件夹',
        label: '子文件夹名称',
        placeholder: '例如：证件照、发票、商品A',
        hint: '创建后手机端预览保存时可直接选择该子文件夹',
        onSubmit: async (val) => {
          const res = await api('/api/subfolders', { method: 'POST', json: { name: val } });
          renderSubfolders(res.subfolders);
          showToast(`已创建子文件夹「${res.name}」`);
        },
      });
    });

    // Generic input modal submit
    $('inputModalForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = $('inputModalField').value.trim();
      if (!val || !state.inputModalHandler) return;
      try {
        await state.inputModalHandler(val);
        closeModal('inputModal');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Delete confirmation
    $('btnConfirmDelete').addEventListener('click', async () => {
      const relPath = state.pendingDeleteRelPath;
      if (!relPath) return;
      try {
        await api('/api/photos', { method: 'DELETE', json: { relPath } });
        closeModal('confirmModal');
        if (!$('lightbox').classList.contains('hidden')) {
          closeLightbox();
        }
        showToast(`已删除：${relPath}`);
        await loadPhotos();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Shooting name list
    $('btnImportNameList').addEventListener('click', () => $('nameListFileInput').click());
    $('nameListFileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      uploadNameListFile(file);
    });
    $('btnViewNameList').addEventListener('click', () => {
      renderNameListModal();
      openModal('nameListModal');
    });
    $('btnResetNameList').addEventListener('click', async () => {
      if (!state.nameList) return;
      if (!window.confirm('确定要清空已完成记录，从第一位重新开始吗？照片文件不会删除。')) return;
      try {
        const data = await api('/api/name-list/reset', { method: 'POST' });
        state.nameList = data.nameList;
        renderNameList();
        showToast('名单进度已重新开始');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    $('btnClearNameList').addEventListener('click', async () => {
      if (!state.nameList) return;
      if (!window.confirm('确定要清空当前名单吗？已拍照片不会被删除。')) return;
      try {
        await api('/api/name-list', { method: 'DELETE' });
        state.nameList = null;
        renderNameList();
        showToast('名单已清空');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Refresh button
    $('btnRefreshGallery').addEventListener('click', async () => {
      try {
        await loadInfo();
        await loadPhotos();
        showToast('已刷新');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // PIN security settings
    $('btnPinSettings').addEventListener('click', () => {
      $('pinEnabledCheckbox').checked = Boolean(state.info?.config?.pinEnabled);
      $('pinCodeInput').value = '';
      openModal('pinModal');
    });

    $('pinSettingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const enabled = $('pinEnabledCheckbox').checked;
      const code = $('pinCodeInput').value.trim();
      try {
        const payload = { pinEnabled: enabled };
        if (code) payload.pinCode = code;
        const res = await api('/api/config', { method: 'PUT', json: payload });
        state.info = res;
        renderConfig(res.config);
        closeModal('pinModal');
        showToast(enabled ? '已开启局域网 PIN 保护' : '已关闭 PIN 保护（免密访问）');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Auth modal submit
    $('authForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = $('authPinInput').value.trim();
      try {
        await api('/api/auth', { method: 'POST', json: { pin } });
        closeModal('authModal');
        await init();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Lightbox controls
    $('btnLbClose').addEventListener('click', closeLightbox);
    $('lbStage').addEventListener('click', (e) => {
      if (e.target === $('lbStage')) closeLightbox();
    });
    $('btnLbPrev').addEventListener('click', () => openLightbox(state.lightboxIndex - 1));
    $('btnLbNext').addEventListener('click', () => openLightbox(state.lightboxIndex + 1));
    $('btnLbRename').addEventListener('click', () => {
      const p = state.photos[state.lightboxIndex];
      if (p) promptRenamePhoto(p);
    });
    $('btnLbDelete').addEventListener('click', () => {
      const p = state.photos[state.lightboxIndex];
      if (p) promptDeletePhoto(p);
    });

    document.addEventListener('keydown', (e) => {
      if (!$('lightbox').classList.contains('hidden')) {
        if (e.key === 'Escape') closeLightbox();
        else if (e.key === 'ArrowLeft') openLightbox(state.lightboxIndex - 1);
        else if (e.key === 'ArrowRight') openLightbox(state.lightboxIndex + 1);
      } else if (e.key === 'Escape') {
        ['folderModal', 'inputModal', 'confirmModal', 'pinModal'].forEach(closeModal);
      }
    });
  }

  async function init() {
    try {
      await loadInfo();
      await loadPhotos();
      await loadNameList();
      connectSse();
    } catch (err) {
      if (err.message !== '需要验证 PIN 码') {
        showToast(err.message, 'error');
      }
    }
  }

  bindEvents();
  init();
})();
