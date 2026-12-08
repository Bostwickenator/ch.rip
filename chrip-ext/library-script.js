// ch.rip library page annotator for https://*.chirpbooks.com/library*
// Displays clickable downloaded / partial / unmarked badges on all audiobook cards
// so books can be marked or unmarked as downloaded right from the library.

(() => {
  if (window.__chripLibraryInitialized) return;
  window.__chripLibraryInitialized = true;

  const DOWNLOADED_BOOKS_KEY = 'chrip_downloaded_books';
  const PLAYER_ID_RE = /\/player\/(\d+)/;

  let downloadedBooks = {};
  let renderQueued = false;
  let storageQueue = Promise.resolve();

  const CHECK_SVG =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M3.2 8.4L6.4 11.6L12.8 4.6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';

  const PARTIAL_SVG =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M8 2.5V9.8M8 9.8L5 6.8M8 9.8L11 6.8M3 13H13" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';

  const UNMARKED_SVG =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.8"/>' +
    '<path d="M5.6 8.2L7.3 9.9L10.6 6.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';

  function extractBookId(card) {
    const link =
      card.querySelector('a[data-testid="cover-image-cover"]') ||
      card.querySelector('a[href*="/player/"]');
    if (!link) return null;
    const href = link.getAttribute('href') || '';
    const match = href.match(PLAYER_ID_RE);
    return match ? match[1] : null;
  }

  function extractBookTitle(card) {
    const titleEl =
      card.querySelector('[data-testid*="title"]') ||
      card.querySelector('h2, h3, h4');
    if (titleEl && titleEl.textContent.trim()) {
      return titleEl.textContent.trim();
    }
    const img = card.querySelector('img[alt]');
    if (img && img.getAttribute('alt')?.trim()) {
      return img.getAttribute('alt').trim();
    }
    return '';
  }

  function formatDate(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleDateString();
    } catch {
      return '';
    }
  }

  function toggleDownloadedBook(bookId, bookTitle) {
    storageQueue = storageQueue
      .then(async () => {
        const res = await chrome.storage.local.get(DOWNLOADED_BOOKS_KEY);
        const map = { ...(res[DOWNLOADED_BOOKS_KEY] || {}) };
        const existing = map[bookId];

        if (existing && existing.status === 'complete') {
          delete map[bookId];
        } else {
          const now = Date.now();
          map[bookId] = {
            ...(existing || {}),
            bookId,
            title: existing?.title || bookTitle || '',
            dirName: existing?.dirName || '',
            status: 'complete',
            completedAt: now,
            updatedAt: now,
          };
        }

        await chrome.storage.local.set({ [DOWNLOADED_BOOKS_KEY]: map });
        downloadedBooks = map;
        scheduleAnnotate();
      })
      .catch((err) => {
        console.warn('[ch.rip] Failed updating downloaded books cache:', err);
      });

    return storageQueue;
  }

  function annotateCard(card) {
    const bookId = extractBookId(card);
    const coverContainer =
      card.querySelector('[data-testid="cover-image-container"]') ||
      card.querySelector('a[data-testid="cover-image-cover"]')?.parentElement;

    if (!coverContainer || !bookId) return;

    const existing = coverContainer.querySelector('.chrip-lib-badge');
    const record = downloadedBooks[bookId] || null;

    const isComplete = Boolean(record && record.status === 'complete');
    const isPartial = Boolean(record && !isComplete);
    const tracks = record?.tracksDownloaded || 0;
    const desiredState = isComplete
      ? 'complete'
      : isPartial
        ? `partial-${tracks}`
        : 'unmarked';

    if (
      existing &&
      existing.dataset.chripState === desiredState &&
      existing.dataset.chripBookId === bookId
    ) {
      return;
    }

    if (existing) existing.remove();

    // Ensure the cover container establishes a positioning context for the badge
    if (getComputedStyle(coverContainer).position === 'static') {
      coverContainer.style.position = 'relative';
    }

    const badge = document.createElement('button');
    badge.type = 'button';
    const stateClass = isComplete
      ? 'chrip-lib-badge--complete'
      : isPartial
        ? 'chrip-lib-badge--partial'
        : 'chrip-lib-badge--unmarked';
    badge.className = `chrip-lib-badge ${stateClass}`;
    badge.dataset.chripState = desiredState;
    badge.dataset.chripBookId = bookId;
    badge.setAttribute('aria-pressed', isComplete ? 'true' : 'false');

    const dateStr = formatDate(record?.completedAt || record?.updatedAt);
    if (isComplete) {
      badge.innerHTML = `${CHECK_SVG}<span>Downloaded</span>`;
      const parts = ['Downloaded with ch.rip'];
      if (tracks > 0) parts.push(`${tracks} track${tracks === 1 ? '' : 's'}`);
      if (dateStr) parts.push(dateStr);
      parts.push('Click to unmark');
      badge.title = parts.join(' • ');
    } else if (isPartial) {
      badge.innerHTML = `${PARTIAL_SVG}<span>${tracks > 0 ? `${tracks} ch` : 'Partial'}</span>`;
      badge.title = `Partially downloaded with ch.rip (${tracks} track${tracks === 1 ? '' : 's'}${dateStr ? `, updated ${dateStr}` : ''}) • Click to mark as downloaded`;
    } else {
      badge.innerHTML = `${UNMARKED_SVG}<span>Mark downloaded</span>`;
      badge.title = 'Click to mark as downloaded in ch.rip';
    }

    badge.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDownloadedBook(bookId, extractBookTitle(card));
    });

    coverContainer.appendChild(badge);
  }

  function annotateAllCards() {
    const cards = document.querySelectorAll('[data-testid="user-audiobook-card"]');
    for (const card of cards) {
      annotateCard(card);
    }
  }

  function scheduleAnnotate() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      annotateAllCards();
    });
  }

  async function loadAndRender() {
    try {
      const res = await chrome.storage.local.get(DOWNLOADED_BOOKS_KEY);
      downloadedBooks = res[DOWNLOADED_BOOKS_KEY] || {};
    } catch (err) {
      console.warn('[ch.rip] Failed reading downloaded books cache:', err);
      downloadedBooks = {};
    }
    scheduleAnnotate();
  }

  // Live-update library badges when a book finishes downloading in another tab
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[DOWNLOADED_BOOKS_KEY]) return;
    downloadedBooks = changes[DOWNLOADED_BOOKS_KEY].newValue || {};
    scheduleAnnotate();
  });

  // Watch for React pagination / filtering / lazy card renders
  const observer = new MutationObserver(() => {
    scheduleAnnotate();
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  loadAndRender();
})();
