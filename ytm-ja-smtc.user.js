// ==UserScript==
// @name         YouTube Music 日區原曲名輸出 (給 Lyricify / SMTC)
// @name:zh-CN   YouTube Music 日区原曲名输出 (给 Lyricify / SMTC)
// @name:en      YouTube Music Japanese Original Title for SMTC / Lyricify
// @namespace    https://greasyfork.org/scripts/ytm-ja-smtc
// @version      1.0.1
// @description  攔截 YouTube Music 送往 Windows SMTC 的曲目資訊，自動轉換為日文原曲名（YTM 日區 API → VocaDB / UtaiteDB → iTunes JP），附永久快取與去重防抖，讓 Lyricify Fusion 自動匹配原文歌詞。
// @description:zh-CN 拦截 YouTube Music 发送到 Windows SMTC 的曲目信息，自动转换为日文原曲名（YTM 日区 API → VocaDB / UtaiteDB → iTunes JP），附本地持久化缓存与防抖去重，让 Lyricify Fusion 自动匹配原文歌词。
// @description:en Automatically converts English/romanized YouTube Music SMTC metadata to original Japanese titles (via YTM ja-JP API, VocaDB/UtaiteDB, and iTunes JP) for better lyrics matching in Lyricify Fusion.
// @author       weizaiqq
// @license      MIT
// @homepageURL  https://github.com/weizaiqq/ytm-ja-smtc
// @supportURL   https://github.com/weizaiqq/ytm-ja-smtc/issues
// @icon         https://music.youtube.com/favicon.ico
// @match        https://music.youtube.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      vocadb.net
// @connect      utaitedb.net
// @connect      itunes.apple.com
// ==/UserScript==

(() => {
  'use strict';

  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (!win.MediaSession || !win.MediaSession.prototype) return;
  if (win.__ytmJaSmtcInstalled) return;
  win.__ytmJaSmtcInstalled = true;

  const LOG_PREFIX = '[YTM-JA-SMTC]';
  const STORAGE_KEYS = {
    cache: 'ytm_ja_smtc_cache_v1',
    manual: 'ytm_ja_smtc_manual_v1',
    config: 'ytm_ja_smtc_config_v1',
  };

  const DEFAULT_CONFIG = {
    replaceArtist: true,       // 同時替換為日文原歌手名（例如 siinamota → 椎名もた、夏娃 → イヴ）
    enableFallback: true,      // YTM 日區查不到時，啟用 VocaDB / UtaiteDB / iTunes JP 備援
    debounceEmptyAlbum: true,  // 短暫防抖等待專輯名載入，減少 Lyricify 出現「未知專輯」重複條目
    debugLog: true,            // 在 F12 Console 印出轉換日誌
  };

  const MAX_CACHE_ENTRIES = 1500;
  const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 未命中快取 7 天後過期重查
  const EMPTY_ALBUM_DEBOUNCE_MS = 260;
  const TRACK_SETTLE_MS = 160;
  const HTTP_TIMEOUT_MS = 3500;

  const HAS_CJK_OR_KANA = /[\u3040-\u30FF\u4E00-\u9FFF]/;
  const HAS_HIRAGANA_OR_KANJI = /[\u3040-\u309F\u4E00-\u9FFF]/;
  const JP_GENRE_REGEX = /J-Pop|アニメ|Anime|歌謡曲|演歌|Vocaloid|同人/i;
  const COVER_KEYWORDS_REGEX = /\b(piano|instrumental|karaoke|off\s*vocal|music\s*box|lullaby|orgel|8-?bit|acoustic\s*cover)\b|ピアノ|オルゴール|カラオケ|インスト/i;

  // ---------------- Storage Helpers ----------------
  function loadJson(key, fallback) {
    try {
      const raw = win.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, obj) {
    try {
      win.localStorage.setItem(key, JSON.stringify(obj));
    } catch {
      // ignore quota / private mode errors
    }
  }

  let config = { ...DEFAULT_CONFIG, ...loadJson(STORAGE_KEYS.config, {}) };
  let cache = loadJson(STORAGE_KEYS.cache, {});
  let manualMap = loadJson(STORAGE_KEYS.manual, {});

  function log(...args) {
    if (config.debugLog) console.log(LOG_PREFIX, ...args);
  }

  function saveConfig() {
    saveJson(STORAGE_KEYS.config, config);
  }

  function saveCache() {
    const keys = Object.keys(cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys
        .sort((a, b) => (cache[a]?.ts || 0) - (cache[b]?.ts || 0))
        .slice(0, keys.length - MAX_CACHE_ENTRIES)
        .forEach((k) => delete cache[k]);
    }
    saveJson(STORAGE_KEYS.cache, cache);
  }

  function saveManual() {
    saveJson(STORAGE_KEYS.manual, manualMap);
  }

  function getCached(cacheKey) {
    const entry = cache[cacheKey];
    if (!entry) return undefined;
    if (entry.miss && Date.now() - (entry.ts || 0) > MISS_TTL_MS) {
      delete cache[cacheKey];
      return undefined;
    }
    return entry;
  }

  function setCached(cacheKey, value) {
    cache[cacheKey] = { ...value, ts: Date.now() };
    saveCache();
  }

  // ---------------- Text & Player Helpers ----------------
  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function normalizeCompare(str) {
    return (str || '')
      .toLowerCase()
      .replace(/[\s\-_・.,!?'’"()（）\[\]【】]/g, '');
  }

  function cleanAuthor(author) {
    if (!author) return '';
    return author
      .replace(/\s*[-–—]\s*(Topic|トピック)$/i, '')
      .trim();
  }

  function cleanJaTitle(jaTitle, rawTitle) {
    if (!jaTitle) return '';
    let t = jaTitle.trim();
    const raw = (rawTitle || '').trim();
    if (!raw || !HAS_CJK_OR_KANA.test(t)) return t;

    // 清理「ピースサイン - Peace Sign」或「ドリームキラー (Dream Killer)」這類重複英文後綴
    const esc = escapeRegex(raw);
    const sepRe = new RegExp(`^(.+?)\\s*[-–—/／]\\s*${esc}$`, 'i');
    const parenRe = new RegExp(`^(.+?)\\s*[(\\[（【]\\s*${esc}\\s*[)\\]）】]$`, 'i');
    const m1 = t.match(sepRe);
    if (m1 && HAS_CJK_OR_KANA.test(m1[1])) {
      t = m1[1].trim();
    } else {
      const m2 = t.match(parenRe);
      if (m2 && HAS_CJK_OR_KANA.test(m2[1])) {
        t = m2[1].trim();
      }
    }
    return t;
  }

  function cleanTitleForSearch(title) {
    return (title || '')
      .replace(/\s*[(\[（【](?:feat\.?|ft\.?|合作演出[：:])[^)\]）】]*[)\]）】]/gi, '')
      .replace(/\s*[-–—]\s*(?:Official\s*(?:Music\s*)?Video|MV|Lyrics?).*$/i, '')
      .trim();
  }

  function needsResolution(rawTitle) {
    if (!rawTitle) return false;
    // 沒有日文假名或漢字（純英文 / 羅馬音 / 符號）→ 需要查
    if (!HAS_CJK_OR_KANA.test(rawTitle)) return true;
    // 若被 YouTube 中文化了「合作演出：」→ 也問一次日區還原
    if (rawTitle.includes('合作演出：') || rawTitle.includes('合作演出:')) return true;
    return false;
  }

  function getVideoId() {
    try {
      const player = document.getElementById('movie_player');
      const vid = player?.getVideoData?.()?.video_id;
      if (vid) return vid;
    } catch {
      // ignore
    }
    return new URLSearchParams(win.location.search).get('v') || '';
  }

  function getDurationSec() {
    try {
      const player = document.getElementById('movie_player');
      const d = player?.getDuration?.();
      if (typeof d === 'number' && Number.isFinite(d) && d > 0) return d;
    } catch {
      // ignore
    }
    const video = document.querySelector('video');
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      return video.duration;
    }
    return 0;
  }

  function cloneMetadata(meta, title, artist) {
    const artwork = Array.from(meta.artwork || [], (a) => ({
      src: a.src,
      sizes: a.sizes,
      type: a.type,
    }));
    return new win.MediaMetadata({
      title: title || meta.title || '',
      artist: artist || meta.artist || '',
      album: meta.album || '',
      artwork,
    });
  }

  // ---------------- Network Helpers ----------------
  function gmGetJson(url) {
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        resolve(null);
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          Accept: 'application/json',
        },
        onload(resp) {
          if (resp.status >= 200 && resp.status < 300 && resp.responseText) {
            try {
              resolve(JSON.parse(resp.responseText));
              return;
            } catch {
              // ignore parse error
            }
          }
          resolve(null);
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });
  }

  // ---------------- Stage 1: YouTube Music ja-JP API ----------------
  async function queryYtmJa(videoId, rawTitle) {
    if (!videoId) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      const clientVersion =
        win.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION') || '1.20260101.01.00';
      const res = await fetch(
        'https://music.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          credentials: 'omit', // 關鍵：不帶登入 Cookie，才不會被帳號語系覆蓋
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoId,
            context: {
              client: {
                clientName: 'WEB_REMIX',
                clientVersion,
                hl: 'ja',
                gl: 'JP',
              },
            },
          }),
        }
      );
      if (!res.ok) return null;
      const data = await res.json();
      const rawJaTitle = data?.videoDetails?.title || '';
      const jaAuthor = cleanAuthor(data?.videoDetails?.author || '');
      const jaTitle = cleanJaTitle(rawJaTitle, rawTitle);
      const lengthSec = Number(data?.videoDetails?.lengthSeconds || 0);

      return {
        title: jaTitle,
        artist: jaAuthor,
        lengthSec,
        hasJaTitle: Boolean(jaTitle && HAS_CJK_OR_KANA.test(jaTitle) && jaTitle !== rawTitle),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------- Stage 2: VocaDB & UtaiteDB ----------------
  function extractVocaDbInfo(song) {
    if (!song || !song.id) return null;
    const jpEntry = (song.names || []).find((n) => n.language === 'Japanese');
    const title = jpEntry?.value || (HAS_CJK_OR_KANA.test(song.defaultName || '') ? song.defaultName : '');
    if (!title) return null;

    // 優先取 Producer（P 主）或主唱的日文名稱
    const producers = (song.artists || []).filter(
      (a) => !a.isSupport && /Producer/i.test(a.categories || '')
    );
    const artistName =
      producers.map((a) => a.artist?.name || a.name).filter(Boolean).join(', ') ||
      song.artistString ||
      '';

    return { title: title.trim(), artist: artistName.trim() };
  }

  function vocaDbArtistMatches(song, rawArtist, jaAuthor) {
    const targets = [rawArtist, jaAuthor].map(normalizeCompare).filter((s) => s.length >= 2);
    if (!targets.length) return false;

    const pool = [song.artistString || ''];
    for (const a of song.artists || []) {
      if (a.name) pool.push(a.name);
      if (a.artist?.name) pool.push(a.artist.name);
      if (a.artist?.additionalNames) {
        pool.push(...a.artist.additionalNames.split(','));
      }
    }
    const normPool = pool.map(normalizeCompare).filter((s) => s.length >= 2);
    return targets.some((t) => normPool.some((p) => p === t || p.includes(t) || t.includes(p)));
  }

  async function queryVocaDbFamily(videoId, rawTitle, rawArtist, jaAuthor, durationSec) {
    // 2a. 先用 YouTube videoId 100% 精準反查 VocaDB
    if (videoId) {
      const byPv = await gmGetJson(
        `https://vocadb.net/api/songs/byPv?pvService=Youtube&pvId=${encodeURIComponent(videoId)}&fields=Names,Artists`
      );
      const info = extractVocaDbInfo(byPv);
      if (info) return { ...info, source: 'vocadb-pv' };
    }

    // 2b. 用曲名精確查詢 VocaDB，並核對歌手或時長
    const searchTitle = cleanTitleForSearch(rawTitle);
    if (searchTitle) {
      const res = await gmGetJson(
        `https://vocadb.net/api/songs?query=${encodeURIComponent(searchTitle)}&nameMatchMode=Exact&songTypes=Original,Remaster,Remix,Cover&fields=Names,Artists&maxResults=10&sort=RatingScore`
      );
      let items = res?.items || [];
      if (!items.length) {
        const autoRes = await gmGetJson(
          `https://vocadb.net/api/songs?query=${encodeURIComponent(searchTitle)}&nameMatchMode=Auto&songTypes=Original,Remaster,Remix,Cover&fields=Names,Artists&maxResults=8&sort=RatingScore`
        );
        items = autoRes?.items || [];
      }
      for (const song of items) {
        const info = extractVocaDbInfo(song);
        if (!info) continue;
        const artistOk = vocaDbArtistMatches(song, rawArtist, jaAuthor);
        const durOk =
          durationSec > 0 &&
          song.lengthSeconds > 0 &&
          Math.abs(song.lengthSeconds - durationSec) <= 5;
        if (artistOk || (durOk && items.length === 1)) {
          return { ...info, source: 'vocadb-query' };
        }
      }
    }

    // 2c. 用 YouTube videoId 精準反查 UtaiteDB（唱見 / VTuber 翻唱）
    if (videoId) {
      const utaite = await gmGetJson(
        `https://utaitedb.net/api/songs/byPv?pvService=Youtube&pvId=${encodeURIComponent(videoId)}&fields=Names,Artists`
      );
      const info = extractVocaDbInfo(utaite);
      if (info) return { ...info, source: 'utaitedb-pv' };
    }

    return null;
  }

  // ---------------- Stage 3: iTunes Japan API ----------------
  async function queryItunesJp(rawTitle, rawArtist, jaAuthor, durationSec) {
    const searchTitle = cleanTitleForSearch(rawTitle);
    const artistHint = cleanAuthor(jaAuthor || rawArtist);
    if (!searchTitle) return null;

    const term = `${searchTitle} ${artistHint}`.trim();
    let data = await gmGetJson(
      `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&country=JP&lang=ja_jp&entity=song&limit=8`
    );
    let results = data?.results || [];
    // 若帶歌手名查不到（例如歌手名被翻成別名），改用純曲名再查一次，並靠曲長誤差嚴格核對
    if (!results.length && artistHint) {
      data = await gmGetJson(
        `https://itunes.apple.com/search?term=${encodeURIComponent(searchTitle)}&country=JP&lang=ja_jp&entity=song&limit=8`
      );
      results = data?.results || [];
    }
    if (!results.length) return null;

    const rawWantsCover = COVER_KEYWORDS_REGEX.test(rawTitle);
    const artistTargets = [rawArtist, jaAuthor]
      .map(cleanAuthor)
      .map(normalizeCompare)
      .filter((s) => s.length >= 2);

    let best = null;
    let bestScore = -1;

    for (const r of results) {
      const trackName = cleanJaTitle(r.trackName || '', rawTitle);
      if (!trackName || !HAS_CJK_OR_KANA.test(trackName)) continue;

      // 防西洋歌誤翻保護：必須含平假名/漢字，或屬於日本音樂分類（避免 Black Eyed Peas / Imagine Dragons 變片假名）
      const isSafeJapanese =
        HAS_HIRAGANA_OR_KANJI.test(trackName) ||
        JP_GENRE_REGEX.test(r.primaryGenreName || '');
      if (!isSafeJapanese) continue;

      // 防抓到鋼琴版 / 卡拉OK / 翻唱版
      if (!rawWantsCover && COVER_KEYWORDS_REGEX.test(trackName)) continue;

      const normResArtist = normalizeCompare(r.artistName || '');
      const artistMatch =
        artistTargets.length > 0 &&
        artistTargets.some(
          (t) =>
            normResArtist === t ||
            normResArtist.includes(t) ||
            t.includes(normResArtist)
        );

      const resDurSec = (r.trackTimeMillis || 0) / 1000;
      const durDiff =
        durationSec > 0 && resDurSec > 0 ? Math.abs(resDurSec - durationSec) : 999;
      const durMatch = durDiff <= 4;

      // 至少要歌手吻合，或是曲長誤差 <= 3 秒才採信
      if (!artistMatch && durDiff > 3) continue;

      let score = 0;
      if (artistMatch) score += 5;
      if (durMatch) score += 5 - Math.min(durDiff, 4);
      if (JP_GENRE_REGEX.test(r.primaryGenreName || '')) score += 2;
      if (HAS_HIRAGANA_OR_KANJI.test(trackName)) score += 1;

      if (score > bestScore) {
        bestScore = score;
        best = {
          title: trackName,
          artist: cleanAuthor(r.artistName || ''),
          source: 'itunes-jp',
        };
      }
    }

    return best;
  }

  // ---------------- Master Resolver ----------------
  const inflight = new Map();

  function findManualRule(videoId, rawTitle) {
    if (videoId && manualMap[videoId]) {
      const m = manualMap[videoId];
      // 防切歌瞬間 videoId 尚未更新而誤套用到上一首歌的手動規則
      if (!m.rawTitle || m.rawTitle === rawTitle) return m;
    }
    return manualMap[`title::${rawTitle}`] || null;
  }

  async function resolveTrack(videoId, rawTitle, rawArtist) {
    // 0. 手動指定 / 排除清單（最優先）
    const manual = findManualRule(videoId, rawTitle);
    if (manual) {
      if (manual.ignore) {
        return { miss: true, ignored: true, source: 'manual-ignore' };
      }
      return {
        title: manual.title,
        artist: manual.artist || '',
        source: 'manual',
      };
    }

    const cacheKey = `${videoId || 'novid'}::${rawTitle}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    if (inflight.has(cacheKey)) {
      return inflight.get(cacheKey);
    }

    const promise = (async () => {
      // 第 1 關：YouTube Music 日區內部 API
      const ytm = await queryYtmJa(videoId, rawTitle);
      const durationSec = ytm?.lengthSec || getDurationSec();
      const jaAuthor = ytm?.artist || '';

      if (ytm?.hasJaTitle) {
        const hit = { title: ytm.title, artist: jaAuthor, source: 'ytm-ja' };
        setCached(cacheKey, hit);
        return hit;
      }

      if (config.enableFallback) {
        // 第 2 關：VocaDB / UtaiteDB
        const voca = await queryVocaDbFamily(
          videoId,
          rawTitle,
          rawArtist,
          jaAuthor,
          durationSec
        );
        if (voca?.title) {
          setCached(cacheKey, voca);
          return voca;
        }

        // 第 3 關：iTunes 日本區 API
        const itunes = await queryItunesJp(rawTitle, rawArtist, jaAuthor, durationSec);
        if (itunes?.title) {
          setCached(cacheKey, itunes);
          return itunes;
        }
      }

      // 即使曲名沒找到日文，若歌手名有從「夏娃」修正回日區名，也可選擇保留
      const miss = {
        miss: true,
        artist: jaAuthor && jaAuthor !== rawArtist ? jaAuthor : '',
        source: 'none',
      };
      setCached(cacheKey, miss);
      return miss;
    })().finally(() => {
      inflight.delete(cacheKey);
    });

    inflight.set(cacheKey, promise);
    return promise;
  }

  // ---------------- MediaSession Hook ----------------
  const desc = Object.getOwnPropertyDescriptor(win.MediaSession.prototype, 'metadata');
  if (!desc || typeof desc.set !== 'function') return;
  const origSet = desc.set;

  let latestRawMeta = null;
  let debounceTimer = null;
  let reqSeq = 0;

  function applyResolved(rawMeta, result) {
    const newTitle = result?.title || rawMeta.title;
    const newArtist =
      config.replaceArtist && result?.artist ? result.artist : rawMeta.artist;

    const changed = newTitle !== rawMeta.title || newArtist !== rawMeta.artist;
    origSet.call(
      win.navigator.mediaSession,
      changed ? cloneMetadata(rawMeta, newTitle, newArtist) : rawMeta
    );

    if (changed) {
      log(
        `✅ [${result.source}] ${rawMeta.title} (${rawMeta.artist}) → ${newTitle} (${newArtist})`
      );
    } else if (result?.source && result.source !== 'manual-ignore') {
      log(`⏭️ [${result.source}] 維持原名: ${rawMeta.title}`);
    }
  }

  function scheduleProcess(meta) {
    const mySeq = ++reqSeq;
    const rawTitle = meta.title;
    const rawArtist = meta.artist || '';
    const needLookup = needsResolution(rawTitle);

    // 判斷是否需要短暫等待「未知專輯」或播放器切換穩定
    const waitMs =
      config.debounceEmptyAlbum && !meta.album
        ? EMPTY_ALBUM_DEBOUNCE_MS
        : needLookup
          ? TRACK_SETTLE_MS
          : 0;

    clearTimeout(debounceTimer);

    const run = async () => {
      if (mySeq !== reqSeq) return;
      const currentMeta = latestRawMeta || meta;

      if (!needsResolution(currentMeta.title)) {
        origSet.call(win.navigator.mediaSession, currentMeta);
        return;
      }

      const videoId = getVideoId();
      // 保底超時：避免網路極慢時 SMTC 久久不更新
      let fallbackEmitted = false;
      const fallbackTimer = setTimeout(() => {
        if (mySeq === reqSeq) {
          fallbackEmitted = true;
          origSet.call(win.navigator.mediaSession, currentMeta);
        }
      }, 1500);

      const result = await resolveTrack(videoId, currentMeta.title, currentMeta.artist);
      clearTimeout(fallbackTimer);

      if (mySeq !== reqSeq) return;
      const activeVid = getVideoId();
      if (videoId && activeVid && activeVid !== videoId) return;

      const finalMeta = latestRawMeta || currentMeta;
      if (fallbackEmitted && (!result || result.miss) && !result?.artist) return;
      applyResolved(finalMeta, result);
    };

    if (waitMs === 0) {
      run();
    } else {
      debounceTimer = setTimeout(run, waitMs);
    }
  }

  Object.defineProperty(win.MediaSession.prototype, 'metadata', {
    configurable: true,
    enumerable: desc.enumerable,
    get: desc.get,
    set(meta) {
      if (!meta || !meta.title) {
        clearTimeout(debounceTimer);
        reqSeq++;
        latestRawMeta = null;
        return origSet.call(this, meta);
      }

      latestRawMeta = meta;
      const rawTitle = meta.title;

      // 已經是日文 / 中文（且無 YTM「合作演出：」中文化字樣）
      if (!needsResolution(rawTitle)) {
        if (config.debounceEmptyAlbum && !meta.album) {
          scheduleProcess(meta);
          return;
        }
        clearTimeout(debounceTimer);
        reqSeq++;
        return origSet.call(this, meta);
      }

      // 快速路徑：若已有專輯名且命中快取或手動規則 → 0ms 同步送出
      const videoId = getVideoId();
      const manual = findManualRule(videoId, rawTitle);
      const cacheKey = videoId ? `${videoId}::${rawTitle}` : '';
      const cached = cacheKey ? getCached(cacheKey) : undefined;

      if ((!config.debounceEmptyAlbum || meta.album) && (manual || cached)) {
        clearTimeout(debounceTimer);
        reqSeq++;
        if (manual) {
          if (manual.ignore) return origSet.call(this, meta);
          applyResolved(meta, { ...manual, source: 'manual' });
          return;
        }
        applyResolved(meta, cached);
        return;
      }

      scheduleProcess(meta);
    },
  });

  // ---------------- Tampermonkey Menu Commands ----------------
  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;

    GM_registerMenuCommand(
      `🔁 同時替換歌手名：${config.replaceArtist ? '開' : '關'}（點擊切換）`,
      () => {
        config.replaceArtist = !config.replaceArtist;
        saveConfig();
        alert(`「同時替換歌手名」已切換為：${config.replaceArtist ? '開啟' : '關閉'}\n重新切歌或重新整理後生效。`);
        win.location.reload();
      }
    );

    GM_registerMenuCommand(
      `🌐 多源備援 (VocaDB + iTunes JP)：${config.enableFallback ? '開' : '關'}（點擊切換）`,
      () => {
        config.enableFallback = !config.enableFallback;
        saveConfig();
        alert(`「多源備援」已切換為：${config.enableFallback ? '開啟' : '關閉'}`);
        win.location.reload();
      }
    );

    GM_registerMenuCommand(
      `🧹 過濾「未知專輯」重複送出：${config.debounceEmptyAlbum ? '開' : '關'}（點擊切換）`,
      () => {
        config.debounceEmptyAlbum = !config.debounceEmptyAlbum;
        saveConfig();
        alert(`「過濾未知專輯重複送出」已切換為：${config.debounceEmptyAlbum ? '開啟' : '關閉'}`);
        win.location.reload();
      }
    );

    GM_registerMenuCommand('✏️ 手動指定目前歌曲的日文名', () => {
      const videoId = getVideoId();
      const rawTitle = latestRawMeta?.title || win.navigator.mediaSession.metadata?.title || '';
      if (!videoId && !rawTitle) {
        alert('請先播放一首歌再設定！');
        return;
      }
      const inputTitle = prompt(
        `目前曲目：${rawTitle}\nvideoId：${videoId || '無'}\n\n請輸入要送給 Lyricify 的日文曲名（留空取消）：`,
        win.navigator.mediaSession.metadata?.title || rawTitle
      );
      if (!inputTitle || !inputTitle.trim()) return;

      const key = videoId || `title::${rawTitle}`;
      manualMap[key] = { title: inputTitle.trim(), artist: '', rawTitle };
      saveManual();
      if (latestRawMeta) {
        applyResolved(latestRawMeta, { title: inputTitle.trim(), artist: '', source: 'manual' });
      }
      alert(`已永久設定為：${inputTitle.trim()}`);
    });

    GM_registerMenuCommand('🚫 排除目前歌曲（保留原英文名）', () => {
      const videoId = getVideoId();
      const rawTitle = latestRawMeta?.title || win.navigator.mediaSession.metadata?.title || '';
      if (!videoId && !rawTitle) {
        alert('請先播放一首歌再操作！');
        return;
      }
      const key = videoId || `title::${rawTitle}`;
      manualMap[key] = { ignore: true, rawTitle };
      saveManual();
      if (latestRawMeta) {
        origSet.call(win.navigator.mediaSession, latestRawMeta);
      }
      alert(`已排除「${rawTitle}」，之後會維持原始曲名。`);
    });

    GM_registerMenuCommand(
      `🗑️ 清除自動查詢快取（目前 ${Object.keys(cache).length} 筆）`,
      () => {
        cache = {};
        saveCache();
        alert('已清除所有自動查詢快取（手動指定與排除清單不受影響）。');
      }
    );

    GM_registerMenuCommand('🐛 回報 Bug / 曲名異常（GitHub）', () => {
      const videoId = getVideoId();
      const rawTitle = latestRawMeta?.title || '';
      const rawArtist = latestRawMeta?.artist || '';
      const curMeta = win.navigator.mediaSession.metadata;

      if (videoId || rawTitle) {
        const params = new URLSearchParams({
          template: 'song_mismatch.yml',
          url: videoId ? `https://music.youtube.com/watch?v=${videoId}` : win.location.href,
          raw_meta: `${rawTitle || curMeta?.title || ''} / ${rawArtist || curMeta?.artist || ''}`.trim(),
          actual_output: `${curMeta?.title || ''} / ${curMeta?.artist || ''}`.trim(),
        });
        win.open(
          `https://github.com/weizaiqq/ytm-ja-smtc/issues/new?${params.toString()}`,
          '_blank',
          'noopener'
        );
      } else {
        win.open(
          'https://github.com/weizaiqq/ytm-ja-smtc/issues/new/choose',
          '_blank',
          'noopener'
        );
      }
    });
  }

  registerMenus();
  log('已載入 v1.0.1（YTM 日區 + VocaDB/UtaiteDB + iTunes JP）');
})();
