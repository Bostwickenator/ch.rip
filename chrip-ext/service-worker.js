// ch.rip MV3 background service worker (v2.0.2)
// Captures audio URLs per-tab and downloads chapters via native browser navigation
// (hidden same-site iframe inside the Chirp player tab, with automatic background-tab
// fallback) + a response-only Content-Disposition: attachment DNR rule +
// chrome.downloads.onDeterminingFilename for exact folder/file naming.
// Zero request headers are modified, so Chrome sends its genuine cookies, Referer,
// and Sec-Fetch headers untouched.

const AUDIO_EXT_RE = /\.(m4a|mp3)(\?|#|$)/i;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const IFRAME_DETECT_TIMEOUT_MS = 4_000;
const MIN_AUDIO_BYTES = 4096;
const DNR_RESP_RULE_ID = 9102;

// Active navigation-driven audio download being intercepted by onDeterminingFilename
let activeNavDownload = null;
// Active direct chrome.downloads call (e.g. cover.jpg) to enforce exact filename
let activeDirectDownload = null;

// Keep service worker alive while a player tab holds an active port
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'chrip-keepalive') return;
  port.onMessage.addListener(() => {
    // Heartbeat received
  });
});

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

function summarizeHeaders(requestHeaders = []) {
  const interesting = {};
  for (const h of requestHeaders) {
    if (!h || !h.name) continue;
    const k = h.name.toLowerCase();
    if (k === 'cookie') {
      interesting.cookie = h.value ? `present (${h.value.split(';').length} cookies)` : 'empty';
    } else if (
      k === 'referer' ||
      k === 'origin' ||
      k === 'range' ||
      k === 'accept' ||
      k.startsWith('sec-fetch-')
    ) {
      interesting[k] = h.value || '';
    }
  }
  return interesting;
}

async function saveLatestAudio(tabId, url, headerSummary) {
  const entry = { url, headerSummary, ts: Date.now() };
  try {
    await chrome.storage.session.set({
      [`latestAudioUrl_${tabId}`]: entry,
      [`audioMeta_${getUrlKey(url)}`]: entry,
    });
  } catch (err) {
    console.warn('[ch.rip] Failed saving session audio metadata:', err);
  }
}

async function getLatestAudio(tabId) {
  try {
    const key = `latestAudioUrl_${tabId}`;
    const res = await chrome.storage.session.get(key);
    return res[key] || null;
  } catch {
    return null;
  }
}

async function getAudioHeaderSummary(url, tabId) {
  try {
    const urlKey = `audioMeta_${getUrlKey(url)}`;
    const tabKey = typeof tabId === 'number' ? `latestAudioUrl_${tabId}` : null;
    const keys = tabKey ? [urlKey, tabKey] : [urlKey];
    const res = await chrome.storage.session.get(keys);
    const entry = res[urlKey] || (tabKey ? res[tabKey] : null);
    return entry?.headerSummary || null;
  } catch {
    return null;
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(`latestAudioUrl_${tabId}`).catch(() => {});
});

// Listen for audio requests made by the Chirp player (media / XHR, never our own download frames)
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
    if (details.type === 'main_frame' || details.type === 'sub_frame') return;
    if (!isAudioUrl(details.url)) return;

    const headerSummary = summarizeHeaders(details.requestHeaders);
    console.log('[ch.rip] Captured player audio request:', getUrlKey(details.url), headerSummary);
    saveLatestAudio(details.tabId, details.url, headerSummary);

    chrome.tabs.sendMessage(details.tabId, {
      type: 'AUDIO_URL',
      url: details.url,
      ts: Date.now(),
    }).catch(() => {
      // Tab may not have content script ready yet; URL is cached in session storage
    });
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

// Top-level synchronous listener for renaming our downloads cleanly
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const itemKey = getUrlKey(item.url || '');
  const finalKey = getUrlKey(item.finalUrl || '');

  if (activeNavDownload && (itemKey === activeNavDownload.urlKey || finalKey === activeNavDownload.urlKey)) {
    activeNavDownload.onDownloadMatched(item.id);
    suggest({
      filename: activeNavDownload.filename,
      conflictAction: 'overwrite',
    });
    return;
  }

  if (
    activeDirectDownload &&
    (item.id === activeDirectDownload.downloadId ||
      itemKey === activeDirectDownload.urlKey ||
      finalKey === activeDirectDownload.urlKey)
  ) {
    suggest({
      filename: activeDirectDownload.filename,
      conflictAction: 'overwrite',
    });
    return;
  }

  suggest();
});

// ---------------------------------------------------------------------------
// Response-only DNR rule: forces Chrome to download instead of playing inline
// ---------------------------------------------------------------------------

async function setAttachmentResponseRule(urlKey) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [DNR_RESP_RULE_ID],
    addRules: [
      {
        id: DNR_RESP_RULE_ID,
        priority: 10,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            { header: 'Content-Disposition', operation: 'set', value: 'attachment' },
            { header: 'X-Frame-Options', operation: 'remove' },
          ],
        },
        condition: {
          urlFilter: urlKey,
          resourceTypes: ['sub_frame', 'main_frame'],
        },
      },
    ],
  });
}

async function clearAttachmentResponseRule() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_RESP_RULE_ID],
    });
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Direct chrome.downloads helper (used for cover.jpg)
// ---------------------------------------------------------------------------

function saveViaDownloadsApi({ url, filename }) {
  return new Promise((resolve) => {
    let settled = false;
    let downloadId = null;
    let timer = null;
    const urlKey = getUrlKey(url);

    activeDirectDownload = { urlKey, filename, downloadId: null };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      if (activeDirectDownload && activeDirectDownload.urlKey === urlKey) {
        activeDirectDownload = null;
      }
      resolve(result);
    };

    const inspectCompleted = (id) => {
      chrome.downloads.search({ id }, (items) => {
        if (chrome.runtime.lastError || !items || items.length === 0) {
          finish({ ok: true, downloadId: id, fileSize: -1, mime: '' });
          return;
        }
        const item = items[0];
        const size = typeof item.fileSize === 'number' && item.fileSize >= 0
          ? item.fileSize
          : (typeof item.totalBytes === 'number' ? item.totalBytes : -1);
        finish({
          ok: true,
          downloadId: id,
          fileSize: size,
          mime: (item.mime || '').toLowerCase(),
          savedPath: item.filename || filename,
        });
      });
    };

    const onChanged = (delta) => {
      if (downloadId === null || delta.id !== downloadId) return;
      if (delta.state) {
        if (delta.state.current === 'complete') {
          inspectCompleted(downloadId);
        } else if (delta.state.current === 'interrupted') {
          const reason = delta.error?.current || 'Download interrupted';
          finish({ ok: false, error: reason, downloadId });
        }
      }
    };

    chrome.downloads.onChanged.addListener(onChanged);

    timer = setTimeout(() => {
      if (downloadId !== null) {
        chrome.downloads.cancel(downloadId, () => {});
      }
      finish({ ok: false, error: 'Download timed out after 3 minutes.' });
    }, DOWNLOAD_TIMEOUT_MS);

    chrome.downloads.download(
      {
        url,
        filename,
        conflictAction: 'overwrite',
        saveAs: false,
      },
      (id) => {
        if (chrome.runtime.lastError || typeof id !== 'number') {
          finish({
            ok: false,
            error: chrome.runtime.lastError?.message || 'chrome.downloads.download failed',
          });
          return;
        }
        downloadId = id;
        if (activeDirectDownload && activeDirectDownload.urlKey === urlKey) {
          activeDirectDownload.downloadId = id;
        }
        chrome.downloads.search({ id }, (items) => {
          if (settled || !items || items.length === 0) return;
          if (items[0].state === 'complete') {
            inspectCompleted(id);
          } else if (items[0].state === 'interrupted') {
            finish({ ok: false, error: items[0].error || 'Download interrupted', downloadId: id });
          }
        });
      }
    );
  });
}

// ---------------------------------------------------------------------------
// Native navigation download (hidden same-site iframe -> background tab fallback)
// ---------------------------------------------------------------------------

async function downloadAudioViaNavigation({ url, filename, tabId }) {
  const urlKey = getUrlKey(url);
  const playerHeaderSummary = await getAudioHeaderSummary(url, tabId);
  const expiresAtStart = getUrlSecondsRemaining(url);

  if (expiresAtStart !== null && expiresAtStart <= 0) {
    return {
      ok: false,
      error: `Signed audio URL already expired (${expiresAtStart}s remaining). Refresh or re-play chapter to get a fresh URL.`,
    };
  }

  // Verify host permission if this book serves audio from an external (non-chirpbooks.com) CDN
  try {
    const u = new URL(url);
    const originPattern = `${u.origin}/*`;
    const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
    if (!hasPerm) {
      await chrome.storage.session.set({ pendingAudioOrigin: originPattern });
      return {
        ok: false,
        error: `Audio is hosted on external domain (${u.hostname}). Click the ch.rip toolbar icon to grant access to ${u.hostname}, then click Start again.`,
      };
    }
  } catch {
    // ignore URL parse error
  }

  await setAttachmentResponseRule(urlKey);

  return new Promise((resolve) => {
    let settled = false;
    let downloadId = null;
    let bgTabId = null;
    let mode = 'iframe';
    let triedBgTab = false;
    let requestSeen = false;
    let lastHttpStatus = null;
    let lastContentType = '';
    let fallbackTimer = null;
    let timeoutTimer = null;

    const cleanupResources = async () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      chrome.downloads.onChanged.removeListener(onChanged);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.webRequest.onHeadersReceived.removeListener(onHeadersReceived);
      if (activeNavDownload && activeNavDownload.urlKey === urlKey) {
        activeNavDownload = null;
      }
      await clearAttachmentResponseRule();
      if (typeof tabId === 'number') {
        chrome.tabs.sendMessage(tabId, { type: 'CLEANUP_IFRAME' }).catch(() => {});
      }
      if (bgTabId !== null) {
        const idToClose = bgTabId;
        bgTabId = null;
        chrome.tabs.remove(idToClose).catch(() => {});
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupResources().finally(() => resolve(result));
    };

    const discardBogusDownload = (id) => {
      if (typeof id !== 'number') return;
      chrome.downloads.cancel(id, () => {
        chrome.downloads.removeFile(id, () => {
          chrome.downloads.erase({ id }, () => {});
        });
      });
    };

    const inspectCompleted = (id) => {
      chrome.downloads.search({ id }, (items) => {
        if (chrome.runtime.lastError || !items || items.length === 0) {
          finish({ ok: true, downloadId: id, fileSize: -1, mime: lastContentType });
          return;
        }
        const item = items[0];
        const size = typeof item.fileSize === 'number' && item.fileSize >= 0
          ? item.fileSize
          : (typeof item.totalBytes === 'number' ? item.totalBytes : -1);
        const mime = (item.mime || lastContentType || '').toLowerCase();

        if (lastHttpStatus !== null && lastHttpStatus >= 400) {
          discardBogusDownload(id);
          finish({
            ok: false,
            error: `HTTP ${lastHttpStatus} via ${mode} (mime=${mime || 'none'}, size=${size}B). Player headers: ${JSON.stringify(playerHeaderSummary)}`,
          });
          return;
        }

        if (
          mime.includes('text/html') ||
          mime.includes('application/xml') ||
          mime.includes('text/xml') ||
          mime.includes('application/json')
        ) {
          discardBogusDownload(id);
          finish({
            ok: false,
            error: `Server returned ${mime} instead of audio via ${mode} (${size}B).`,
          });
          return;
        }

        if (size >= 0 && size < MIN_AUDIO_BYTES) {
          discardBogusDownload(id);
          finish({
            ok: false,
            error: `Downloaded file too small (${size}B via ${mode}, status=${lastHttpStatus}).`,
          });
          return;
        }

        finish({
          ok: true,
          downloadId: id,
          fileSize: size,
          mime,
          savedPath: item.filename || filename,
        });
      });
    };

    const attachDownloadId = (id) => {
      if (downloadId !== null) return;
      downloadId = id;
      requestSeen = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      // Once Chrome handed off the background tab navigation to Downloads, close the blank tab
      if (bgTabId !== null) {
        const idToClose = bgTabId;
        bgTabId = null;
        chrome.tabs.remove(idToClose).catch(() => {});
      }
      // Check if it already finished
      chrome.downloads.search({ id }, (items) => {
        if (settled || !items || items.length === 0) return;
        if (items[0].state === 'complete') {
          inspectCompleted(id);
        } else if (items[0].state === 'interrupted') {
          finish({
            ok: false,
            error: `${items[0].error || 'Download interrupted'} (via ${mode}, status=${lastHttpStatus})`,
          });
        }
      });
    };

    activeNavDownload = {
      url,
      urlKey,
      filename,
      onDownloadMatched: attachDownloadId,
    };

    const onCreated = (item) => {
      const k1 = getUrlKey(item.url || '');
      const k2 = getUrlKey(item.finalUrl || '');
      if (k1 === urlKey || k2 === urlKey) {
        attachDownloadId(item.id);
      }
    };

    const onChanged = (delta) => {
      if (downloadId === null || delta.id !== downloadId) return;
      if (delta.state) {
        if (delta.state.current === 'complete') {
          inspectCompleted(downloadId);
        } else if (delta.state.current === 'interrupted') {
          const reason = delta.error?.current || 'Download interrupted';
          finish({
            ok: false,
            error: `${reason} (via ${mode}, status=${lastHttpStatus}). Player headers: ${JSON.stringify(playerHeaderSummary)}`,
          });
        }
      }
    };

    const onHeadersReceived = (details) => {
      if (details.type !== 'sub_frame' && details.type !== 'main_frame') return;
      if (getUrlKey(details.url) !== urlKey) return;

      requestSeen = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }

      lastHttpStatus = details.statusCode;
      const ctHeader = (details.responseHeaders || []).find(
        (h) => h.name && h.name.toLowerCase() === 'content-type'
      );
      lastContentType = ctHeader?.value || '';

      console.log('[ch.rip] Download navigation response:', {
        mode,
        status: lastHttpStatus,
        contentType: lastContentType,
      });

      if (details.statusCode >= 400) {
        const rem = getUrlSecondsRemaining(url);
        // Give Chrome a brief beat in case an error download was spawned so we can erase it
        setTimeout(() => {
          if (settled) return;
          if (downloadId !== null) {
            discardBogusDownload(downloadId);
            downloadId = null;
          }
          // If iframe got 4xx on a non-expired URL, automatically try background-tab fallback once
          if (mode === 'iframe' && !triedBgTab && (rem === null || rem > 3)) {
            if (typeof tabId === 'number') {
              chrome.tabs.sendMessage(tabId, { type: 'CLEANUP_IFRAME' }).catch(() => {});
            }
            requestSeen = false;
            lastHttpStatus = null;
            lastContentType = '';
            console.log('[ch.rip] iframe got HTTP', details.statusCode, '— trying background-tab fallback');
            launchBackgroundTab();
            return;
          }
          finish({
            ok: false,
            error: `HTTP ${details.statusCode} via ${mode} (${lastContentType || 'no content-type'}, expiresIn=${rem}s). Player headers: ${JSON.stringify(playerHeaderSummary)}`,
          });
        }, 400);
      }
    };

    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.webRequest.onHeadersReceived.addListener(
      onHeadersReceived,
      { urls: ['<all_urls>'] },
      ['responseHeaders']
    );

    timeoutTimer = setTimeout(() => {
      if (downloadId !== null) chrome.downloads.cancel(downloadId, () => {});
      finish({ ok: false, error: `Download timed out after 3 minutes (mode=${mode}, status=${lastHttpStatus}).` });
    }, DOWNLOAD_TIMEOUT_MS);

    const launchBackgroundTab = () => {
      if (settled || triedBgTab) return;
      triedBgTab = true;
      mode = 'background-tab';
      console.log('[ch.rip] Launching background tab download:', urlKey);
      const createOpts = { url, active: false };
      if (typeof tabId === 'number') createOpts.openerTabId = tabId;
      chrome.tabs.create(createOpts, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          finish({
            ok: false,
            error: chrome.runtime.lastError?.message || 'Failed to open background download tab',
          });
          return;
        }
        bgTabId = tab.id;
      });
    };

    // First attempt: hidden same-site <iframe> inside the Chirp player tab
    if (typeof tabId === 'number') {
      chrome.tabs.sendMessage(tabId, { type: 'TRIGGER_IFRAME_DOWNLOAD', url }, (resp) => {
        if (chrome.runtime.lastError || !resp?.ok) {
          launchBackgroundTab();
          return;
        }
        // If CSP blocks iframe loading wp-audio.chirpbooks.com, no webRequest fires -> fall back to tab
        fallbackTimer = setTimeout(launchBackgroundTab, IFRAME_DETECT_TIMEOUT_MS);
      });
    } else {
      launchBackgroundTab();
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'DOWNLOAD_FILE') {
    const tabId = sender.tab?.id;
    const work = message.isAudio
      ? downloadAudioViaNavigation({ url: message.url, filename: message.filename, tabId })
      : saveViaDownloadsApi({ url: message.url, filename: message.filename });
    work.then(sendResponse);
    return true;
  }

  if (message.type === 'GET_LATEST_URL') {
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number') {
      sendResponse({ url: null });
      return false;
    }
    getLatestAudio(tabId).then((entry) => sendResponse(entry || { url: null }));
    return true;
  }

  if (message.type === 'SHOW_DOWNLOAD_FOLDER') {
    if (typeof message.downloadId === 'number') {
      chrome.downloads.show(message.downloadId);
    } else {
      chrome.downloads.showDefaultFolder();
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
