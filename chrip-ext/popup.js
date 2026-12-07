const statusEl = document.getElementById('status');
const cacheStatEl = document.getElementById('cache-stat');
const actionBtn = document.getElementById('action-btn');
const permBtn = document.getElementById('perm-btn');

const DOWNLOADED_BOOKS_KEY = 'chrip_downloaded_books';

chrome.storage.local.get(DOWNLOADED_BOOKS_KEY, (res) => {
  const map = res?.[DOWNLOADED_BOOKS_KEY] || {};
  const records = Object.values(map);
  const complete = records.filter((r) => r && r.status === 'complete').length;
  const partial = records.filter((r) => r && r.status === 'partial').length;
  if (complete > 0 || partial > 0) {
    const parts = [];
    if (complete > 0) parts.push(`${complete} downloaded`);
    if (partial > 0) parts.push(`${partial} in progress`);
    cacheStatEl.textContent = `Library cache: ${parts.join(', ')}`;
  } else {
    cacheStatEl.style.display = 'none';
  }
});

// If an off-domain audio CDN host was encountered, offer a 1-click optional permission grant
chrome.storage.session.get('pendingAudioOrigin', (res) => {
  const originPattern = res?.pendingAudioOrigin;
  if (!originPattern) return;

  chrome.permissions.contains({ origins: [originPattern] }, (alreadyGranted) => {
    if (alreadyGranted) {
      chrome.storage.session.remove('pendingAudioOrigin');
      return;
    }
    const hostLabel = originPattern.replace(/^https?:\/\//, '').replace(/\/\*$/, '');
    permBtn.textContent = `Allow audio host: ${hostLabel}`;
    permBtn.style.display = 'block';
    permBtn.addEventListener('click', () => {
      chrome.permissions.request({ origins: [originPattern] }, (granted) => {
        if (granted) {
          chrome.storage.session.remove('pendingAudioOrigin');
          permBtn.style.display = 'none';
          statusEl.textContent = `Granted access to ${hostLabel}! Click Start Download again.`;
        }
      });
    });
  });
});

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const tab = tabs && tabs[0];
  const isPlayer = tab && tab.url && /https:\/\/[^/]*chirpbooks\.com\/player\//i.test(tab.url);

  if (isPlayer) {
    statusEl.textContent = 'Chirp player detected! Use the ch.rip panel in the top-right corner of the page.';
    actionBtn.textContent = 'Toggle Player Panel';
    actionBtn.addEventListener('click', () => {
      chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_HUD' }).catch(() => {});
      window.close();
    });
  } else {
    statusEl.textContent = 'Open a Chirp book in the web player to start downloading.';
    actionBtn.textContent = 'Open Chirp Library';
    actionBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://www.chirpbooks.com/library' });
      window.close();
    });
  }
});
