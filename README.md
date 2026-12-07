# ch.rip - Chirp Audiobook Downloader

Chapter Rip (ch.rip) is a standalone Chrome extension to download purchased audiobooks from Chirp, paired with optional Node.js scripts to repack chapter files into a single audiobook file with chapter metadata and cover art. It works on Windows, Linux, and macOS.

This project owes a lot to the automation originally from https://gist.github.com/nfriedly/1d0f81fd68addd594d4974923205c384.

## Setup 🚀

### Downloading books (Chrome extension — no Node.js required)
1. Download the latest extension `.zip` from the [Releases page](https://github.com/Bostwickenator/ch.rip/releases) (or use the `chrip-ext` folder if you cloned this repository).
2. Unzip the archive to a convenient location.
3. Open `chrome://extensions` in your normal Chrome (or Edge / Brave) browser.
4. Toggle **Developer mode** ON (top-right).
5. Click **Load unpacked** and select the unzipped folder containing `manifest.json`.
6. In your browser's **Settings → Downloads**, turn **OFF** *"Ask where to save each file before downloading"* so it doesn't prompt on every chapter.

> As with any chrome extension there are potential security risks. I encourage you to verify this and any other extension you are loading, especially those not distributed through offical channels. Likewise do not run forks or derivatives of this tool without first validating them.

### Repacking books (optional)
You only need the following if you want to combine downloaded chapter folders into a single `.m4a` audiobook file (no `npm install` is needed):
* **Node.js** — https://nodejs.org/en/download/prebuilt-installer
* **ffmpeg** — https://ffmpeg.org/ — THE swiss army knife for media file manipulation

Download or clone this repository to get `repack.js` and `repack-all.js`.

## Usage ▶️
### Downloading files
1. Go to https://www.chirpbooks.com/library and sign in normally.
2. Open a book in the web player.
3. Go to Chapter 1 (or the chapter you want to resume from).
4. Use the floating **ch.rip** panel in the top-right corner and click **Start Download**.
5. Files save to `<Your Downloads>/ch.rip/<Book Title - Credits>/`:
   * `cover.jpg`
   * `<Book Title> - 0001 - <Chapter>.m4a`, etc.
6. Keep the player window focused until download is complete.

Downloaded and partially downloaded books will display badges on your Chirp Library page.

----
### Repacking books
Repacking converts a folder of chapter files into a single `.m4a` audiobook file with chapter metadata and cover art, stream-copying the audio without re-encoding whenever chapters match. This makes it easier to transfer your books to your mobile device.

1. Navigate your command line to the directory containing `repack.js` and run:
   > `node repack.js "<path/to/Downloads/ch.rip/Book Folder>"`
2. To repack a folder containing multiple book folders, run the batch wrapper (opens a separate terminal window per book with a concurrency limit):
   > `node repack-all.js "<path/to/Downloads/ch.rip>"`
   >
   > Optional flags: `-c, --concurrency <n>` (max simultaneous windows, default up to 4), `--force` (repack even if the output `.m4a` already exists), `--dry-run` (preview discovered folders).
3. Delete the book folder if you don't need the individual chapters.

## Notes 📝
* If you encounter issues, check the extension panel / browser DevTools console (or terminal output when repacking) for error messages. When reporting a bug please include your browser version, operating system, and book title.
* chirp no longer seems to return chapter names for their books all chapters will be Track 1, Track 2, etc. 


## Changelog 📜

### `2.1.1` - 2026-12-07
#### Changed
- Replaced the Node/Selenium browser automation (`chrip.js` / `ext/`) with the rewritten standalone Chrome extension in `chrip-ext/` — runs directly in your normal Chrome/Edge/Brave browser with no `npm install` or Chrome for Testing download required. This should be much more reliable!
- Node.js and ffmpeg are now only required for optional repacking (`repack.js` / `repack-all.js`), with zero npm dependencies.
#### Added
- Floating player panel HUD, resume support, and downloaded/partial badges on the Chirp Library page.
- `repack-all.js` batch wrapper to fan out repacking across a folder of book folders in separate terminal windows with a concurrency limit.
- Window title updates in `repack.js` showing the book currently being processed.
#### Improved
- `repack.js` now stream-copies audio (`-c:a copy`) in a single `ffmpeg` pass when chapter streams match — eliminating re-encoding file bloat and dramatically speeding up repacking — with automatic bitrate-matched fallback if streams differ.

### `1.3.0` - 2026-01-12
#### Fixed
- Using chrome itself to download the snooped URLs. A tad slower but works again!
#### Improved
- Improved some error messages
- Resume from last downloaded chapter

### `1.2.0` - 2025-10-29
#### Fixed
- Updated the approach to use chrome for testing. A testing version of chrome will now be installed for this script to use. This will resolve issues with extension loading.

### `1.1.0` - 2025-06-15
#### Fixed
- Fix for Chrome extension loading by adding `--disable-features=DisableLoadExtensionCommandLineSwitch` flag
- Updated dependencies (chromedriver from v127 to v137)

### `1.0.1` - 2025-04-09
#### Fixed
- Empty audio file downloads (0 byte .m4a files) by adding `__cf_bm` and `mj_wp_scrt` cookies to requests
- Merged PR #18 from tjxn to fix audio download functionality

### `1.0.0` - 2025-01-15
#### Improved
- Filename handling to support em dashes (—) in book titles (fixes issue #10)
- Initial stable release
