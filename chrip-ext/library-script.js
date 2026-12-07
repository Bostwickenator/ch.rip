// ch.rip library page annotator for https://*.chirpbooks.com/library*
// Displays downloaded / partial badges on audiobook cards based on cached book IDs.

(() => {
  if (window.__chripLibraryInitialized) return;
  window.__chripLibraryInitialized = true;

  const DOWNLOADED_BOOKS_KEY = 'chrip_downloaded_books';
  const PLAYER_ID_RE = /\/player\/(\d+)/;

  let downloadedBooks = {};
  let renderQueued = false;

  const CHECK_SVG =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M3.2 8.4L6.4 11.6L12.8 4.6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';

  const PARTIAL_SVG =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M8 2.5V9.8M8 9.8L5 6.8M8 9.8L11 6.8M3 13H13" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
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

  function formatDate(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleDateString();
    } catch {
      return '';
    }
  }

  function annotateCard(card) {
    const bookId = extractBookId(card);
    const coverContainer =
      card.querySelector('[data-testid="cover-image-container"]') ||
      card.querySelector('a[data-testid="cover-image-cover"]')?.parentElement;

    if (!coverContainer) return;

    const existing = coverContainer.querySelector('.chrip-lib-badge');
    const record = bookId ? downloadedBooks[bookId] : null;

    if (!record) {
      if (existing) existing.remove();
      return;
    }

    const isComplete = record.status === 'complete';
    const tracks = record.tracksDownloaded || 0;
    const desiredState = isComplete ? 'complete' : `partial-${tracks}`;

    if (existing && existing.dataset.chripState === desiredState) {
      return;
    }

    if (existing) existing.remove();

    // Ensure the cover container establishes a positioning context for the badge
    if (getComputedStyle(coverContainer).position === 'static') {
      coverContainer.style.position = 'relative';
    }

    const badge = document.createElement('div');
    badge.className = `chrip-lib-badge ${
      isComplete ? 'chrip-lib-badge--complete' : 'chrip-lib-badge--partial'
    }`;
    badge.dataset.chripState = desiredState;
    badge.dataset.chripBookId = bookId;

    const dateStr = formatDate(record.completedAt || record.updatedAt);
    if (isComplete) {
      badge.innerHTML = `${CHECK_SVG}<span>Downloaded</span>`;
      const parts = ['Downloaded with ch.rip'];
      if (tracks > 0) parts.push(`${tracks} track${tracks === 1 ? '' : 's'}`);
      if (dateStr) parts.push(dateStr);
      badge.title = parts.join(' • ');
    } else {
      badge.innerHTML = `${PARTIAL_SVG}<span>${tracks > 0 ? `${tracks} ch` : 'Partial'}</span>`;
      badge.title = `Partially downloaded with ch.rip (${tracks} track${tracks === 1 ? '' : 's'}${dateStr ? `, updated ${dateStr}` : ''})`;
    }

    // Prevent clicking the badge from awkwardly hijacking or bubbling double clicks
    badge.addEventListener('click', (e) => {
      e.stopPropagation();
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
