// ch.rip content script for https://*.chirpbooks.com/player/*
// Runs directly inside the user's real browser — no WebDriver / Chrome for Testing needed.

(() => {
  if (window.__chripInitialized) return;
  window.__chripInitialized = true;

  const STORAGE_PREFIX = 'chrip_book_';
  const DOWNLOADED_BOOKS_KEY = 'chrip_downloaded_books';
  const PLAYER_ID_RE = /\/player\/(\d+)/;
  const AUDIO_EXT_RE = /\.(m4a|mp3)(\?|#|$)/i;
  const URL_WAIT_TIMEOUT_MS = 45_000;

  let isRunning = false;
  let stopRequested = false;
  let latestAudioUrl = null;
  let latestAudioTs = 0;
  let lastDownloadId = null;
  let keepAlivePort = null;
  let keepAliveTimer = null;

  const urlWaiters = [];

  function getCurrentBookId() {
    const match = window.location.pathname.match(PLAYER_ID_RE);
    return match ? match[1] : null;
  }

  // Randomize delay around baseSec (roughly 0.7x to 1.4x) to avoid robotic intervals
  function computeJitteredDelaySec(baseSec) {
    if (!Number.isFinite(baseSec) || baseSec <= 0) return 0;
    const factor = 0.7 + Math.random() * 0.7; // [0.7, 1.4)
    return Math.max(0.5, Math.round(baseSec * factor * 10) / 10);
  }

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function interruptibleSleep(ms) {
    const step = 250;
    let elapsed = 0;
    while (elapsed < ms) {
      if (stopRequested) return false;
      const wait = Math.min(step, ms - elapsed);
      await sleep(wait);
      elapsed += wait;
    }
    return !stopRequested;
  }

  // Matches chrip.js filename() sanitization + extra Windows/Chrome path safety
  function sanitizeName(name, maxLen = 160) {
    let cleaned = String(name || '')
      .replaceAll('&', 'and')
      .replaceAll(':', ' -')
      .replaceAll(/[^a-z0-9 ._-]+/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!cleaned) cleaned = 'untitled';
    if (cleaned.length > maxLen) {
      cleaned = cleaned.slice(0, maxLen).replace(/[.\s]+$/g, '');
    }
    return cleaned;
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || bytes < 0) return 'unknown size';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function isAudioUrl(url) {
    if (!url) return false;
    if (AUDIO_EXT_RE.test(url)) return true;
    const lower = url.toLowerCase();
    return lower.includes('.m4a') || lower.includes('.mp3');
  }

  function getUrlKey(url) {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname}`;
    } catch {
      return String(url || '').split('?')[0];
    }
  }

  function getUrlSecondsRemaining(url) {
    try {
      const exp = Number(new URL(url).searchParams.get('Expires'));
      if (Number.isFinite(exp) && exp > 0) {
        return Math.floor(exp - Date.now() / 1000);
      }
    } catch {
      // ignore
    }
    return null;
  }

  function isUrlFresh(url, minSeconds = 12) {
    const rem = getUrlSecondsRemaining(url);
    return rem === null || rem >= minSeconds;
  }

  // ---------------------------------------------------------------------------
  // Audio URL capture (service worker webRequest + Performance API fallback)
  // ---------------------------------------------------------------------------

  function onAudioUrlReceived(url, ts = Date.now()) {
    if (!isAudioUrl(url)) return;
    if (!isUrlFresh(url, 5)) return;
    latestAudioUrl = url;
    latestAudioTs = ts;
    const key = getUrlKey(url);
    for (let i = urlWaiters.length - 1; i >= 0; i--) {
      const waiter = urlWaiters[i];
      if (!waiter.ignoreSet.has(key)) {
        urlWaiters.splice(i, 1);
        waiter.resolve(url);
      }
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'AUDIO_URL' && msg.url) {
      onAudioUrlReceived(msg.url, msg.ts || Date.now());
      return false;
    }
    if (msg.type === 'TRIGGER_IFRAME_DOWNLOAD' && msg.url) {
      let frame = document.getElementById('chrip-dl-iframe');
      if (frame) frame.remove();
      frame = document.createElement('iframe');
      frame.id = 'chrip-dl-iframe';
      frame.style.cssText = 'display:none!important;width:0;height:0;border:0;position:absolute;left:-9999px;';
      frame.src = msg.url;
      document.body.appendChild(frame);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'CLEANUP_IFRAME') {
      const frame = document.getElementById('chrip-dl-iframe');
      if (frame) frame.remove();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'TOGGLE_HUD') {
      const root = document.getElementById('chrip-hud');
      if (root) root.classList.toggle('chrip-collapsed');
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'GET_STATUS') {
      sendResponse({
        isRunning,
        book: getBookMeta()?.dirName || null,
      });
      return false;
    }
    return false;
  });

  function checkPerformanceEntries(ignoreSet) {
    try {
      const entries = performance.getEntriesByType('resource');
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i].name;
        if (isAudioUrl(name) && !ignoreSet.has(getUrlKey(name)) && isUrlFresh(name)) {
          return name;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  function waitForNewAudioUrl(ignoreSet, timeoutMs = URL_WAIT_TIMEOUT_MS) {
    if (latestAudioUrl && !ignoreSet.has(getUrlKey(latestAudioUrl)) && isUrlFresh(latestAudioUrl)) {
      return Promise.resolve(latestAudioUrl);
    }

    const perfUrl = checkPerformanceEntries(ignoreSet);
    if (perfUrl) {
      latestAudioUrl = perfUrl;
      return Promise.resolve(perfUrl);
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        ignoreSet,
        resolve: (url) => {
          cleanup();
          resolve(url);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      urlWaiters.push(waiter);

      const poll = setInterval(() => {
        if (stopRequested) {
          waiter.reject(new Error('STOPPED'));
          return;
        }
        const fromPerf = checkPerformanceEntries(ignoreSet);
        if (fromPerf) {
          latestAudioUrl = fromPerf;
          waiter.resolve(fromPerf);
        }
      }, 500);

      const timer = setTimeout(() => {
        waiter.reject(new Error('Timed out waiting for chapter audio URL.'));
      }, timeoutMs);

      function cleanup() {
        clearTimeout(timer);
        clearInterval(poll);
        const idx = urlWaiters.indexOf(waiter);
        if (idx !== -1) urlWaiters.splice(idx, 1);
      }
    });
  }

  // Ask service worker for any audio URL captured before content script loaded
  chrome.runtime.sendMessage({ type: 'GET_LATEST_URL' }, (resp) => {
    if (!chrome.runtime.lastError && resp && resp.url) {
      onAudioUrlReceived(resp.url, resp.ts);
    }
  });

  // ---------------------------------------------------------------------------
  // Keep-alive for MV3 service worker during active download
  // ---------------------------------------------------------------------------

  function startKeepAlive() {
    stopKeepAlive();
    try {
      keepAlivePort = chrome.runtime.connect({ name: 'chrip-keepalive' });
      keepAlivePort.onDisconnect.addListener(() => {
        keepAlivePort = null;
        if (isRunning) {
          setTimeout(() => {
            if (isRunning) startKeepAlive();
          }, 500);
        }
      });
      keepAliveTimer = setInterval(() => {
        if (keepAlivePort) {
          try {
            keepAlivePort.postMessage({ ping: Date.now() });
          } catch {
            // reconnect handled by onDisconnect
          }
        }
      }, 15_000);
    } catch {
      // ignore
    }
  }

  function stopKeepAlive() {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (keepAlivePort) {
      try {
        keepAlivePort.disconnect();
      } catch {
        // ignore
      }
      keepAlivePort = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Chirp player DOM helpers
  // ---------------------------------------------------------------------------

  function findCoverUrl() {
    const candidates = [
      document.querySelector('img.cover-image'),
      document.querySelector('.cover-image img'),
      document.querySelector('.cover-image'),
      document.querySelector('img[data-testid="cover-image-image"]'),
      document.querySelector('#webplayer img[src*="cover_images"]'),
      document.querySelector('#webplayer img[src*="img.chirpbooks.com"]'),
      document.querySelector('img[src*="cover_images"]'),
    ];

    let rawUrl = null;
    for (const el of candidates) {
      if (!el) continue;
      const src = el.currentSrc || el.getAttribute('src') || el.src;
      if (src && /^https?:\/\//i.test(src)) {
        rawUrl = src;
        break;
      }
      const bg = getComputedStyle(el).backgroundImage || '';
      const bgMatch = bg.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
      if (bgMatch) {
        rawUrl = bgMatch[1];
        break;
      }
    }

    if (!rawUrl) return null;

    // Cloudinary f_auto serves WebP/AVIF to Chrome, which can cause .webp renaming or repack issues;
    // request an actual JPEG directly when served from Cloudinary /image/upload/.
    if (/\/image\/upload\//i.test(rawUrl)) {
      rawUrl = rawUrl.replace(/(\/image\/upload\/[^/]*?)f_auto/i, '$1f_jpg');
    }

    return rawUrl;
  }

  function getBookMeta() {
    const titleEl = document.querySelector('.book-title');
    if (!titleEl) return null;
    const rawTitle = (titleEl.textContent || '').trim();
    if (!rawTitle) return null;

    const creditEls = Array.from(document.querySelectorAll('.credit'));
    const rawCredits = creditEls
      .map((el) => (el.textContent || '').trim())
      .filter(Boolean)
      .join(' - ');

    const coverSrc = findCoverUrl();

    const dirName = rawCredits
      ? sanitizeName(`${rawTitle} - ${rawCredits}`)
      : sanitizeName(rawTitle);

    return {
      rawTitle,
      rawCredits,
      dirName,
      coverSrc,
    };
  }

  function getCurrentChapterName() {
    const el = document.querySelector('.chapter');
    return el ? (el.textContent || '').trim() : '';
  }

  function isPlayerErrorVisible() {
    const text = document.body?.innerText || '';
    return (
      text.includes('error loading your audiobook') ||
      text.includes('There was an error loading')
    );
  }

  function pausePlayback() {
    const playingBtn = document.querySelector('.play-pause.playing');
    if (playingBtn) {
      playingBtn.click();
      return true;
    }
    return false;
  }

  function startPlayback() {
    const pausedBtn = document.querySelector('.play-pause.paused');
    if (pausedBtn) {
      pausedBtn.click();
      return true;
    }
    const genericBtn = document.querySelector('.play-pause');
    if (genericBtn && !genericBtn.classList.contains('playing')) {
      genericBtn.click();
      return true;
    }
    return false;
  }

  function getNextChapterButton() {
    return document.querySelector('.next-chapter');
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.classList.contains('disabled')) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Persistent per-book resume state
  // ---------------------------------------------------------------------------

  async function loadBookState(dirName) {
    const key = STORAGE_PREFIX + dirName;
    const res = await chrome.storage.local.get(key);
    return (
      res[key] || {
        nextTrackNum: 1,
        downloadedUrls: [],
        lastChapter: null,
        coverDownloaded: false,
      }
    );
  }

  async function saveBookState(dirName, state) {
    const key = STORAGE_PREFIX + dirName;
    await chrome.storage.local.set({ [key]: state });
  }

  async function resetBookState(dirName) {
    const key = STORAGE_PREFIX + dirName;
    await chrome.storage.local.remove(key);
    const bookId = getCurrentBookId();
    if (bookId) {
      await removeDownloadedBookRecord(bookId);
    }
  }

  async function getDownloadedBookRecord(bookId) {
    if (!bookId) return null;
    const res = await chrome.storage.local.get(DOWNLOADED_BOOKS_KEY);
    const map = res[DOWNLOADED_BOOKS_KEY] || {};
    return map[bookId] || null;
  }

  async function upsertDownloadedBookRecord(bookId, patch) {
    if (!bookId) return null;
    const res = await chrome.storage.local.get(DOWNLOADED_BOOKS_KEY);
    const map = res[DOWNLOADED_BOOKS_KEY] || {};
    const prev = map[bookId] || { bookId };
    const next = { ...prev, ...patch, bookId, updatedAt: Date.now() };
    map[bookId] = next;
    await chrome.storage.local.set({ [DOWNLOADED_BOOKS_KEY]: map });
    updateMarkedButton(next);
    return next;
  }

  async function removeDownloadedBookRecord(bookId) {
    if (!bookId) return;
    const res = await chrome.storage.local.get(DOWNLOADED_BOOKS_KEY);
    const map = res[DOWNLOADED_BOOKS_KEY] || {};
    if (bookId in map) {
      delete map[bookId];
      await chrome.storage.local.set({ [DOWNLOADED_BOOKS_KEY]: map });
    }
    updateMarkedButton(null);
  }

  // ---------------------------------------------------------------------------
  // Download bridge
  // ---------------------------------------------------------------------------

  function sendDownload(url, filename, isAudio) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        { type: 'DOWNLOAD_FILE', url, filename, isAudio },
        (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: 'No response from extension service worker' });
        }
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Main download loop
  // ---------------------------------------------------------------------------

  async function runDownloader() {
    if (isRunning) return;

    const meta = getBookMeta();
    if (!meta) {
      setStatus('Could not find book title yet. Wait for the player to finish loading.', 'error');
      return;
    }

    isRunning = true;
    stopRequested = false;
    startKeepAlive();
    updateButtons();

    try {
      const state = await loadBookState(meta.dirName);
      const startTrackInput = document.getElementById('chrip-start-track');
      const delayInput = document.getElementById('chrip-delay');

      const userStartTrack = parseInt(startTrackInput?.value || '1', 10);
      let trackNum = Number.isFinite(userStartTrack) && userStartTrack >= 1
        ? userStartTrack
        : state.nextTrackNum;

      const delaySec = Math.max(0, Math.min(60, parseFloat(delayInput?.value || '5') || 5));

      const seenUrls = new Set((state.downloadedUrls || []).map(getUrlKey));
      const baseFolder = `ch.rip/${meta.dirName}`;

      // 1. Always download cover.jpg (tiny file, overwrite ensures it's present even after folder cleanup)
      if (meta.coverSrc) {
        setStatus('Downloading cover.jpg...', 'working');
        const coverRes = await sendDownload(meta.coverSrc, `${baseFolder}/cover.jpg`, false);
        if (coverRes.ok) {
          state.coverDownloaded = true;
          lastDownloadId = coverRes.downloadId ?? lastDownloadId;
          await saveBookState(meta.dirName, state);
          appendLog(`Saved cover.jpg (${formatBytes(coverRes.fileSize)})`);
        } else {
          appendLog(`Cover download failed (${coverRes.error})`);
        }
      } else {
        appendLog('Warning: cover image URL not found on player page');
      }

      if (stopRequested) throw new Error('STOPPED');

      // 2. If we don't already have a fresh unseen audio URL buffered, trigger play
      if (!latestAudioUrl || seenUrls.has(getUrlKey(latestAudioUrl)) || !isUrlFresh(latestAudioUrl)) {
        const rem = latestAudioUrl ? getUrlSecondsRemaining(latestAudioUrl) : null;
        if (rem !== null && rem < 12) {
          appendLog(`Cached chapter URL expired (${rem}s left) — requesting fresh link...`);
          latestAudioUrl = null;
          setStatus('Previous audio link expired. Press Play or click the chapter to refresh...', 'working');
        } else {
          setStatus('Starting playback to capture chapter audio URL...', 'working');
        }
        startPlayback();
      }

      let downloadedThisSession = 0;

      while (!stopRequested) {
        if (isPlayerErrorVisible()) {
          setStatus('Chirp player showed an error loading the audiobook. Reload the page and click Resume.', 'error');
          break;
        }

        setStatus(`Waiting for track ${String(trackNum).padStart(4, '0')} audio URL...`, 'working');

        let audioUrl;
        try {
          audioUrl = await waitForNewAudioUrl(seenUrls, URL_WAIT_TIMEOUT_MS);
        } catch (err) {
          if (err.message === 'STOPPED') break;
          // One gentle nudge: try pressing play if player is paused
          if (startPlayback()) {
            setStatus('Nudged play button, waiting for audio URL...', 'working');
            audioUrl = await waitForNewAudioUrl(seenUrls, 20_000);
          } else {
            throw err;
          }
        }

        if (stopRequested) break;

        // Pause playback while downloading so chapter doesn't advance underneath us
        pausePlayback();
        await sleep(300);

        const chapterName = getCurrentChapterName() || `Chapter ${trackNum}`;
        const padded = String(trackNum).padStart(4, '0');
        // Keep .m4a naming to match chrip.js & repack.js expectations
        const fileNameOnly = sanitizeName(`${meta.rawTitle} - ${padded} - ${chapterName}`) + '.m4a';
        const fullRelPath = `${baseFolder}/${fileNameOnly}`;

        setStatus(`Downloading ${padded}: ${chapterName}...`, 'working');
        const dlRes = await sendDownload(audioUrl, fullRelPath, true);

        if (!dlRes.ok) {
          setStatus(`Download failed on track ${padded}: ${dlRes.error}`, 'error');
          appendLog(`FAILED ${padded}: ${dlRes.error}`);
          break;
        }

        lastDownloadId = dlRes.downloadId ?? lastDownloadId;
        seenUrls.add(getUrlKey(audioUrl));
        downloadedThisSession++;

        state.downloadedUrls = Array.from(seenUrls);
        state.lastChapter = chapterName;
        state.nextTrackNum = trackNum + 1;
        await saveBookState(meta.dirName, state);

        const bookId = getCurrentBookId();
        if (bookId) {
          await upsertDownloadedBookRecord(bookId, {
            title: meta.rawTitle,
            dirName: meta.dirName,
            status: 'partial',
            tracksDownloaded: state.downloadedUrls.length,
          });
        }

        if (startTrackInput) startTrackInput.value = String(state.nextTrackNum);
        updateProgressLabel(meta.dirName, state);
        appendLog(`Saved ${padded} — ${chapterName} (${formatBytes(dlRes.fileSize)})`);

        trackNum++;

        // Check if there is a next chapter
        const nextBtn = getNextChapterButton();
        if (!isButtonEnabled(nextBtn)) {
          if (bookId) {
            await upsertDownloadedBookRecord(bookId, {
              title: meta.rawTitle,
              dirName: meta.dirName,
              status: 'complete',
              tracksDownloaded: Math.max(state.downloadedUrls.length, trackNum - 1),
              completedAt: Date.now(),
            });
          }
          setStatus(`Complete! Downloaded ${downloadedThisSession} chapter(s) to Downloads/${baseFolder}`, 'done');
          appendLog('Reached final chapter — book complete & marked in Library!');
          break;
        }

        // Wait a jittered interval before advancing to avoid rate limiting
        if (delaySec > 0) {
          const waitSec = computeJitteredDelaySec(delaySec);
          setStatus(`Saved ${padded}. Waiting ${waitSec.toFixed(1)}s before next chapter...`, 'working');
          const ok = await interruptibleSleep(Math.round(waitSec * 1000));
          if (!ok) break;
        }

        // Advance to next chapter and ensure playback starts so audio URL is requested
        const prevChapterText = chapterName;
        nextBtn.click();
        await sleep(600);

        // If playback is paused after clicking next, press play
        startPlayback();

        // Give the player a moment to settle if chapter text hasn't flipped yet
        for (let i = 0; i < 6; i++) {
          if (stopRequested) break;
          if (getCurrentChapterName() !== prevChapterText) break;
          await sleep(250);
        }
      }

      if (stopRequested) {
        setStatus(`Stopped. Next track will resume at ${String(trackNum).padStart(4, '0')}.`, 'idle');
      }
    } catch (err) {
      if (err?.message === 'STOPPED') {
        setStatus('Stopped by user.', 'idle');
      } else {
        console.error('[ch.rip] Error:', err);
        setStatus(`Error: ${err?.message || String(err)}`, 'error');
      }
    } finally {
      isRunning = false;
      stopRequested = false;
      stopKeepAlive();
      updateButtons();
    }
  }

  function requestStop() {
    if (!isRunning) return;
    stopRequested = true;
    setStatus('Stopping after current step...', 'idle');
    // Wake any pending waiters immediately
    while (urlWaiters.length > 0) {
      const waiter = urlWaiters.pop();
      if (waiter && typeof waiter.reject === 'function') {
        waiter.reject(new Error('STOPPED'));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // HUD UI
  // ---------------------------------------------------------------------------

  function setStatus(text, tone = 'idle') {
    const el = document.getElementById('chrip-status');
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
  }

  function appendLog(line) {
    const list = document.getElementById('chrip-log');
    if (!list) return;
    const item = document.createElement('div');
    item.className = 'chrip-log-line';
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    item.textContent = `[${time}] ${line}`;
    list.prepend(item);
    while (list.children.length > 30) {
      list.removeChild(list.lastChild);
    }
  }

  function updateButtons() {
    const startBtn = document.getElementById('chrip-btn-start');
    const stopBtn = document.getElementById('chrip-btn-stop');
    const resetBtn = document.getElementById('chrip-btn-reset');
    const folderBtn = document.getElementById('chrip-btn-folder');
    const markBtn = document.getElementById('chrip-btn-mark');
    if (startBtn) startBtn.disabled = isRunning;
    if (stopBtn) stopBtn.disabled = !isRunning;
    if (resetBtn) resetBtn.disabled = isRunning;
    if (folderBtn) folderBtn.disabled = lastDownloadId === null;
    if (markBtn) markBtn.disabled = isRunning || !getCurrentBookId();
  }

  function updateMarkedButton(record) {
    const markBtn = document.getElementById('chrip-btn-mark');
    if (!markBtn) return;
    if (record && record.status === 'complete') {
      markBtn.textContent = '✓ Marked Downloaded';
      markBtn.classList.add('chrip-btn-success');
      markBtn.title = 'Click to remove the Downloaded badge from this book in your Library';
    } else {
      markBtn.textContent = 'Mark Downloaded';
      markBtn.classList.remove('chrip-btn-success');
      markBtn.title = 'Manually mark this book as Downloaded in your Library';
    }
  }

  function updateProgressLabel(dirName, state) {
    const el = document.getElementById('chrip-resume-note');
    if (!el) return;
    if (state.nextTrackNum > 1 && state.lastChapter) {
      el.textContent = `Last saved: #${String(state.nextTrackNum - 1).padStart(4, '0')} (${state.lastChapter}). Navigate to the next chapter, then click Start.`;
    } else {
      el.textContent = `Navigate to chapter 1, then click Start.`;
    }
  }

  function buildHud() {
    if (document.getElementById('chrip-hud')) return;

    const hud = document.createElement('div');
    hud.id = 'chrip-hud';
    hud.innerHTML = `
      <div class="chrip-header">
        <div class="chrip-brand">
          <span class="chrip-dot"></span>
          <strong>ch.rip</strong>
          <span class="chrip-ver">v2.1.1</span>
        </div>
        <button id="chrip-collapse" class="chrip-icon-btn" title="Collapse / Expand">−</button>
      </div>
      <div class="chrip-body">
        <div id="chrip-book-name" class="chrip-book">Detecting book...</div>
        <div id="chrip-folder-path" class="chrip-path">Downloads/ch.rip/...</div>
        <div id="chrip-resume-note" class="chrip-hint">Navigate to chapter 1, then click Start.</div>

        <div class="chrip-controls-row">
          <label class="chrip-field">
            <span>Next track #</span>
            <input id="chrip-start-track" type="number" min="1" value="1" />
          </label>
          <label class="chrip-field" title="Randomized between 70% and 140% of this value per chapter">
            <span>Delay (s, ±jitter)</span>
            <input id="chrip-delay" type="number" min="0" max="60" value="5" />
          </label>
        </div>

        <div class="chrip-actions">
          <button id="chrip-btn-start" class="chrip-btn chrip-btn-primary">Start Download</button>
          <button id="chrip-btn-stop" class="chrip-btn chrip-btn-danger" disabled>Stop</button>
        </div>
        <div class="chrip-actions chrip-actions-secondary">
          <button id="chrip-btn-folder" class="chrip-btn chrip-btn-ghost" disabled>Show Folder</button>
          <button id="chrip-btn-reset" class="chrip-btn chrip-btn-ghost">Reset Progress</button>
        </div>
        <button id="chrip-btn-mark" class="chrip-btn chrip-btn-ghost">Mark Downloaded</button>

        <div id="chrip-status" class="chrip-status" data-tone="idle">Ready.</div>
        <div id="chrip-log" class="chrip-log"></div>
        <div class="chrip-footnote">
          Tip: disable Chrome's "Ask where to save each file" setting for unattended downloads.
        </div>
      </div>
    `;

    document.body.appendChild(hud);

    document.getElementById('chrip-collapse').addEventListener('click', () => {
      hud.classList.toggle('chrip-collapsed');
      const btn = document.getElementById('chrip-collapse');
      btn.textContent = hud.classList.contains('chrip-collapsed') ? '+' : '−';
    });

    document.getElementById('chrip-btn-start').addEventListener('click', () => {
      runDownloader();
    });

    document.getElementById('chrip-btn-stop').addEventListener('click', () => {
      requestStop();
    });

    document.getElementById('chrip-btn-folder').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'SHOW_DOWNLOAD_FOLDER', downloadId: lastDownloadId });
    });

    document.getElementById('chrip-btn-reset').addEventListener('click', async () => {
      const meta = getBookMeta();
      if (!meta) return;
      await resetBookState(meta.dirName);
      const startInput = document.getElementById('chrip-start-track');
      if (startInput) startInput.value = '1';
      updateProgressLabel(meta.dirName, { nextTrackNum: 1, lastChapter: null });
      setStatus('Progress reset to track 0001.', 'idle');
      appendLog('Reset saved progress & Library badge for this book.');
    });

    document.getElementById('chrip-btn-mark').addEventListener('click', async () => {
      const bookId = getCurrentBookId();
      if (!bookId) return;
      const existing = await getDownloadedBookRecord(bookId);
      if (existing && existing.status === 'complete') {
        await removeDownloadedBookRecord(bookId);
        appendLog(`Removed book #${bookId} from Library Downloaded list.`);
      } else {
        const meta = getBookMeta();
        await upsertDownloadedBookRecord(bookId, {
          title: meta?.rawTitle || '',
          dirName: meta?.dirName || '',
          status: 'complete',
          completedAt: Date.now(),
        });
        appendLog(`Marked book #${bookId} as Downloaded in Library.`);
      }
    });
  }

  async function hydrateBookInfo() {
    const bookId = getCurrentBookId();
    if (bookId) {
      const existingRecord = await getDownloadedBookRecord(bookId);
      updateMarkedButton(existingRecord);
    }
    updateButtons();

    for (let attempt = 0; attempt < 40; attempt++) {
      const meta = getBookMeta();
      if (meta) {
        const nameEl = document.getElementById('chrip-book-name');
        const pathEl = document.getElementById('chrip-folder-path');
        if (nameEl) nameEl.textContent = meta.rawTitle;
        if (pathEl) pathEl.textContent = `Downloads/ch.rip/${meta.dirName}/`;

        const state = await loadBookState(meta.dirName);
        const startInput = document.getElementById('chrip-start-track');
        if (startInput) startInput.value = String(state.nextTrackNum || 1);
        updateProgressLabel(meta.dirName, state);
        return;
      }
      await sleep(500);
    }
    const nameEl = document.getElementById('chrip-book-name');
    if (nameEl) nameEl.textContent = 'Waiting for Chirp player...';
  }

  buildHud();
  hydrateBookInfo();
})();
