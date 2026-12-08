'use strict';

(function () {
  function safeStorageGet(key) {
    try {
      return window.localStorage.getItem(key) || '';
    } catch (_) {
      return '';
    }
  }

  function safeStorageSet(key, val) {
    try {
      if (!val) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, val);
    } catch (_) {}
  }

  function isInIframe() {
    try {
      return window.self !== window.top;
    } catch (_) {
      return true;
    }
  }

  const isWeChat = /micromessenger/i.test(navigator.userAgent || '');

  const canUseLiveCamera = Boolean(
    window.isSecureContext &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
  );

  const state = {
    mode: canUseLiveCamera ? 'live' : 'native', // 'live' | 'native'
    facing: 'environment', // 'environment' (back) | 'user' (front)
    stream: null,
    isMockStream: false,
    mockAnimTimer: null,
    gridOn: false,
    torchSupported: false,
    torchOn: false,
    nativeQuality: 'original', // 'original' | 'compressed'
    liveAutoSave: safeStorageGet('snaplocal_live_autosave') !== '0',
    autoCrop: safeStorageGet('snaplocal_auto_crop') !== '0',
    liveBatchCount: 0,
    liveQueue: [],
    liveSaving: false,
    autoSaveHideTimer: null,
    liveChipTimer: null,
    autoSavePreviewUrl: null,
    cropBadgeTimer: null,
    historyPhotos: [],
    selectedRelPaths: new Set(),
    exporting: false,
    offlineCount: 0,
    offlineFlushing: false,
    offlineFlushTimer: null,
    db: null,
    idbReady: false,
    serverStatus: null,
    saveDirName: 'photos',
    sampleName: 'IMG_20261118_120000.jpg',
    subfolders: [],
    selectedSubfolder: safeStorageGet('snaplocal_subfolder'),
    sessionSavedCount: 0,
    sessionSavedRelPaths: new Set(),
    savedTotal: 0,
    lastSavedRelPath: '',
    nameList: null,
    nameSaving: false,
    pendingName: null,
    // Current preview payload
    pendingBlob: null,
    pendingUrl: null,
    pendingOriginalName: '',
    pendingSource: 'live', // 'live' | 'native-back' | 'native-front' | 'album'
    uploading: false,
    // Preview zoom/pan
    zoom: 1,
    panX: 0,
    panY: 0,
    sse: null,
    toastTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  function showToast(msg, kind = 'ok', duration = 2600) {
    const el = $('mobileToast');
    el.textContent = msg;
    el.className = `mobile-toast ${kind}`;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, duration);
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function updateConnectionBadge(online) {
    const dot = $('connDot');
    const label = $('connLabel');
    if (online) {
      dot.className = 'conn-dot ok';
      const target = state.selectedSubfolder
        ? `${state.saveDirName}/${state.selectedSubfolder}`
        : state.saveDirName;
      label.textContent = `存至: ${target}`;
    } else {
      dot.className = 'conn-dot err';
      label.textContent = '与电脑连接断开';
    }
  }

  function buildHttpsShootUrl() {
    const st = state.serverStatus;
    if (!st || !st.httpsEnabled) return null;
    return `https://${window.location.hostname}:${st.httpsPort}/shoot`;
  }

  // ---------------------------------------------------------------------------
  // Server Sync (Status, Subfolders, SSE)
  // ---------------------------------------------------------------------------

  async function fetchStatus() {
    const res = await fetch('/api/status', { cache: 'no-store' });
    const data = await res.json();
    state.serverStatus = data;

    if (data.pinRequired && !data.authenticated) {
      $('pinOverlay').classList.remove('hidden');
      stopCamera();
      return false;
    }

    $('pinOverlay').classList.add('hidden');
    if (data.saveDirName) state.saveDirName = data.saveDirName;
    if (data.sampleName) state.sampleName = data.sampleName;
    updateConnectionBadge(true);

    // Show HTTPS upgrade tip on native stage if currently on non-secure HTTP LAN
    const httpsUrl = buildHttpsShootUrl();
    const banner = $('nativeHttpsBanner');
    if (!window.isSecureContext && httpsUrl) {
      banner.href = httpsUrl;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    return true;
  }

  function hasActiveNameList() {
    return Boolean(state.nameList && state.nameList.total > 0 && !state.nameList.complete);
  }

  function applyNameSummary(nameList) {
    state.nameList = nameList && nameList.total ? nameList : null;
    renderNameQueue();
  }

  function applyNameProgress(progress) {
    if (!progress) return;
    const list = state.nameList;
    if (!list || list.id !== progress.id) {
      refreshNameList();
      return;
    }
    list.total = progress.total;
    list.doneCount = progress.doneCount;
    list.currentIndex = progress.currentIndex;
    list.currentName = progress.currentName;
    list.complete = Boolean(progress.complete);
    if (
      Number.isInteger(progress.updatedIndex) &&
      progress.relPath &&
      Array.isArray(list.completed)
    ) {
      list.completed[progress.updatedIndex] = progress.relPath;
    }
    renderNameQueue();
  }

  function renderNameQueue() {
    const banner = $('nameQueueBanner');
    const viewport = document.querySelector('.viewport');
    if (!banner || !viewport) return;

    const list = state.nameList;
    const hasList = Boolean(list && list.total);

    if (!hasList) {
      banner.classList.add('hidden');
      viewport.classList.remove('has-name-queue');
      syncLiveAutoSaveUI();
      return;
    }

    banner.classList.remove('hidden');
    viewport.classList.add('has-name-queue');
    banner.classList.toggle('complete', Boolean(list.complete));

    $('nameQueueKicker').textContent = list.complete
      ? '名单已完成'
      : state.nameSaving
        ? '正在保存'
        : '下一位';
    $('nameQueueName').textContent = list.complete
      ? '可继续自由拍照'
      : list.currentName || '—';
    $('nameQueueProgressText').textContent = `${list.doneCount} / ${list.total}`;
    $('nameQueueBar').style.width = `${Math.round((list.doneCount / list.total) * 100)}%`;
    $('btnSkipName').disabled = Boolean(list.complete || state.nameSaving);

    syncLiveAutoSaveUI();
  }

  async function refreshNameList() {
    try {
      const res = await fetch('/api/name-list', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok) applyNameSummary(data.nameList);
    } catch (_) {}
  }

  async function skipActiveName() {
    if (!hasActiveNameList() || state.nameSaving) return;
    const before = state.nameList.currentIndex;
    const btn = $('btnSkipName');
    btn.disabled = true;
    try {
      const res = await fetch('/api/name-list/skip', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || '跳过失败');
      applyNameProgress(data.nameProgress);
      if (data.nameProgress && data.nameProgress.currentIndex === before) {
        showToast('后面没有待拍姓名了', 'warn', 2000);
      } else {
        showToast(`已跳过，下一位：${data.nameProgress.currentName}`, 'ok', 2200);
      }
    } catch (err) {
      showToast(err.message, 'err', 2800);
    } finally {
      renderNameQueue();
    }
  }

  async function fetchSubfolders() {
    try {
      const res = await fetch('/api/subfolders', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data.saveDirName) state.saveDirName = data.saveDirName;
      if (data.sampleName) state.sampleName = data.sampleName;
      state.subfolders = data.subfolders || [];
      if (
        state.selectedSubfolder &&
        !state.subfolders.some((f) => f.name === state.selectedSubfolder)
      ) {
        state.selectedSubfolder = '';
        safeStorageSet('snaplocal_subfolder', '');
      }
      updateConnectionBadge(true);
      renderFolderChips();
    } catch (_) {}
  }

  function connectSse() {
    if (state.sse) {
      try { state.sse.close(); } catch (_) {}
    }
    const es = new EventSource('/api/events?role=mobile');
    state.sse = es;

    es.onopen = () => {
      updateConnectionBadge(true);
      refreshSavedTotal();
      refreshNameList();
    };
    es.onerror = () => updateConnectionBadge(false);

    es.addEventListener('photo_saved', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        applyStats(d.stats);
      } catch (_) {}
    });

    es.addEventListener('photo_deleted', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        applyStats(d.stats);
        markSessionDeleted(d.relPath);
        if (d.relPath && d.relPath === state.lastSavedRelPath) {
          refreshRecentThumbFromServer();
        }
      } catch (_) {}
    });

    es.addEventListener('photo_renamed', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const photo = d.photo || {};
        if (photo.oldRelPath && state.sessionSavedRelPaths.delete(photo.oldRelPath)) {
          state.sessionSavedRelPaths.add(photo.relPath);
        }
        if (photo.oldRelPath && state.lastSavedRelPath === photo.oldRelPath) {
          state.lastSavedRelPath = photo.relPath;
        }
      } catch (_) {}
    });

    es.addEventListener('name_list_updated', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        applyNameSummary(data.nameList || null);
      } catch (_) {
        refreshNameList();
      }
    });

    es.addEventListener('name_progress', (ev) => {
      try {
        applyNameProgress(JSON.parse(ev.data));
      } catch (_) {
        refreshNameList();
      }
    });

    es.addEventListener('folders_updated', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        state.subfolders = d.subfolders || [];
        renderFolderChips();
      } catch (_) {}
    });

    es.addEventListener('config_updated', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.config?.saveDirName) state.saveDirName = d.config.saveDirName;
        if (d.config?.sampleName) state.sampleName = d.config.sampleName;
        if (d.subfolders) state.subfolders = d.subfolders;
        if (
          state.selectedSubfolder &&
          !state.subfolders.some((f) => f.name === state.selectedSubfolder)
        ) {
          state.selectedSubfolder = '';
        }
        updateConnectionBadge(true);
        renderFolderChips();
      } catch (_) {}
    });
  }

  // ---------------------------------------------------------------------------
  // Mode Switching & WebRTC Live Camera
  // ---------------------------------------------------------------------------

  function applyMode(mode) {
    state.mode = mode;

    document.querySelectorAll('.mode-tab').forEach((tab) => {
      const active = tab.dataset.mode === mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });

    const isLive = mode === 'live';
    $('liveStage').classList.toggle('hidden', !isLive);
    $('nativeStage').classList.toggle('hidden', isLive);
    $('liveTools').classList.toggle('hidden', !isLive);
    $('iconFlipCam').classList.toggle('hidden', !isLive);
    $('iconAlbum').classList.toggle('hidden', isLive);
    $('btnRightAction').setAttribute('aria-label', isLive ? '切换前后摄像头' : '从相册选择');
    const rightLabel = $('rightActionLabel');
    if (rightLabel) rightLabel.textContent = isLive ? '翻转' : '相册';

    if (isLive) {
      startCamera();
    } else {
      stopCamera();
      $('btnShutter').disabled = false;
    }
  }

  function stopCamera() {
    state.torchOn = false;
    state.torchSupported = false;
    state.isMockStream = false;
    if (state.mockAnimTimer) {
      clearInterval(state.mockAnimTimer);
      state.mockAnimTimer = null;
    }
    $('btnTorch').classList.add('hidden');
    $('btnTorch').classList.remove('active');
    $('liveResBadge').classList.add('hidden');

    if (state.stream) {
      for (const track of state.stream.getTracks()) {
        try { track.stop(); } catch (_) {}
      }
      state.stream = null;
    }
    const video = $('cameraVideo');
    if (video.srcObject) {
      video.srcObject = null;
    }
  }

  /**
   * Live simulated camera stream (1280x960) so users can test the full
   * viewfinder -> shutter -> preview -> zoom -> retake -> rename/subfolder -> save flow
   * even inside a restricted preview iframe or on a desktop PC without a webcam.
   */
  function startMockCamera() {
    stopCamera();
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 960;
    const ctx = canvas.getContext('2d');

    if (typeof canvas.captureStream !== 'function') {
      showToast('当前浏览器不支持模拟取景，请改用「选择图片」测试', 'err');
      return;
    }

    const drawFrame = () => {
      const now = new Date();
      const t = now.getTime() / 1000;
      const isBack = state.facing === 'environment';

      // Rich studio backdrop
      const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      if (isBack) {
        grad.addColorStop(0, '#0f292e');
        grad.addColorStop(0.55, '#134e4a');
        grad.addColorStop(1, '#1e293b');
      } else {
        grad.addColorStop(0, '#1e1b4b');
        grad.addColorStop(0.55, '#312e81');
        grad.addColorStop(1, '#0f172a');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Animated soft bokeh circles
      const circles = [
        { x: 320 + Math.sin(t * 0.9) * 90, y: 280 + Math.cos(t * 0.7) * 60, r: 150, c: 'rgba(52, 211, 153, 0.22)' },
        { x: 920 + Math.cos(t * 0.8) * 100, y: 620 + Math.sin(t * 0.6) * 70, r: 190, c: 'rgba(251, 191, 36, 0.18)' },
        { x: 640 + Math.sin(t * 1.2) * 60, y: 480 + Math.cos(t * 1.1) * 50, r: 110, c: 'rgba(56, 189, 248, 0.20)' },
      ];
      for (const c of circles) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
        ctx.fillStyle = c.c;
        ctx.fill();
      }

      // Crisp document/test-card in center (great for testing 2x zoom sharpness inspection!)
      const cardX = 290;
      const cardY = 230;
      const cardW = 700;
      const cardH = 500;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      ctx.fillRect(cardX, cardY, cardW, cardH);

      // Color calibration strip
      const swatches = ['#0f766e', '#10b981', '#f59e0b', '#ef4444', '#3b82f6', '#111827'];
      const sw = (cardW - 80) / swatches.length;
      swatches.forEach((col, i) => {
        ctx.fillStyle = col;
        ctx.fillRect(cardX + 40 + i * sw, cardY + 36, sw - 8, 28);
      });

      ctx.fillStyle = '#111827';
      ctx.font = 'bold 42px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('SnapLocal 模拟取景画面', 640, cardY + 150);

      ctx.fillStyle = '#0f766e';
      ctx.font = 'bold 56px monospace';
      const pad = (n, l = 2) => String(n).padStart(l, '0');
      const timeStr =
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(Math.floor(now.getMilliseconds() / 100), 1)}`;
      ctx.fillText(timeStr, 640, cardY + 255);

      ctx.fillStyle = '#4b5563';
      ctx.font = '26px sans-serif';
      ctx.fillText(
        isBack ? '当前镜头：后置模拟镜头 · 1280 × 960' : '当前镜头：前置模拟镜头 · 1280 × 960',
        640,
        cardY + 345
      );
      ctx.fillStyle = '#6b7280';
      ctx.font = '22px sans-serif';
      ctx.fillText('点击下方白色快门即可拍照 → 预览缩放 → 重拍或保存', 640, cardY + 415);

      // Corner focus brackets
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.lineWidth = 4;
      const b = 32;
      const m = 250;
      const n = 195;
      const bw = 780;
      const bh = 570;
      ctx.beginPath();
      ctx.moveTo(m, n + b); ctx.lineTo(m, n); ctx.lineTo(m + b, n);
      ctx.moveTo(m + bw - b, n); ctx.lineTo(m + bw, n); ctx.lineTo(m + bw, n + b);
      ctx.moveTo(m, n + bh - b); ctx.lineTo(m, n + bh); ctx.lineTo(m + b, n + bh);
      ctx.moveTo(m + bw - b, n + bh); ctx.lineTo(m + bw, n + bh); ctx.lineTo(m + bw, n + bh - b);
      ctx.stroke();
    };

    drawFrame();
    state.mockAnimTimer = setInterval(drawFrame, 80);

    const stream = canvas.captureStream(15);
    state.stream = stream;
    state.isMockStream = true;

    $('liveFallback').classList.add('hidden');
    const video = $('cameraVideo');
    video.classList.remove('mirrored');
    video.srcObject = stream;
    video.onloadedmetadata = () => {
      video.play().catch(() => {});
      $('btnShutter').disabled = false;
      const badge = $('liveResBadge');
      badge.textContent = `模拟取景 · ${canvas.width} × ${canvas.height}`;
      badge.classList.remove('hidden');
    };
  }

  async function startCamera() {
    stopCamera();
    const fallback = $('liveFallback');
    const btnRetry = $('btnRetryCamera');
    const btnHttps = $('btnGoHttps');

    // Case 1: Plain HTTP over LAN IP — browser blocks getUserMedia by security policy
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      fallback.classList.remove('hidden');
      $('btnShutter').disabled = true;
      $('fallbackTitle').textContent = '网页相机需要 HTTPS 安全连接';
      const httpsUrl = buildHttpsShootUrl();
      if (httpsUrl) {
        $('fallbackDesc').textContent =
          '手机浏览器安全策略要求网页相机必须在 HTTPS 下运行。点击下方按钮切换（首次提示不安全时点「高级→继续访问」），或直接使用系统相机。' +
          (isWeChat ? ' 微信内置浏览器可能无法启用网页相机，建议用手机浏览器打开。' : '');
        btnRetry.classList.add('hidden');
        btnHttps.href = httpsUrl;
        btnHttps.classList.remove('hidden');
      } else {
        $('fallbackDesc').textContent =
          '当前连接未启用 HTTPS，请点击下方「改用手机系统相机」直接拍照并保存到电脑。';
        btnRetry.classList.add('hidden');
        btnHttps.classList.add('hidden');
      }
      return;
    }

    fallback.classList.add('hidden');
    $('btnShutter').disabled = true;

    // Progressive constraint ladder for high-res capture across iOS, Android, and desktop webcams
    const attempts = [
      {
        video: {
          facingMode: { ideal: state.facing },
          width: { ideal: 2560 },
          height: { ideal: 1920 },
        },
        audio: false,
      },
      {
        video: {
          facingMode: state.facing,
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      },
      { video: true, audio: false },
    ];

    let stream = null;
    let lastErr = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastErr = err;
        // If user explicitly denied permission, don't spam repeated prompts
        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
          break;
        }
      }
    }

    if (!stream) {
      fallback.classList.remove('hidden');
      btnHttps.classList.add('hidden');
      btnRetry.classList.remove('hidden');
      const name = lastErr?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        if (isInIframe()) {
          $('fallbackTitle').textContent = '预览窗口限制直接调用摄像头';
          $('fallbackDesc').textContent =
            '你可以用手机扫描控制台二维码调用真机摄像头，或点击下方「开启模拟取景」/「选择图片」立即体验完整拍照保存流程。';
        } else {
          $('fallbackTitle').textContent = '摄像头权限未开启';
          $('fallbackDesc').textContent =
            '请在浏览器地址栏设置中允许访问摄像头后重试，或点击「选择图片 / 系统相机」直接拍照。';
        }
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        $('fallbackTitle').textContent = '未检测到可用摄像头';
        $('fallbackDesc').textContent =
          '当前设备没有摄像头，可点击「开启模拟取景」体验快门预览流程，或「选择图片」上传保存。';
      } else {
        $('fallbackTitle').textContent = '无法启动网页相机';
        $('fallbackDesc').textContent =
          `${lastErr?.message || '摄像头可能正被其他应用占用'}，可重试、改用系统相机或开启模拟取景。`;
      }
      return;
    }

    // If user switched away while awaiting permission, clean up immediately
    if (state.mode !== 'live') {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    state.stream = stream;
    const video = $('cameraVideo');
    video.srcObject = stream;

    // Detect actual facing mode for natural selfie mirror preview
    const track = stream.getVideoTracks()[0];
    const settings = track?.getSettings ? track.getSettings() : {};
    const isFront = settings.facingMode === 'user' || (!settings.facingMode && state.facing === 'user');
    video.classList.toggle('mirrored', isFront);

    // Check hardware torch support (back camera LED)
    try {
      const caps = track?.getCapabilities ? track.getCapabilities() : {};
      if (caps && caps.torch) {
        state.torchSupported = true;
        $('btnTorch').classList.remove('hidden');
      }
    } catch (_) {}

    video.onloadedmetadata = () => {
      video.play().catch(() => {});
      $('btnShutter').disabled = false;
      if (video.videoWidth && video.videoHeight) {
        const badge = $('liveResBadge');
        badge.textContent = `${video.videoWidth} × ${video.videoHeight}`;
        badge.classList.remove('hidden');
      }
    };
  }

  async function toggleTorch() {
    if (!state.stream || !state.torchSupported) return;
    const track = state.stream.getVideoTracks()[0];
    if (!track) return;
    const next = !state.torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] });
      state.torchOn = next;
      $('btnTorch').classList.toggle('active', next);
    } catch (_) {
      showToast('当前摄像头不支持控制补光灯', 'err');
    }
  }

  function syncAutoCropUI() {
    const btn = $('btnAutoCrop');
    if (!btn) return;
    btn.setAttribute('aria-pressed', String(state.autoCrop));
    btn.title = state.autoCrop
      ? '自动裁边已开启：拍完自动裁掉多余背景'
      : '自动裁边已关闭：保留完整画面';
  }

  function showCropBadge(text) {
    const el = $('cropBadge');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(state.cropBadgeTimer);
    state.cropBadgeTimer = setTimeout(() => el.classList.add('hidden'), 1700);
  }

  /**
   * Lightweight document edge detection: estimate the background colour from
   * the four border strips, mark pixels that clearly differ, then keep the
   * dominant content band. Runs on a small sample so it stays fast on phones.
   * Returns the original canvas untouched whenever detection is uncertain.
   */
  function autoCropCanvas(source) {
    const W = source.width;
    const H = source.height;
    const fallback = { canvas: source, width: W, height: H, cropped: false };
    if (!W || !H) return fallback;

    try {
      const maxSample = 280;
      const scale = Math.min(1, maxSample / Math.max(W, H));
      const sw = Math.max(24, Math.round(W * scale));
      const sh = Math.max(24, Math.round(H * scale));

      const sample = document.createElement('canvas');
      sample.width = sw;
      sample.height = sh;
      const sctx = sample.getContext('2d', { willReadFrequently: true });
      if (!sctx) return fallback;
      sctx.drawImage(source, 0, 0, sw, sh);
      const px = sctx.getImageData(0, 0, sw, sh).data;

      const band = Math.max(2, Math.round(Math.min(sw, sh) * 0.02));
      const at = (x, y) => (y * sw + x) * 4;
      const left = new Float32Array(sh * 3);
      const right = new Float32Array(sh * 3);
      const top = new Float32Array(sw * 3);
      const bottom = new Float32Array(sw * 3);

      for (let y = 0; y < sh; y++) {
        let lr = 0, lg = 0, lb = 0, rr = 0, rg = 0, rb = 0;
        for (let x = 0; x < band; x++) {
          const i = at(x, y);
          lr += px[i]; lg += px[i + 1]; lb += px[i + 2];
          const j = at(sw - 1 - x, y);
          rr += px[j]; rg += px[j + 1]; rb += px[j + 2];
        }
        left[y * 3] = lr / band;
        left[y * 3 + 1] = lg / band;
        left[y * 3 + 2] = lb / band;
        right[y * 3] = rr / band;
        right[y * 3 + 1] = rg / band;
        right[y * 3 + 2] = rb / band;
      }

      for (let x = 0; x < sw; x++) {
        let tr = 0, tg = 0, tb = 0, br = 0, bg = 0, bb = 0;
        for (let y = 0; y < band; y++) {
          const i = at(x, y);
          tr += px[i]; tg += px[i + 1]; tb += px[i + 2];
          const j = at(x, sh - 1 - y);
          br += px[j]; bg += px[j + 1]; bb += px[j + 2];
        }
        top[x * 3] = tr / band;
        top[x * 3 + 1] = tg / band;
        top[x * 3 + 2] = tb / band;
        bottom[x * 3] = br / band;
        bottom[x * 3 + 1] = bg / band;
        bottom[x * 3 + 2] = bb / band;
      }

      const rowCount = new Uint32Array(sh);
      const colCount = new Uint32Array(sw);
      const tx = sw > 1 ? 1 / (sw - 1) : 0;
      const ty = sh > 1 ? 1 / (sh - 1) : 0;

      for (let y = 0; y < sh; y++) {
        const ry = y * ty;
        for (let x = 0; x < sw; x++) {
          const rx = x * tx;
          const bgR =
            (left[y * 3] * (1 - rx) + right[y * 3] * rx) * 0.5 +
            (top[x * 3] * (1 - ry) + bottom[x * 3] * ry) * 0.5;
          const bgG =
            (left[y * 3 + 1] * (1 - rx) + right[y * 3 + 1] * rx) * 0.5 +
            (top[x * 3 + 1] * (1 - ry) + bottom[x * 3 + 1] * ry) * 0.5;
          const bgB =
            (left[y * 3 + 2] * (1 - rx) + right[y * 3 + 2] * rx) * 0.5 +
            (top[x * 3 + 2] * (1 - ry) + bottom[x * 3 + 2] * ry) * 0.5;

          const i = at(x, y);
          const dr = px[i] - bgR;
          const dg = px[i + 1] - bgG;
          const db = px[i + 2] - bgB;
          if (dr * dr + dg * dg + db * db > 48 * 48) {
            rowCount[y] += 1;
            colCount[x] += 1;
          }
        }
      }

      let maxRow = 0;
      let maxCol = 0;
      for (let y = 0; y < sh; y++) if (rowCount[y] > maxRow) maxRow = rowCount[y];
      for (let x = 0; x < sw; x++) if (colCount[x] > maxCol) maxCol = colCount[x];
      if (!maxRow || !maxCol) return fallback;

      const rowMin = Math.max(4, maxRow * 0.55);
      const colMin = Math.max(4, maxCol * 0.55);

      let topEdge = sh, bottomEdge = -1, leftEdge = sw, rightEdge = -1;
      for (let y = 0; y < sh; y++) {
        if (rowCount[y] >= rowMin) {
          if (y < topEdge) topEdge = y;
          bottomEdge = y;
        }
      }
      for (let x = 0; x < sw; x++) {
        if (colCount[x] >= colMin) {
          if (x < leftEdge) leftEdge = x;
          rightEdge = x;
        }
      }
      if (bottomEdge < 0 || rightEdge < 0) return fallback;

      const bw = rightEdge - leftEdge + 1;
      const bh = bottomEdge - topEdge + 1;
      const areaRatio = (bw * bh) / (sw * sh);
      const aspect = bw / bh;

      if (areaRatio < 0.05 || areaRatio > 0.97) return fallback;
      if (aspect < 0.18 || aspect > 5.5) return fallback;
      if (leftEdge <= 1 && topEdge <= 1 && rightEdge >= sw - 2 && bottomEdge >= sh - 2) {
        return fallback;
      }

      const pad = Math.round(Math.min(bw, bh) * 0.03);
      const sx = Math.max(0, leftEdge - pad);
      const sy = Math.max(0, topEdge - pad);
      const ex = Math.min(sw, rightEdge + 1 + pad);
      const ey = Math.min(sh, bottomEdge + 1 + pad);

      const cropX = Math.round((sx / sw) * W);
      const cropY = Math.round((sy / sh) * H);
      const cropW = Math.round(((ex - sx) / sw) * W);
      const cropH = Math.round(((ey - sy) / sh) * H);
      if (cropW < 160 || cropH < 120) return fallback;
      if (cropW >= W - 8 && cropH >= H - 8) return fallback;

      const out = document.createElement('canvas');
      out.width = cropW;
      out.height = cropH;
      const octx = out.getContext('2d');
      if (!octx) return fallback;
      octx.drawImage(source, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
      return { canvas: out, width: cropW, height: cropH, cropped: true };
    } catch (_) {
      return fallback;
    }
  }

  function captureLiveFrame() {
    const video = $('cameraVideo');
    if (!state.stream || !video.videoWidth || !video.videoHeight) {
      showToast('摄像头正在准备中，请稍候', 'err');
      return;
    }

    // Visual shutter flash + subtle haptic tap
    const flash = $('shutterFlash');
    flash.classList.add('active');
    requestAnimationFrame(() => {
      setTimeout(() => flash.classList.remove('active'), 70);
    });
    if (navigator.vibrate) {
      try { navigator.vibrate(18); } catch (_) {}
    }

    const w = video.videoWidth;
    const h = video.videoHeight;
    const canvas = $('captureCanvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, w, h);

    // Optional auto crop: detect the document edges and keep only the content.
    let output = canvas;
    let outW = w;
    let outH = h;
    if (state.autoCrop) {
      const cropped = autoCropCanvas(canvas);
      if (cropped.cropped) {
        output = cropped.canvas;
        outW = cropped.width;
        outH = cropped.height;
        showCropBadge(`已自动裁边 ${outW}×${outH}`);
      }
    }

    output.toBlob(
      (blob) => {
        if (!blob) {
          showToast('拍照生成图片失败，请重试', 'err');
          return;
        }
        if (state.liveAutoSave && !hasActiveNameList()) {
          enqueueLiveSave(blob, 'capture.jpg', outW, outH);
        } else {
          openPreview({
            blob,
            originalName: 'capture.jpg',
            width: outW,
            height: outH,
            source: 'live',
          });
        }
      },
      'image/jpeg',
      0.94
    );
  }

  // ---------------------------------------------------------------------------
  // Native Camera & Optional Client-Side Compression
  // ---------------------------------------------------------------------------

  function compressImageFile(file, maxEdge = 2560, quality = 0.9) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        URL.revokeObjectURL(url);
        if (!w || !h) return resolve({ blob: file, width: 0, height: 0, originalName: file.name });

        if (Math.max(w, h) > maxEdge) {
          const ratio = maxEdge / Math.max(w, h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }

        const canvas = $('captureCanvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          (blob) => {
            if (!blob) return resolve({ blob: file, width: w, height: h, originalName: file.name });
            const base = file.name.replace(/\.[^.]+$/, '') || 'photo';
            resolve({ blob, width: w, height: h, originalName: `${base}.jpg` });
          },
          'image/jpeg',
          quality
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        // Browser couldn't decode (e.g. HEIC on desktop Chrome) -> fall back to original raw upload
        resolve({ blob: file, width: 0, height: 0, originalName: file.name });
      };
      img.src = url;
    });
  }

  /**
   * Optional auto crop for photos coming back from the system camera.
   * Returns null to keep the original file whenever decoding/cropping is
   * unavailable or the detector is not confident.
   */
  function cropImageFile(file, fallbackName) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        let canvas = null;
        try {
          const w = img.naturalWidth;
          const h = img.naturalHeight;
          // Very large images can exceed mobile canvas limits; keep original.
          if (!w || !h || w * h > 48 * 1000 * 1000) {
            URL.revokeObjectURL(url);
            return resolve(null);
          }
          canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            URL.revokeObjectURL(url);
            return resolve(null);
          }
          ctx.drawImage(img, 0, 0, w, h);
        } catch (_) {
          URL.revokeObjectURL(url);
          return resolve(null);
        }

        URL.revokeObjectURL(url);
        const crop = autoCropCanvas(canvas);
        if (!crop.cropped) return resolve(null);

        crop.canvas.toBlob(
          (blob) => {
            if (!blob) return resolve(null);
            const base = String(fallbackName || file.name || 'photo').replace(/\.[^.]+$/, '') || 'photo';
            resolve({
              blob,
              width: crop.width,
              height: crop.height,
              originalName: `${base}.jpg`,
            });
          },
          'image/jpeg',
          0.94
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  async function handleFileSelected(file, source) {
    if (!file) return;

    // Native camera always auto-saves directly
    if (source === 'native-back' || source === 'native-front') {
      autoSaveNativePhoto(file, source);
      return;
    }

    if (state.nativeQuality === 'compressed') {
      const result = await compressImageFile(file);
      openPreview({ ...result, source });
    } else {
      openPreview({
        blob: file,
        originalName: file.name || 'photo.jpg',
        width: 0,
        height: 0,
        source,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Native Auto-Save (camera confirm -> direct upload)
  // ---------------------------------------------------------------------------

  function updateRecentThumb(photo) {
    if (!photo?.url) return;
    const thumb = $('recentThumbImg');
    thumb.src = photo.url;
    thumb.onload = () => {
      thumb.classList.remove('hidden');
      $('recentPlaceholderIcon').classList.add('hidden');
    };
  }

  function clearRecentThumb() {
    const thumb = $('recentThumbImg');
    thumb.removeAttribute('src');
    thumb.classList.add('hidden');
    $('recentPlaceholderIcon').classList.remove('hidden');
  }

  function updateSavedBadge() {
    const badge = $('savedCountBadge');
    if (!badge) return;
    badge.textContent = String(state.savedTotal);
    badge.classList.toggle('hidden', state.savedTotal <= 0);
  }

  function updateHistorySubtitle() {
    const subtitle = $('historySubtitle');
    if (!subtitle) return;
    if (!$('historyDrawer').classList.contains('hidden')) {
      subtitle.textContent = `电脑目录「${state.saveDirName}」共 ${state.savedTotal} 张`;
    }
  }

  function applyStats(stats) {
    if (!stats || !Number.isFinite(Number(stats.totalCount))) return false;
    state.savedTotal = Number(stats.totalCount);
    updateSavedBadge();
    updateHistorySubtitle();
    return true;
  }

  function recordSavedPhoto(photo, stats) {
    state.sessionSavedCount += 1;
    if (photo?.relPath) {
      state.sessionSavedRelPaths.add(photo.relPath);
      state.lastSavedRelPath = photo.relPath;
    }
    if (!applyStats(stats)) {
      state.savedTotal += 1;
      updateSavedBadge();
    }
    updateRecentThumb(photo);
  }

  function markSessionDeleted(relPath) {
    if (relPath && state.sessionSavedRelPaths.delete(relPath)) {
      state.sessionSavedCount = Math.max(0, state.sessionSavedCount - 1);
    }
  }

  async function refreshSavedTotal() {
    try {
      const res = await fetch('/api/photos?limit=1', { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data.ok && applyStats({ totalCount: data.totalCount })) return;
    } catch (_) {}
  }

  async function refreshRecentThumbFromServer() {
    try {
      const res = await fetch('/api/photos?limit=1', { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data.ok && data.photos?.length) {
        const photo = data.photos[0];
        state.lastSavedRelPath = photo.relPath;
        updateRecentThumb(photo);
      } else {
        state.lastSavedRelPath = '';
        clearRecentThumb();
      }
      if (res.ok && data.ok) applyStats({ totalCount: data.totalCount });
    } catch (_) {}
  }

  function showAutoSaveOverlay(url, fileName) {
    clearTimeout(state.autoSaveHideTimer);
    state.autoSavePreviewUrl = url;
    $('autoSaveThumb').src = url;
    $('autoSaveTitle').textContent = '正在处理照片…';
    $('autoSaveFileName').textContent = fileName || '';
    $('autoSaveBar').style.width = '0%';
    $('autoSavePct').textContent = '0%';
    $('autoSaveCard').classList.remove('success');
    $('autoSaveOverlay').classList.remove('hidden');
  }

  function hideAutoSaveOverlay() {
    clearTimeout(state.autoSaveHideTimer);
    $('autoSaveOverlay').classList.add('hidden');
    if (state.autoSavePreviewUrl) {
      URL.revokeObjectURL(state.autoSavePreviewUrl);
      state.autoSavePreviewUrl = null;
    }
  }

  async function autoSaveNativePhoto(file, source) {
    if (state.nameSaving) {
      showToast('正在保存当前姓名，请稍候再拍下一位', 'warn', 2400);
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    showAutoSaveOverlay(previewUrl, file.name || 'photo.jpg');

    let result = {
      blob: file,
      originalName: file.name || 'photo.jpg',
      width: 0,
      height: 0,
    };
    const clientId = genId();
    const nameInfo = hasActiveNameList()
      ? {
          customName: state.nameList.currentName,
          nameIndex: state.nameList.currentIndex,
          nameListId: state.nameList.id,
        }
      : null;
    if (nameInfo) {
      state.nameSaving = true;
      renderNameQueue();
      $('autoSaveFileName').textContent = `${nameInfo.customName}.jpg`;
    }

    try {
      if (state.nativeQuality === 'compressed') {
        result = await compressImageFile(file);
        $('autoSaveFileName').textContent = result.originalName;
      }

      if (state.autoCrop) {
        const cropped = await cropImageFile(result.blob, result.originalName || file.name);
        if (cropped) {
          result = { ...result, ...cropped };
          $('autoSaveFileName').textContent = result.originalName;
          showCropBadge(`已自动裁边 ${result.width}×${result.height}`);
        }
      }

      if (!navigator.onLine) {
        const queued = await enqueueOffline({
          id: clientId,
          blob: result.blob,
          originalName: result.originalName,
          subfolder: state.selectedSubfolder,
          customName: nameInfo?.customName || '',
          nameIndex: nameInfo?.nameIndex,
          nameListId: nameInfo?.nameListId || '',
          source: 'native',
        });
        state.nameSaving = false;
        renderNameQueue();
        hideAutoSaveOverlay();
        if (queued) {
          showToast(
            nameInfo
              ? '当前无网络，已离线暂存；名单姓名保持不变，补传成功后再拍下一位'
              : '当前无网络，已离线暂存，联网后自动补传',
            'warn',
            4200
          );
          return;
        }
        openPreview({ ...result, source });
        showToast('手机存储空间不足，未能离线暂存，请保持页面打开后重试', 'err', 4200);
        return;
      }

      $('autoSaveTitle').textContent = '正在保存到电脑…';
      const data = await uploadBlob({
        blob: result.blob,
        originalName: result.originalName,
        subfolder: state.selectedSubfolder,
        customName: nameInfo?.customName || '',
        nameIndex: nameInfo?.nameIndex,
        nameListId: nameInfo?.nameListId || '',
        clientId,
        onProgress: (pct) => {
          $('autoSaveBar').style.width = `${pct}%`;
          $('autoSavePct').textContent = `${pct}%`;
          $('autoSaveTitle').textContent = `正在保存 ${pct}%`;
        },
      });

      $('autoSaveBar').style.width = '100%';
      $('autoSavePct').textContent = '100%';
      $('autoSaveTitle').textContent = '✓ 已保存到电脑';
      $('autoSaveFileName').textContent = data.photo?.relPath || data.photo?.name || result.originalName;
      $('autoSaveCard').classList.add('success');

      recordSavedPhoto(data.photo, data.stats);
      state.nameSaving = false;
      if (nameInfo) {
        if (data.nameProgress) applyNameProgress(data.nameProgress);
        else refreshNameList();
      } else {
        renderNameQueue();
      }
      clearTimeout(state.autoSaveHideTimer);
      state.autoSaveHideTimer = setTimeout(() => {
        hideAutoSaveOverlay();
      }, 1200);

      if (navigator.vibrate) {
        try { navigator.vibrate([20, 30, 20]); } catch (_) {}
      }
    } catch (err) {
      state.nameSaving = false;
      renderNameQueue();
      // PIN required: never queue an unauthorized upload, go to preview + auth
      if (err.status === 401 && err.data?.pinRequired) {
        hideAutoSaveOverlay();
        openPreview({ ...result, source });
        $('pinOverlay').classList.remove('hidden');
        return;
      }

      // Network / server-side transient errors: keep the photo in IndexedDB
      if (err.retryable) {
        const queued = await enqueueOffline({
          id: clientId,
          blob: result.blob,
          originalName: result.originalName,
          subfolder: state.selectedSubfolder,
          customName: nameInfo?.customName || '',
          nameIndex: nameInfo?.nameIndex,
          nameListId: nameInfo?.nameListId || '',
          source: 'native',
        });
        hideAutoSaveOverlay();
        if (queued) {
          showToast(
            nameInfo
              ? '网络不稳，已离线暂存；名单姓名保持不变，补传成功后再拍下一位'
              : '网络不稳，已离线暂存，联网后自动补传',
            'warn',
            4200
          );
          return;
        }
      }

      hideAutoSaveOverlay();
      openPreview({ ...result, source });
      showToast(err.message || '自动保存失败，照片已保留，可手动重试', 'err', 3800);
    }
  }

  // ---------------------------------------------------------------------------
  // Preview Screen, Zoom Inspection, Subfolder Picker, Save & Retake
  // ---------------------------------------------------------------------------

  function resetPreviewZoom() {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    const img = $('previewImage');
    img.style.transform = 'translate(0px, 0px) scale(1)';
    const btn = $('btnToggleZoom');
    btn.textContent = '1× 放大检查';
    btn.classList.remove('zoomed');
  }

  function applyPreviewTransform() {
    const img = $('previewImage');
    img.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
    const btn = $('btnToggleZoom');
    if (state.zoom > 1.05) {
      btn.textContent = `${state.zoom.toFixed(1).replace('.0', '')}× 还原`;
      btn.classList.add('zoomed');
    } else {
      btn.textContent = '1× 放大检查';
      btn.classList.remove('zoomed');
    }
  }

  function openPreview({ blob, originalName, width, height, source }) {
    clearPendingBlob();
    state.pendingBlob = blob;
    state.pendingOriginalName = originalName || 'photo.jpg';
    state.pendingSource = source;
    state.pendingUrl = URL.createObjectURL(blob);

    resetPreviewZoom();
    $('newSubBar').classList.add('hidden');

    state.pendingName = hasActiveNameList()
      ? {
          customName: state.nameList.currentName,
          nameIndex: state.nameList.currentIndex,
          nameListId: state.nameList.id,
        }
      : null;

    const nameInput = $('customNameInput');
    if (state.pendingName) {
      nameInput.value = state.pendingName.customName;
      nameInput.disabled = true;
      nameInput.placeholder = '名单姓名';
      $('nameFieldLabel').textContent = '名单姓名';
    } else {
      nameInput.value = '';
      nameInput.disabled = false;
      nameInput.placeholder = `留空自动命名 (如 ${state.sampleName})`;
      $('nameFieldLabel').textContent = '命名';
    }
    $('btnClearName').classList.add('hidden');
    $('uploadProgressWrap').classList.add('hidden');
    $('uploadProgressBar').style.width = '0%';
    $('btnSavePhoto').disabled = false;
    $('btnRetake').disabled = false;
    $('btnSaveLabel').textContent = '保存到电脑';

    const img = $('previewImage');
    const note = $('previewFallbackNote');
    img.classList.remove('hidden');
    note.classList.add('hidden');

    const sizeStr = formatBytes(blob.size);
    $('previewMetaPill').textContent =
      width && height ? `${width} × ${height} · ${sizeStr}` : `照片大小 · ${sizeStr}`;

    img.onload = () => {
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (nw && nh) {
        $('previewMetaPill').textContent = `${nw} × ${nh} · ${sizeStr}`;
      }
    };
    img.onerror = () => {
      img.classList.add('hidden');
      note.classList.remove('hidden');
      $('previewFallbackFile').textContent = `${state.pendingOriginalName} (${sizeStr})`;
    };
    img.src = state.pendingUrl;

    renderFolderChips();
    fetchSubfolders(); // Ensure latest subfolders from PC
    $('previewScreen').classList.remove('hidden');
  }

  function clearPendingBlob() {
    if (state.pendingUrl) {
      URL.revokeObjectURL(state.pendingUrl);
      state.pendingUrl = null;
    }
    state.pendingBlob = null;
  }

  function closePreview() {
    $('previewScreen').classList.add('hidden');
    $('previewImage').removeAttribute('src');
    state.pendingName = null;
    const nameInput = $('customNameInput');
    nameInput.disabled = false;
    $('nameFieldLabel').textContent = '命名';
    clearPendingBlob();
  }

  function handleRetake() {
    if (state.uploading) return;
    const src = state.pendingSource;
    closePreview();
    // If taken from native camera, immediately re-open native camera for fluid retake experience
    if (src === 'native-back') {
      $('nativeBackInput').click();
    } else if (src === 'native-front') {
      $('nativeFrontInput').click();
    } else if (src === 'live' && !state.stream) {
      startCamera();
    }
  }

  function renderFolderChips() {
    const box = $('previewFolderChips');
    box.innerHTML = '';

    const rootChip = document.createElement('button');
    rootChip.type = 'button';
    rootChip.className = `folder-chip${state.selectedSubfolder === '' ? ' active' : ''}`;
    rootChip.textContent = `${state.saveDirName} (默认)`;
    rootChip.addEventListener('click', () => {
      state.selectedSubfolder = '';
      safeStorageSet('snaplocal_subfolder', '');
      updateConnectionBadge(true);
      renderFolderChips();
    });
    box.appendChild(rootChip);

    for (const f of state.subfolders) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `folder-chip${state.selectedSubfolder === f.name ? ' active' : ''}`;
      chip.textContent = f.name;
      chip.addEventListener('click', () => {
        state.selectedSubfolder = f.name;
        safeStorageSet('snaplocal_subfolder', f.name);
        updateConnectionBadge(true);
        renderFolderChips();
      });
      box.appendChild(chip);
    }

    const addChip = document.createElement('button');
    addChip.type = 'button';
    addChip.className = 'folder-chip add-chip';
    addChip.textContent = '+ 新建';
    addChip.addEventListener('click', () => {
      $('newSubBar').classList.remove('hidden');
      $('newSubInput').value = '';
      $('newSubInput').focus();
    });
    box.appendChild(addChip);
  }

  async function createSubfolderFromMobile() {
    const name = $('newSubInput').value.trim();
    if (!name) return;
    try {
      const res = await fetch('/api/subfolders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '创建失败');
      state.subfolders = data.subfolders || [];
      state.selectedSubfolder = data.name;
      safeStorageSet('snaplocal_subfolder', data.name);
      $('newSubBar').classList.add('hidden');
      updateConnectionBadge(true);
      renderFolderChips();
      showToast(`已创建并选中「${data.name}」`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  function uploadAndSavePhoto() {
    if (state.uploading || !state.pendingBlob) return;
    state.uploading = true;
    const nameInfo = state.pendingName;
    if (nameInfo) {
      state.nameSaving = true;
      renderNameQueue();
    }

    const btnSave = $('btnSavePhoto');
    const btnRetake = $('btnRetake');
    const label = $('btnSaveLabel');
    const progWrap = $('uploadProgressWrap');
    const progBar = $('uploadProgressBar');

    btnSave.disabled = true;
    btnRetake.disabled = true;
    progWrap.classList.remove('hidden');
    progBar.style.width = '5%';
    label.textContent = '正在保存...';

    const params = new URLSearchParams();
    if (state.selectedSubfolder) params.set('subfolder', state.selectedSubfolder);
    const customName = nameInfo ? nameInfo.customName : $('customNameInput').value.trim();
    if (customName) params.set('customName', customName);
    if (nameInfo) {
      params.set('nameIndex', String(nameInfo.nameIndex));
      params.set('nameListId', nameInfo.nameListId);
    }
    if (state.pendingOriginalName) params.set('originalName', state.pendingOriginalName);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?${params.toString()}`, true);
    xhr.setRequestHeader('Content-Type', state.pendingBlob.type || 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
        progBar.style.width = `${pct}%`;
        label.textContent = `保存中 ${pct}%`;
      }
    };

    xhr.onload = () => {
      state.uploading = false;
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch (_) {}

      if (xhr.status === 401 && data.pinRequired) {
        state.nameSaving = false;
        renderNameQueue();
        btnSave.disabled = false;
        btnRetake.disabled = false;
        label.textContent = '重试保存';
        $('pinOverlay').classList.remove('hidden');
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
        progBar.style.width = '100%';
        if (navigator.vibrate) {
          try { navigator.vibrate([20, 30, 20]); } catch (_) {}
        }

        recordSavedPhoto(data.photo, data.stats);

        state.nameSaving = false;
        if (nameInfo) {
          if (data.nameProgress) applyNameProgress(data.nameProgress);
          else refreshNameList();
        } else {
          renderNameQueue();
        }

        const savedPath = data.photo?.relPath || data.photo?.name || '照片';
        closePreview();
        if (nameInfo && data.nameProgress && !data.nameProgress.complete) {
          showToast(`✓ ${nameInfo.customName} 已保存 · 下一位：${data.nameProgress.currentName}`, 'ok', 3000);
        } else if (nameInfo && data.nameProgress?.complete) {
          showToast(`✓ ${nameInfo.customName} 已保存 · 名单全部完成`, 'ok', 3400);
        } else {
          showToast(`✓ 已保存：${savedPath}`, 'ok', 3000);
        }
      } else {
        state.nameSaving = false;
        renderNameQueue();
        // Keep photo in preview so user never loses their shot on network glitch
        btnSave.disabled = false;
        btnRetake.disabled = false;
        progWrap.classList.add('hidden');
        label.textContent = '重试保存';
        showToast(data.error || '保存失败，请检查 Wi-Fi 后重试', 'err', 3500);
      }
    };

    xhr.onerror = () => {
      state.uploading = false;
      state.nameSaving = false;
      renderNameQueue();
      btnSave.disabled = false;
      btnRetake.disabled = false;
      progWrap.classList.add('hidden');
      label.textContent = '重试保存';
      showToast('网络中断，照片仍保留，请重连 Wi-Fi 后重试', 'err', 3800);
    };

    xhr.send(state.pendingBlob);
  }

  // ---------------------------------------------------------------------------
  // Offline Retry Queue (IndexedDB)
  // ---------------------------------------------------------------------------

  const OFFLINE_DB = 'snaplocal-offline';
  const OFFLINE_STORE = 'uploads';

  function genId() {
    try {
      if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    } catch (_) {}
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function openOfflineDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('当前浏览器不支持离线暂存'));
        return;
      }
      const req = indexedDB.open(OFFLINE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
          const store = db.createObjectStore(OFFLINE_STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('无法打开本地暂存'));
    });
  }

  function idbAdd(item) {
    return new Promise((resolve, reject) => {
      if (!state.db) return reject(new Error('离线暂存不可用'));
      const tx = state.db.transaction(OFFLINE_STORE, 'readwrite');
      tx.objectStore(OFFLINE_STORE).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('写入本地暂存失败'));
      tx.onabort = () => reject(tx.error || new Error('写入本地暂存失败'));
    });
  }

  function idbDelete(id) {
    return new Promise((resolve, reject) => {
      if (!state.db) return reject(new Error('离线暂存不可用'));
      const tx = state.db.transaction(OFFLINE_STORE, 'readwrite');
      tx.objectStore(OFFLINE_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('清理本地暂存失败'));
    });
  }

  function idbGetAll() {
    return new Promise((resolve, reject) => {
      if (!state.db) return reject(new Error('离线暂存不可用'));
      const tx = state.db.transaction(OFFLINE_STORE, 'readonly');
      const req = tx.objectStore(OFFLINE_STORE).getAll();
      req.onsuccess = () => {
        const list = (req.result || []).sort((a, b) => a.createdAt - b.createdAt);
        resolve(list);
      };
      req.onerror = () => reject(req.error || new Error('读取本地暂存失败'));
    });
  }

  function idbCount() {
    return new Promise((resolve, reject) => {
      if (!state.db) return reject(new Error('离线暂存不可用'));
      const tx = state.db.transaction(OFFLINE_STORE, 'readonly');
      const req = tx.objectStore(OFFLINE_STORE).count();
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => reject(req.error || new Error('读取本地暂存失败'));
    });
  }

  function setOfflineBar(kind, text) {
    const bar = $('offlineQueueBar');
    if (!bar) return;
    bar.classList.remove('busy', 'error', 'success');
    if (kind) bar.classList.add(kind);
    if (!text) {
      bar.classList.add('hidden');
      $('offlineQueueText').textContent = '';
      return;
    }
    bar.classList.remove('hidden');
    $('offlineQueueText').textContent = text;
  }

  async function refreshOfflineBar() {
    if (!state.idbReady) return;
    let count = 0;
    try {
      count = await idbCount();
    } catch (_) {}
    state.offlineCount = count;

    if (state.offlineFlushing) {
      setOfflineBar('busy', `正在补传… 剩余 ${count} 张`);
      return;
    }
    if (!count) {
      setOfflineBar('', '');
      return;
    }
    if (!navigator.onLine) {
      setOfflineBar('', `已离线暂存 ${count} 张 · 联网后自动补传`);
      return;
    }
    setOfflineBar('', `待补传 ${count} 张 · 点此立即补传`);
  }

  function scheduleOfflineFlush(delay = 1200) {
    clearTimeout(state.offlineFlushTimer);
    state.offlineFlushTimer = setTimeout(() => flushOfflineQueue(), delay);
  }

  async function enqueueOffline({ id, blob, originalName, subfolder, customName, nameIndex, nameListId, source }) {
    if (!state.idbReady) return false;
    const item = {
      id: id || genId(),
      blob,
      originalName: originalName || 'photo.jpg',
      subfolder: subfolder || '',
      customName: customName || '',
      nameIndex: Number.isInteger(nameIndex) ? nameIndex : null,
      nameListId: nameListId || '',
      source: source || '',
      createdAt: Date.now(),
    };
    try {
      await idbAdd(item);
    } catch (_) {
      return false;
    }
    await refreshOfflineBar();
    scheduleOfflineFlush(1200);
    return true;
  }

  function uploadBlob({
    blob,
    originalName,
    subfolder,
    customName,
    nameIndex,
    nameListId,
    clientId,
    onProgress,
  }) {
    return new Promise((resolve, reject) => {
      const params = new URLSearchParams();
      if (subfolder) params.set('subfolder', subfolder);
      if (customName) params.set('customName', customName);
      if (nameListId) params.set('nameListId', nameListId);
      if (Number.isInteger(nameIndex)) params.set('nameIndex', String(nameIndex));
      if (originalName) params.set('originalName', originalName);
      if (clientId) params.set('clientId', clientId);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/upload?${params.toString()}`, true);
      xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
      xhr.timeout = 60000;

      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable || !onProgress) return;
        onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
          if (onProgress) onProgress(100);
          resolve(data);
          return;
        }
        const err = new Error(data.error || `保存失败 (${xhr.status})`);
        err.status = xhr.status;
        err.data = data;
        err.retryable = xhr.status >= 500 || xhr.status === 408 || xhr.status === 429;
        reject(err);
      };

      xhr.onerror = () => {
        const err = new Error('网络中断');
        err.network = true;
        err.retryable = true;
        reject(err);
      };

      xhr.ontimeout = () => {
        const err = new Error('网络超时');
        err.network = true;
        err.retryable = true;
        reject(err);
      };

      xhr.send(blob);
    });
  }

  async function flushOfflineQueue(force = false) {
    if (!state.idbReady || state.offlineFlushing) return;
    if (!$('pinOverlay').classList.contains('hidden')) return;
    if (!navigator.onLine && !force) return;

    let items = [];
    try {
      items = await idbGetAll();
    } catch (_) {
      return;
    }
    if (!items.length) {
      await refreshOfflineBar();
      return;
    }

    state.offlineFlushing = true;
    setOfflineBar('busy', `正在补传… 剩余 ${items.length} 张`);

    let okCount = 0;
    let lastPhoto = null;
    let lastError = null;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      try {
        const data = await uploadBlob({
          blob: item.blob,
          originalName: item.originalName,
          subfolder: item.subfolder,
          customName: item.customName,
          nameIndex: item.nameIndex,
          nameListId: item.nameListId,
          clientId: item.id,
          onProgress: (pct) => {
            setOfflineBar('busy', `补传中 ${pct}% · 剩余 ${items.length - i} 张`);
          },
        });
        await idbDelete(item.id).catch(() => {});
        okCount += 1;
        lastPhoto = data.photo || lastPhoto;

        recordSavedPhoto(data.photo, data.stats);
        if (data.nameProgress) applyNameProgress(data.nameProgress);
        if (item.source === 'live') {
          state.liveBatchCount += 1;
          syncLiveAutoSaveUI();
        }
        setOfflineBar('busy', `补传中 · 剩余 ${items.length - i - 1} 张`);
      } catch (err) {
        lastError = err;
        break;
      }
    }

    state.offlineFlushing = false;

    await refreshOfflineBar();

    if (lastError) {
      if (lastError.status === 401) {
        setOfflineBar('error', `待补传 ${state.offlineCount} 张 · 请先输入 PIN`);
        if ($('pinOverlay').classList.contains('hidden')) {
          $('pinOverlay').classList.remove('hidden');
        }
      } else {
        setOfflineBar('error', '补传失败 · 点此重试');
      }
      return;
    }

    if (okCount > 0) {
      const chip = $('liveSaveChip');
      if (chip && !chip.classList.contains('hidden') && chip.classList.contains('error')) {
        hideLiveChip();
      }
      setOfflineBar('success', `✓ 已补传 ${okCount} 张照片`);
      showToast(`已补传 ${okCount} 张照片`, 'ok', 2200);
      setTimeout(() => {
        if (!state.offlineFlushing) refreshOfflineBar();
      }, 1800);
    }
  }

  async function initOfflineQueue() {
    try {
      state.db = await openOfflineDb();
      state.idbReady = true;
    } catch (_) {
      state.idbReady = false;
      return;
    }

    $('offlineQueueBar').addEventListener('click', () => flushOfflineQueue(true));
    await refreshOfflineBar();
    if (navigator.onLine) scheduleOfflineFlush(1000);

    window.addEventListener('online', () => {
      refreshOfflineBar();
      flushOfflineQueue(true);
    });
    window.addEventListener('offline', () => {
      refreshOfflineBar();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        refreshOfflineBar();
        refreshSavedTotal();
        if (state.offlineCount > 0) flushOfflineQueue();
      }
    });
    setInterval(() => {
      if (state.offlineCount > 0 && navigator.onLine) flushOfflineQueue();
    }, 25000);
  }

  // ---------------------------------------------------------------------------
  // Live View Quick Save Queue
  // ---------------------------------------------------------------------------

  function showLiveChip(text, kind = 'busy', retry = null) {
    const chip = $('liveSaveChip');
    if (!chip) return;
    clearTimeout(state.liveChipTimer);
    chip.classList.remove('hidden', 'success', 'error');
    if (kind === 'success') chip.classList.add('success');
    if (kind === 'error') chip.classList.add('error');
    $('liveSaveChipText').textContent = text;
    chip.onclick = retry || null;
    $('liveResBadge')?.classList.add('hidden');
  }

  function hideLiveChip() {
    const chip = $('liveSaveChip');
    if (!chip) return;
    chip.classList.add('hidden');
    chip.onclick = null;
    if (state.stream) $('liveResBadge')?.classList.remove('hidden');
  }

  function syncLiveAutoSaveUI() {
    const btn = $('btnLiveAutoSave');
    if (!btn) return;
    const nameMode = hasActiveNameList();
    btn.disabled = nameMode;
    btn.classList.toggle('name-mode', nameMode);
    btn.setAttribute('aria-pressed', String(nameMode ? false : state.liveAutoSave));
    btn.title = nameMode
      ? '名单模式：按姓名顺序单拍，保存后自动切换下一位'
      : state.liveAutoSave
        ? '多拍：连续拍摄并自动保存'
        : '单拍：拍完先预览再保存';

    const label = $('liveModeLabel');
    if (label) {
      label.textContent = nameMode
        ? '名单单拍'
        : state.liveAutoSave
          ? (state.liveBatchCount > 0 ? `多拍 ${state.liveBatchCount}` : '多拍')
          : '单拍';
    }

    const finish = $('btnFinishBatch');
    if (finish) {
      finish.classList.toggle(
        'hidden',
        nameMode || !state.liveAutoSave || state.liveBatchCount <= 0
      );
    }
  }

  function finishLiveBatch() {
    const count = state.liveBatchCount;
    if (!count) return;
    state.liveBatchCount = 0;
    syncLiveAutoSaveUI();
    showToast(`本次多拍完成，共 ${count} 张已保存到电脑`, 'ok', 2800);
  }

  function enqueueLiveSave(blob, originalName, width, height) {
    state.liveQueue.push({ id: genId(), blob, originalName, width, height });
    if (!state.liveSaving) processLiveQueue();
  }

  async function processLiveQueue() {
    if (state.liveSaving || !state.liveQueue.length) return;

    // True offline (airplane mode / no Wi-Fi): park immediately, no network wait
    if (!navigator.onLine) {
      const pending = state.liveQueue.splice(0);
      const failed = [];
      for (const it of pending) {
        const ok = await enqueueOffline({
          id: it.id,
          blob: it.blob,
          originalName: it.originalName,
          subfolder: state.selectedSubfolder,
          source: 'live',
        });
        if (!ok) failed.push(it);
      }
      if (failed.length) {
        state.liveQueue.unshift(...failed);
        showLiveChip('离线暂存失败 · 点此重试', 'error', () => processLiveQueue());
        return;
      }
      showLiveChip(
        `已离线暂存 · 待补传 ${state.offlineCount} 张`,
        'error',
        () => flushOfflineQueue(true)
      );
      return;
    }

    const item = state.liveQueue[0];
    state.liveSaving = true;

    const remaining = state.liveQueue.length - 1;
    showLiveChip(remaining > 0 ? `保存中 · 待存 ${remaining} 张` : '正在保存…', 'busy');

    try {
      const data = await uploadBlob({
        blob: item.blob,
        originalName: item.originalName,
        subfolder: state.selectedSubfolder,
        customName: item.customName || '',
        nameIndex: item.nameIndex,
        nameListId: item.nameListId || '',
        clientId: item.id,
        onProgress: (pct) => {
          $('liveSaveChipText').textContent =
            remaining > 0 ? `保存 ${pct}% · 待存 ${remaining} 张` : `正在保存 ${pct}%`;
        },
      });

      state.liveSaving = false;
      state.liveQueue.shift();
      state.liveBatchCount += 1;
      recordSavedPhoto(data.photo, data.stats);
      syncLiveAutoSaveUI();

      if (state.liveQueue.length) {
        processLiveQueue();
      } else {
        showLiveChip('✓ 已保存', 'success');
        state.liveChipTimer = setTimeout(hideLiveChip, 900);
      }
    } catch (err) {
      state.liveSaving = false;

      if (err.status === 401 && err.data?.pinRequired) {
        const current = state.liveQueue.shift();
        hideLiveChip();
        openPreview({ ...current, source: 'live' });
        $('pinOverlay').classList.remove('hidden');
        return;
      }

      // Network/server hiccup: park the file in IndexedDB and keep shooting
      if (err.retryable) {
        const queued = await enqueueOffline({
          id: item.id,
          blob: item.blob,
          originalName: item.originalName,
          subfolder: state.selectedSubfolder,
          source: 'live',
        });
        if (queued) {
          state.liveQueue.shift();
          showLiveChip(
            `已离线暂存 · 待补传 ${state.offlineCount} 张`,
            'error',
            () => flushOfflineQueue(true)
          );
          if (state.liveQueue.length) processLiveQueue();
          return;
        }
      }

      showLiveChip('保存失败 · 点此重试', 'error', () => {
        if (state.liveSaving) return;
        showLiveChip('正在重试…', 'busy');
        processLiveQueue();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // History Drawer (View / Delete Saved Photos)
  // ---------------------------------------------------------------------------

  function updateExportUI() {
    const total = state.historyPhotos.length;
    const count = state.selectedRelPaths.size;
    const countEl = $('exportCount');
    if (countEl) countEl.textContent = `已选 ${count} 张`;
    const selectAll = $('btnSelectAll');
    if (selectAll) {
      selectAll.textContent = total > 0 && count === total ? '取消全选' : '全选';
      selectAll.disabled = total === 0 || state.exporting;
    }
    const zip = $('btnExportZip');
    const pdf = $('btnExportPdf');
    if (zip) {
      zip.disabled = count === 0 || state.exporting;
      zip.textContent = state.exporting === 'zip' ? '打包中…' : '导出 ZIP';
    }
    if (pdf) {
      pdf.disabled = count === 0 || state.exporting;
      pdf.textContent = state.exporting === 'pdf' ? '生成中…' : '导出 PDF';
    }
  }

  function syncRowSelection(row, relPath) {
    const on = state.selectedRelPaths.has(relPath);
    row.classList.toggle('selected', on);
    const box = row.querySelector('.history-check');
    if (box) {
      box.classList.toggle('checked', on);
      box.setAttribute('aria-checked', String(on));
      box.textContent = on ? '✓' : '';
    }
    updateExportUI();
  }

  async function openHistoryDrawer() {
    $('historyDrawer').classList.remove('hidden');
    const list = $('historyList');
    const footer = $('historyFooter');
    state.selectedRelPaths.clear();
    state.historyPhotos = [];
    footer.classList.add('hidden');
    updateExportUI();
    list.innerHTML = '<div class="history-empty">加载中...</div>';
    try {
      const res = await fetch('/api/photos?limit=300', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '加载失败');
      state.savedTotal = data.totalCount;
      updateSavedBadge();
      $('historySubtitle').textContent = `电脑目录「${state.saveDirName}」共 ${data.totalCount} 张`;

      const photos = data.photos || [];
      state.historyPhotos = photos;
      if (!photos.length) {
        list.innerHTML = '<div class="history-empty">暂无已保存的照片，快去拍一张吧</div>';
        return;
      }

      list.innerHTML = '';
      footer.classList.remove('hidden');
      updateExportUI();

      for (const p of photos) {
        const row = document.createElement('div');
        row.className = 'history-item';
        row.setAttribute('role', 'checkbox');
        row.setAttribute('aria-checked', 'false');

        const box = document.createElement('button');
        box.type = 'button';
        box.className = 'history-check';
        box.setAttribute('role', 'checkbox');
        box.setAttribute('aria-checked', 'false');
        box.setAttribute('aria-label', `选择 ${p.name}`);

        const img = document.createElement('img');
        img.src = p.url;
        img.alt = p.name;
        img.loading = 'lazy';

        const info = document.createElement('div');
        info.className = 'history-info';
        const nameEl = document.createElement('div');
        nameEl.className = 'history-name';
        nameEl.textContent = p.relPath;
        const metaEl = document.createElement('div');
        metaEl.className = 'history-meta';
        const d = new Date(p.mtime);
        const pad = (n) => String(n).padStart(2, '0');
        metaEl.textContent = `${formatBytes(p.size)} · ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        info.append(nameEl, metaEl);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'history-del-btn';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          delBtn.disabled = true;
          delBtn.textContent = '...';
          try {
            const delRes = await fetch('/api/photos', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ relPath: p.relPath }),
            });
            const delData = await delRes.json();
            if (!delRes.ok || !delData.ok) throw new Error(delData.error || '删除失败');
            row.remove();
            state.historyPhotos = state.historyPhotos.filter((item) => item.relPath !== p.relPath);
            state.selectedRelPaths.delete(p.relPath);
            const wasThumb = state.lastSavedRelPath === p.relPath;
            markSessionDeleted(p.relPath);
            if (!applyStats(delData.stats)) await refreshSavedTotal();
            updateHistorySubtitle();
            updateExportUI();
            if (!state.historyPhotos.length) {
              list.innerHTML = '<div class="history-empty">暂无已保存的照片，快去拍一张吧</div>';
              footer.classList.add('hidden');
            }
            if (wasThumb) refreshRecentThumbFromServer();
            showToast(`已删除 ${p.name}`, 'ok');
          } catch (err) {
            delBtn.disabled = false;
            delBtn.textContent = '删除';
            showToast(err.message, 'err');
          }
        });

        row.append(box, img, info, delBtn);

        const toggle = () => {
          if (state.exporting) return;
          if (state.selectedRelPaths.has(p.relPath)) state.selectedRelPaths.delete(p.relPath);
          else state.selectedRelPaths.add(p.relPath);
          syncRowSelection(row, p.relPath);
        };
        row.addEventListener('click', toggle);
        box.addEventListener('click', (e) => {
          e.stopPropagation();
          toggle();
        });

        list.appendChild(row);
      }
    } catch (err) {
      list.innerHTML = `<div class="history-empty">${err.message}</div>`;
    }
  }

  async function exportSelectedPhotos(format) {
    if (state.exporting) return;
    const relPaths = state.historyPhotos
      .map((p) => p.relPath)
      .filter((relPath) => state.selectedRelPaths.has(relPath));
    if (!relPaths.length) return;

    state.exporting = format;
    updateExportUI();
    try {
      const res = await fetch(`/api/export/${format}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relPaths }),
      });
      if (!res.ok) {
        let message = '导出失败';
        try {
          const data = await res.json();
          if (data && data.error) message = data.error;
        } catch (_) {}
        throw new Error(message);
      }

      const skipped = Number(res.headers.get('X-Export-Skipped') || 0);
      const blob = await res.blob();
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `SnapLocal_${stamp}.${format === 'zip' ? 'zip' : 'pdf'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      if (skipped > 0) {
        showToast(`已导出 ${relPaths.length - skipped} 张，${skipped} 张非 JPG 已跳过`, 'warn', 3600);
      } else {
        showToast(`已导出 ${relPaths.length} 张照片`, 'ok', 3000);
      }
    } catch (err) {
      showToast(err.message, 'err', 3600);
    } finally {
      state.exporting = false;
      updateExportUI();
    }
  }

  // ---------------------------------------------------------------------------
  // Preview Zoom & Drag Pan Interaction
  // ---------------------------------------------------------------------------

  function bindPreviewZoom() {
    const stage = $('previewStage');
    const img = $('previewImage');
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originX = 0;
    let originY = 0;
    let lastTap = 0;

    $('btnToggleZoom').addEventListener('click', () => {
      if (state.zoom > 1.05) {
        resetPreviewZoom();
      } else {
        state.zoom = 2.2;
        state.panX = 0;
        state.panY = 0;
        applyPreviewTransform();
      }
    });

    stage.addEventListener('pointerdown', (e) => {
      const now = Date.now();
      if (now - lastTap < 280) {
        // Double tap toggles zoom
        if (state.zoom > 1.05) {
          resetPreviewZoom();
        } else {
          state.zoom = 2.2;
          state.panX = 0;
          state.panY = 0;
          applyPreviewTransform();
        }
        lastTap = 0;
        return;
      }
      lastTap = now;

      if (state.zoom <= 1.05) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      originX = state.panX;
      originY = state.panY;
      img.classList.add('dragging');
      stage.setPointerCapture?.(e.pointerId);
    });

    stage.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const maxOffset = 220;
      state.panX = Math.max(-maxOffset, Math.min(maxOffset, originX + (e.clientX - startX)));
      state.panY = Math.max(-maxOffset, Math.min(maxOffset, originY + (e.clientY - startY)));
      applyPreviewTransform();
    });

    const endDrag = () => {
      dragging = false;
      img.classList.remove('dragging');
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    // Two-finger pinch-to-zoom on touchscreens
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    stage.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        dragging = false;
        img.classList.add('dragging');
        pinchStartDist = touchDist(e.touches[0], e.touches[1]);
        pinchStartZoom = state.zoom;
      }
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && pinchStartDist > 0) {
        const dist = touchDist(e.touches[0], e.touches[1]);
        const nextZoom = Math.max(1, Math.min(4, pinchStartZoom * (dist / pinchStartDist)));
        state.zoom = nextZoom;
        if (nextZoom <= 1.02) {
          state.panX = 0;
          state.panY = 0;
        }
        applyPreviewTransform();
      }
    }, { passive: true });

    stage.addEventListener('touchend', (e) => {
      if (e.touches.length < 2) {
        pinchStartDist = 0;
        img.classList.remove('dragging');
        if (state.zoom < 1.05) resetPreviewZoom();
      }
    }, { passive: true });
  }

  // ---------------------------------------------------------------------------
  // Event Bindings & Bootstrap
  // ---------------------------------------------------------------------------

  function bindEvents() {
    // Mode switcher tabs
    document.querySelectorAll('.mode-tab').forEach((tab) => {
      tab.addEventListener('click', () => applyMode(tab.dataset.mode));
    });

    // Live camera tools
    $('btnGrid').addEventListener('click', () => {
      state.gridOn = !state.gridOn;
      $('btnGrid').classList.toggle('active', state.gridOn);
      $('gridOverlay').classList.toggle('hidden', !state.gridOn);
    });

    $('btnTorch').addEventListener('click', toggleTorch);

    $('btnAutoCrop').addEventListener('click', () => {
      state.autoCrop = !state.autoCrop;
      safeStorageSet('snaplocal_auto_crop', state.autoCrop ? '1' : '0');
      syncAutoCropUI();
      showToast(
        state.autoCrop ? '自动裁边已开启：拍完自动裁掉多余背景' : '自动裁边已关闭：保留完整画面',
        'ok',
        2000
      );
    });
    syncAutoCropUI();
    $('btnRetryCamera').addEventListener('click', startCamera);
    $('btnSwitchToNative').addEventListener('click', () => applyMode('native'));
    $('btnMockCamera').addEventListener('click', startMockCamera);

    // Show back-to-console button when navigated from dashboard or inside preview iframe
    const params = new URLSearchParams(window.location.search);
    if (params.get('from') === 'dashboard' || isInIframe()) {
      $('btnBackConsole').classList.remove('hidden');
    }

    // Main shutter button (works in both modes!)
    $('btnShutter').addEventListener('click', () => {
      if (state.mode === 'live') {
        captureLiveFrame();
      } else {
        $('nativeBackInput').click();
      }
    });

    // Right dock button: flip camera in live mode, open album in native mode
    $('btnRightAction').addEventListener('click', () => {
      if (state.mode === 'live') {
        const wasMock = state.isMockStream;
        state.facing = state.facing === 'environment' ? 'user' : 'environment';
        if (wasMock) {
          startMockCamera();
        } else {
          startCamera();
        }
      } else {
        $('albumPickInput').click();
      }
    });

    // Native mode buttons & file inputs
    $('btnTriggerBackCam').addEventListener('click', () => $('nativeBackInput').click());
    $('btnTriggerFrontCam').addEventListener('click', () => $('nativeFrontInput').click());
    $('btnTriggerAlbum').addEventListener('click', () => $('albumPickInput').click());

    $('nativeBackInput').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) handleFileSelected(f, 'native-back');
    });
    $('nativeFrontInput').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) handleFileSelected(f, 'native-front');
    });
    $('albumPickInput').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) handleFileSelected(f, 'album');
    });

    // Live auto-save toggle
    const liveToggle = $('btnLiveAutoSave');
    if (liveToggle) {
      liveToggle.addEventListener('click', () => {
        if (hasActiveNameList()) {
          showToast('名单模式下按顺序单拍，保存后自动切换下一位', 'warn', 2400);
          return;
        }
        state.liveAutoSave = !state.liveAutoSave;
        state.liveBatchCount = 0;
        safeStorageSet('snaplocal_live_autosave', state.liveAutoSave ? '1' : '0');
        syncLiveAutoSaveUI();
        showToast(
          state.liveAutoSave ? '多拍已开启：连续按快门，后台自动保存' : '单拍模式：拍完先预览再保存',
          'ok',
          2000
        );
      });
      syncLiveAutoSaveUI();
    }
    $('btnFinishBatch').addEventListener('click', finishLiveBatch);
    $('btnSkipName').addEventListener('click', skipActiveName);

    // Native quality toggle
    document.querySelectorAll('.q-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.nativeQuality = btn.dataset.quality;
        document.querySelectorAll('.q-btn').forEach((b) =>
          b.classList.toggle('active', b === btn)
        );
      });
    });

    // Preview screen controls
    $('btnRetake').addEventListener('click', handleRetake);
    $('btnSavePhoto').addEventListener('click', uploadAndSavePhoto);

    $('customNameInput').addEventListener('input', (e) => {
      $('btnClearName').classList.toggle('hidden', !e.target.value);
    });
    $('btnClearName').addEventListener('click', () => {
      $('customNameInput').value = '';
      $('btnClearName').classList.add('hidden');
      $('customNameInput').focus();
    });

    $('btnCreateSubConfirm').addEventListener('click', createSubfolderFromMobile);
    $('newSubInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        createSubfolderFromMobile();
      }
    });
    $('btnCreateSubCancel').addEventListener('click', () => {
      $('newSubBar').classList.add('hidden');
    });

    bindPreviewZoom();

    // History drawer
    $('btnOpenHistory').addEventListener('click', openHistoryDrawer);
    $('btnCloseHistory').addEventListener('click', () => $('historyDrawer').classList.add('hidden'));
    $('historyDrawer').addEventListener('click', (e) => {
      if (e.target === $('historyDrawer')) $('historyDrawer').classList.add('hidden');
    });

    $('btnSelectAll').addEventListener('click', () => {
      if (state.exporting) return;
      const allSelected =
        state.historyPhotos.length > 0 &&
        state.selectedRelPaths.size === state.historyPhotos.length;
      state.selectedRelPaths.clear();
      if (!allSelected) {
        for (const p of state.historyPhotos) state.selectedRelPaths.add(p.relPath);
      }
      document.querySelectorAll('#historyList .history-item').forEach((row, idx) => {
        const p = state.historyPhotos[idx];
        if (p) syncRowSelection(row, p.relPath);
      });
      updateExportUI();
    });
    $('btnExportZip').addEventListener('click', () => exportSelectedPhotos('zip'));
    $('btnExportPdf').addEventListener('click', () => exportSelectedPhotos('pdf'));

    // Mobile PIN auth form
    $('mobilePinForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('mobilePinError');
      errEl.classList.add('hidden');
      const pin = $('mobilePinInput').value.trim();
      try {
        const res = await fetch('/api/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '验证失败');
        $('mobilePinInput').value = '';
        $('pinOverlay').classList.add('hidden');
        await bootstrapAuthenticated();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // Re-acquire live camera cleanly after phone lock/unlock or app switch
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (state.mode === 'live') stopCamera();
      } else {
        if (state.mode === 'live' && $('pinOverlay').classList.contains('hidden')) {
          startCamera();
        }
      }
    });
  }

  async function bootstrapAuthenticated() {
    await fetchSubfolders();
    await refreshSavedTotal();
    await refreshNameList();
    connectSse();
    if (state.idbReady) flushOfflineQueue();
    // Only start camera if not currently viewing a pending photo
    if ($('previewScreen').classList.contains('hidden')) {
      applyMode(state.mode);
    }
  }

  async function init() {
    bindEvents();
    initOfflineQueue();
    try {
      const ok = await fetchStatus();
      if (ok) {
        await bootstrapAuthenticated();
      }
    } catch (_) {
      updateConnectionBadge(false);
      applyMode(state.mode);
    }
  }

  init();
})();
