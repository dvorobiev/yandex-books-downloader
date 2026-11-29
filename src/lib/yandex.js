'use strict';

// ═══════════════════════════════════════════════════════════════════════════
// books.yandex download logic (supports books.yandex.kz and books.yandex.ru)
// Uses /node-api/p/api/v5/ — no encryption, returns full ZIP from /content/v4
// ═══════════════════════════════════════════════════════════════════════════

import { buildEpub, buildZip }                   from './epub.js';
import { buildFb2 }                              from './fb2.js';
import { fixHtmlFiles, stripCssFiles }           from './bookmate.js';
import { fetchWithCookie, blobToDataUrl, safeName } from './http.js';
import { unzipAll }                              from './zipread.js';
import { mergeEpisodes }                         from './merge.js';

const DEFAULT_YANDEX_API = 'https://books.yandex.ru/node-api/p/api/v5';

export function resolveYandexApi(source) {
  if (source && (source.includes('yandex.kz') || source.endsWith('.kz'))) {
    return 'https://books.yandex.kz/node-api/p/api/v5';
  }
  return DEFAULT_YANDEX_API;
}

const ENC        = new TextEncoder();
const DEC        = new TextDecoder('utf-8');

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif']);

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

// ── Shared helpers ───────────────────────────────────────────────────────────

async function fetchBookMeta(bookid, apiType = 'books', api = DEFAULT_YANDEX_API) {
  const resp = await fetchWithCookie(`${api}/${apiType}/${bookid}?lang=ru`);
  if (!resp.ok) throw new Error(`books.yandex returned ${resp.status} — are you logged in?`);
  const info     = await resp.json();
  const bookData = info?.book || info?.comicbook || info?.[apiType.replace(/s$/, '')] || {};
  const title    = bookData.title || bookid;
  const raw      = bookData.authors || [];
  const authors  = typeof raw === 'string'
    ? raw
    : raw.map(a => (typeof a === 'object' ? a.name : String(a))).join(', ');
  return { title, authors };
}

async function downloadAndUnzip(bookid, label, onProgress, apiType = 'books', api = DEFAULT_YANDEX_API) {
  onProgress(`Downloading ${label}…`, 10);
  const url = `${api}/${apiType}/${bookid}/content/v4?lang=ru`;
  let resp;
  // Content generation occasionally fails transiently on Yandex's side. Retry
  // server errors, but do not repeat authentication, permission, or not-found
  // failures.
  for (let attempt = 0; attempt < 3; attempt++) {
    resp = await fetch(url, { credentials: 'include' });
    if (resp.status < 500 || attempt === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
  }
  if (!resp.ok) {
    const detail = (await resp.text()).trim().slice(0, 400);
    throw new Error(`Content download failed: HTTP ${resp.status}${detail ? ` — ${detail}` : ''}`);
  }

  const total   = parseInt(resp.headers.get('content-length') || '0', 10);
  const reader  = resp.body.getReader();
  const chunks  = [];
  let   downloaded = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    downloaded += value.length;
    if (total) {
      const pct = Math.round(downloaded / total * 100);
      onProgress(`Downloading… ${pct}%`, 10 + Math.round(downloaded / total * 38));
    }
  }

  onProgress('Unpacking…', 50);
  return unzipAll(await new Blob(chunks).arrayBuffer());
}

async function saveBlob(data, filename, mimeType) {
  const blob = new Blob([data], { type: mimeType });
  const url  = await blobToDataUrl(blob);
  await chrome.downloads.download({ url, filename, saveAs: false });
}

// ── Book download ────────────────────────────────────────────────────────────

export async function downloadBookYandex(bookid, stripCss, onProgress, source = null) {
  const api = resolveYandexApi(source);
  onProgress('Fetching book info…', 5);
  const { title, authors } = await fetchBookMeta(bookid, 'books', api);

  const entries = await downloadAndUnzip(bookid, 'EPUB', onProgress, 'books', api);

  onProgress('Fixing XHTML…', 70);
  const contentFiles = {};
  for (const [name, data] of Object.entries(entries)) {
    if (name === 'mimetype') continue;
    contentFiles[name] = data;
  }
  fixHtmlFiles(contentFiles);
  if (stripCss) stripCssFiles(contentFiles);

  onProgress('Building EPUB…', 88);
  const files = [
    { name: 'mimetype', data: ENC.encode('application/epub+zip') },
    ...Object.entries(contentFiles).map(([name, data]) => ({ name, data })),
  ];
  const epubBytes = await buildEpub(files);

  onProgress('Saving…', 97);
  const filename = `${safeName(authors ? `${title} - ${authors}` : title)}.epub`;
  await saveBlob(epubBytes, filename, 'application/epub+zip');
  return filename;
}

export async function downloadBookFb2Yandex(bookid, onProgress, source = null) {
  const api = resolveYandexApi(source);
  onProgress('Fetching book info…', 5);
  const { title, authors } = await fetchBookMeta(bookid, 'books', api);

  const entries = await downloadAndUnzip(bookid, 'EPUB', onProgress, 'books', api);

  onProgress('Fixing XHTML…', 70);
  const contentFiles = {};
  for (const [name, data] of Object.entries(entries)) {
    if (name === 'mimetype') continue;
    contentFiles[name] = data;
  }
  fixHtmlFiles(contentFiles);

  const opfKey = Object.keys(contentFiles).find((key) => key.toLowerCase().endsWith('.opf'));
  if (!opfKey) throw new Error('OPF file not found in downloaded EPUB');

  onProgress('Converting to FB2…', 88);
  const fb2Bytes = buildFb2({
    title,
    authors,
    opfDir: opfKey.replace(/[^/]+$/, ''),
    opfText: DEC.decode(contentFiles[opfKey]),
    contentFiles,
  });

  onProgress('Saving…', 97);
  const filename = `${safeName(authors ? `${title} - ${authors}` : title)}.fb2`;
  await saveBlob(fb2Bytes, filename, 'application/x-fictionbook+xml');
  return filename;
}

export async function downloadSerialYandex(bookid, stripCss, format, onProgress, source = null) {
  const api = resolveYandexApi(source);
  onProgress('Fetching serial info and episode list…', 5);
  const [{ title, authors }, episodesResp] = await Promise.all([
    fetchBookMeta(bookid, 'books', api),
    fetchWithCookie(`${api}/books/${bookid}/episodes?lang=ru`),
  ]);
  const episodes = (await episodesResp.json())?.episodes || [];
  if (!episodes.length) throw new Error('No episodes found for this serial');

  const episodeData = [];
  for (let i = 0; i < episodes.length; i++) {
    const episode = episodes[i];
    const episodeTitle = episode.title || `Episode ${i + 1}`;
    const startPct = 10 + Math.round(i / episodes.length * 72);
    const endPct = 10 + Math.round((i + 1) / episodes.length * 72);
    onProgress(`[${i + 1}/${episodes.length}] Downloading ${episodeTitle}…`, startPct);
    const entries = await downloadAndUnzip(
      episode.uuid,
      `episode ${i + 1}/${episodes.length}`,
      (text, pct) => onProgress(text, startPct + Math.round((pct - 10) / 40 * (endPct - startPct))),
      'books',
      api,
    );
    const opfKey = Object.keys(entries).find((name) => name.toLowerCase().endsWith('.opf'));
    const ncxKey = Object.keys(entries).find((name) => name.toLowerCase().endsWith('.ncx'));
    const containerKey = Object.keys(entries).find((name) => /(^|\/)container\.xml$/i.test(name));
    if (!opfKey || !containerKey) throw new Error(`Incomplete EPUB data for episode: ${episodeTitle}`);
    const opfDir = opfKey.slice(0, opfKey.lastIndexOf('/') + 1);
    const contentFiles = {};
    for (const [name, data] of Object.entries(entries)) {
      if (name.startsWith(opfDir) && name !== opfKey && name !== ncxKey) {
        contentFiles[name.slice(opfDir.length)] = data;
      }
    }
    if (stripCss) stripCssFiles(contentFiles);
    episodeData.push({
      title: episodeTitle,
      meta: {
        container: entries[containerKey],
        opf: entries[opfKey],
        ncx: ncxKey ? entries[ncxKey] : ENC.encode('<ncx><navMap></navMap></ncx>'),
      },
      contentFiles,
    });
  }

  onProgress('Merging episodes…', 85);
  const mergedFiles = mergeEpisodes(episodeData, title);
  onProgress('Saving…', 97);
  const name = safeName(authors ? `${title} - ${authors}` : title);
  let bytes;
  let filename;
  let mimeType;
  if (format === 'fb2') {
    const merged = Object.fromEntries(mergedFiles.map(({ name, data }) => [name, data]));
    const opfKey = Object.keys(merged).find((path) => path.toLowerCase().endsWith('.opf'));
    if (!opfKey) throw new Error('OPF file not found in merged serial');
    bytes = buildFb2({
      title,
      authors,
      opfDir: opfKey.replace(/[^/]+$/, ''),
      opfText: DEC.decode(merged[opfKey]),
      contentFiles: merged,
    });
    filename = `${name}.fb2`;
    mimeType = 'application/x-fictionbook+xml';
  } else {
    bytes = await buildEpub(mergedFiles);
    filename = `${name}.epub`;
    mimeType = 'application/epub+zip';
  }
  await saveBlob(bytes, filename, mimeType);
  return filename;
}

// ── Audiobook download ───────────────────────────────────────────────────────

export async function fetchAudiobookMetaYandex(bookid, source = null) {
  const api = resolveYandexApi(source);
  const [infoResp, playlistResp] = await Promise.all([
    fetchWithCookie(`${api}/audiobooks/${bookid}?lang=ru`),
    fetchWithCookie(`${api}/audiobooks/${bookid}/playlists.json?lang=ru`),
  ]);
  if (!infoResp.ok) throw new Error(`Audiobook info failed: ${infoResp.status} — are you logged in?`);
  if (!playlistResp.ok) throw new Error(`Playlist fetch failed: ${playlistResp.status}`);

  const info     = await infoResp.json();
  const playlist = await playlistResp.json();

  const bookData  = info?.audiobook || info?.book || {};
  const bookTitle = bookData.title || bookid;
  const rawAuth   = bookData.authors || [];
  const titlePart = safeName(bookTitle);
  const authorSfx = rawAuth.length
    ? ` - ${safeName(rawAuth.map(a => (typeof a === 'object' ? a.name : String(a))).join(', '))}`
    : '';

  return { bookTitle, tracks: playlist?.tracks || [], titlePart, authorSfx };
}

export async function downloadAudiobookYandex(bookid, maxBitRate, asZip, onProgress, onZipReady = null, source = null) {
  onProgress('Fetching audiobook info…', 5);
  const { bookTitle, tracks, titlePart, authorSfx } = await fetchAudiobookMetaYandex(bookid, source);
  if (!tracks.length) throw new Error('No tracks found for this audiobook');
  onProgress(`Found ${tracks.length} track(s) — "${bookTitle}"`, 10);

  const bitrate = maxBitRate ? 'max_bit_rate' : 'min_bit_rate';

  function resolveUrl(track, idx) {
    const num    = typeof track.number === 'number' ? track.number : idx + 1;
    const rawUrl = track?.offline?.[bitrate]?.url ?? null;
    const url    = rawUrl ? rawUrl.replace(/\.m3u8(\?.*)?$/, '.m4a') : null;
    return { num, url };
  }

  function trackName(num) {
    return tracks.length === 1
      ? `${titlePart}${authorSfx}`
      : `${titlePart} - Chapter ${num}${authorSfx}`;
  }

  if (asZip && onZipReady) {
    async function* zipFiles() {
      for (let i = 0; i < tracks.length; i++) {
        const { num, url } = resolveUrl(tracks[i], i);
        onProgress(`Fetching track ${num}/${tracks.length}…`, 10 + Math.round(i / tracks.length * 80));
        if (!url) continue;
        const resp = await fetch(url); // CDN auth is JWT-in-URL, no cookies needed
        if (!resp.ok) throw new Error(`Track ${num} download failed: ${resp.status}`);
        const data = new Uint8Array(await resp.arrayBuffer());
        yield { name: `${trackName(num)}.m4a`, data };
        onProgress(`Packed track ${num}/${tracks.length} into ZIP…`, 10 + Math.round((i + 1) / tracks.length * 80));
      }
    }

    await onZipReady(zipFiles());
    return null;
  }

  // Individual downloads
  const saved = [];
  for (let i = 0; i < tracks.length; i++) {
    const { num, url } = resolveUrl(tracks[i], i);
    onProgress(`Downloading track ${num}/${tracks.length}…`, 10 + Math.round((i + 1) / tracks.length * 85));
    if (!url) continue;
    const filename = `${trackName(num)}.m4a`;
    await chrome.downloads.download({ url, filename, saveAs: false });
    saved.push(filename);
  }
  if (!saved.length) throw new Error('No tracks could be downloaded');
  return saved.length === 1 ? saved[0] : `${saved.length} tracks for "${bookTitle}"`;
}

// ── Comicbook download ───────────────────────────────────────────────────────

export async function downloadComicYandex(bookid, onProgress, source = null) {
  const api = resolveYandexApi(source);
  onProgress('Fetching comic info…', 5);
  const { title, authors } = await fetchBookMeta(bookid, 'comicbooks', api);

  const entries = await downloadAndUnzip(bookid, 'comic', onProgress, 'comicbooks', api);

  // Detect format: if ZIP has HTML files → EPUB; if only images → CBZ
  const names     = Object.keys(entries);
  const hasHtml   = names.some(n => /\.x?html?$/i.test(n));
  const imageFiles = names
    .filter(n => IMAGE_EXTS.has(extOf(n)))
    .sort(); // alphabetical order = reading order for CBZ

  if (!hasHtml && imageFiles.length > 0) {
    // Pure image archive → CBZ (ZIP of images in reading order, stored = no recompression)
    onProgress(`Packaging ${imageFiles.length} pages as CBZ…`, 80);
    const pages    = imageFiles.map(name => ({ name, data: entries[name] }));
    const cbzBytes = buildZip(pages);
    onProgress('Saving…', 97);
    const filename = `${safeName(authors ? `${title} - ${authors}` : title)}.cbz`;
    await saveBlob(cbzBytes, filename, 'application/vnd.comicbook+zip');
    return filename;
  }

  // Has HTML → treat as EPUB (same path as books)
  onProgress('Fixing XHTML…', 70);
  const contentFiles = {};
  for (const [name, data] of Object.entries(entries)) {
    if (name === 'mimetype') continue;
    contentFiles[name] = data;
  }
  fixHtmlFiles(contentFiles);

  onProgress('Building EPUB…', 88);
  const files = [
    { name: 'mimetype', data: ENC.encode('application/epub+zip') },
    ...Object.entries(contentFiles).map(([name, data]) => ({ name, data })),
  ];
  const epubBytes = await buildEpub(files);

  onProgress('Saving…', 97);
  const filename = `${safeName(authors ? `${title} - ${authors}` : title)}.epub`;
  await saveBlob(epubBytes, filename, 'application/epub+zip');
  return filename;
}
