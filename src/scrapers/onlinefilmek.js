const { combineSignal } = require('../utils/deadline');
const { extractVoeDirectStreams } = require('../utils/crypto_decoders');
/**
 * OnlineFilmekIngyen1.com Scraper
 * Uses DooPlay search, REST API (dooplayer/v2) and AJAX player options to resolve video sources (Videa, VOE, Filemoon, etc.).
 */

const { safeFetchText } = require('../utils/safeFetch');
const { extractOkRuStreams, resolveVideaEmbed } = require('./filmezek');
const { extractIndavideoStreams } = require('./indavideo');
const { isTitleMatch, isValidRuntime, checkPageMetadata } = require('./videa');

function normalize(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findBestDooPlayItem(results, meta) {
  if (!results || typeof results !== 'object') return null;
  const targetHu = normalize(meta.hungarianTitle);
  const targetEn = normalize(meta.englishTitle);
  const targetYear = meta.year ? parseInt(meta.year, 10) : null;
  const isSeries = meta.season != null;

  let bestItem = null;
  let bestScore = -1;

  for (const key of Object.keys(results)) {
    const item = results[key];
    if (!item || !item.url) continue;

    const isTvShow = item.url.includes('/tvshows/');

    // Check media type
    if (isSeries && !isTvShow) continue;
    if (!isSeries && isTvShow) continue;

    const itemTitle = normalize(item.title);
    const itemYear = item.extra?.date ? parseInt(item.extra.date, 10) : null;

    let score = 0;

    // Check title match
    if (itemTitle === targetHu || (targetEn && itemTitle === targetEn)) {
      score += 100;
    } else if (itemTitle.startsWith(targetHu) || targetHu.startsWith(itemTitle)) {
      score += 60;
    } else {
      const targetWords = new Set(targetHu.split(' ').filter(w => w.length > 2));
      const itemWords = new Set(itemTitle.split(' ').filter(w => w.length > 2));
      let overlap = 0;
      for (const w of targetWords) {
        if (itemWords.has(w)) overlap++;
      }
      if (overlap === 0) continue; // Completely unrelated title
      score += (overlap / Math.max(targetWords.size, 1)) * 40;
    }

    // Check year match (strict ±1 year for movies)
    if (targetYear && itemYear) {
      if (itemYear === targetYear) {
        score += 50;
      } else if (Math.abs(itemYear - targetYear) <= 1) {
        score += 20;
      } else if (!isSeries) {
        continue; // Hard-reject wrong-year movie remakes
      } else {
        score -= 70;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  return bestScore >= 40 ? bestItem : null;
}

async function resolveDooPlayPlayer(post, nume, type, referer, signal = null) {
  // 1. Try modern wp-json/dooplayer/v2/ endpoint first (super fast)
  // Phase 11H: migrated to safeFetch (pinned, manual redirects, cap),
  // restricted to the constant site host; JSON parsed from capped text.
  try {
    const v2Url = `https://www.onlinefilmekingyen1.com/wp-json/dooplayer/v2/${post}/${type}/${nume}`;
    const res = await safeFetchText(v2Url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': referer
      },
      signal, timeoutMs: 4000, maxBytes: 1024 * 1024,
      allowedHosts: ['onlinefilmekingyen1.com']
    });
    if (res.ok) {
      const data = JSON.parse(await res.text());
      if (data?.embed_url) return data.embed_url;
    }
  } catch (err) {}

  // 2. Fallback to admin-ajax.php
  try {
    const body = new URLSearchParams({
      action: 'doo_player_ajax',
      post: post.toString(),
      nume: nume.toString(),
      type: type || 'movie'
    });

    const res = await safeFetchText('https://www.onlinefilmekingyen1.com/wp-admin/admin-ajax.php', {
      method: 'POST',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'X-Requested-With': 'XMLHttpRequest',
        'Referer': referer,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
      },
      body: body.toString(),
      signal, timeoutMs: 4000, maxBytes: 1024 * 1024,
      allowedHosts: ['onlinefilmekingyen1.com']
    });

    if (res.ok) {
      const data = JSON.parse(await res.text());
      return data?.embed_url || null;
    }
  } catch (err) {}

  return null;
}

async function scrapeOnlineFilmek(meta) {
  const streams = [];
  const searchTerms = [];

  const hu = meta.hungarianTitle || meta.englishTitle;
  if (!hu) return streams;

  searchTerms.push(hu);
  const strippedHu = hu.replace(/^(?:A|Az)\s+/i, '');
  if (strippedHu !== hu) searchTerms.push(strippedHu);

  if (meta.englishTitle && meta.englishTitle !== hu) {
    searchTerms.push(meta.englishTitle);
    const strippedEn = meta.englishTitle.replace(/^(?:The|A|An)\s+/i, '');
    if (strippedEn !== meta.englishTitle) searchTerms.push(strippedEn);
  }

  const seenUrls = new Set();

  for (const term of searchTerms) {
    try {
      let itemUrl = null;
      let postTitle = '';

      // 1. DooPlay search API with title & year verification
      const apiUrl = `https://www.onlinefilmekingyen1.com/wp-json/dooplay/search/?keyword=${encodeURIComponent(term)}&nonce=7b089995bb`;
      try {
        const apiRes = await safeFetchText(apiUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Referer': 'https://www.onlinefilmekingyen1.com/'
          },
          signal: meta.signal, timeoutMs: 4000, maxBytes: 1024 * 1024,
          allowedHosts: ['onlinefilmekingyen1.com']
        });
        if (apiRes.ok) {
          const results = JSON.parse(await apiRes.text());
          const matched = findBestDooPlayItem(results, meta);
          if (matched) {
            itemUrl = matched.url;
            postTitle = matched.title;
          }
        }
      } catch (e) {
        // Fallback to standard WP search
      }

      // 2. Fallback search via HTML if API failed
      if (!itemUrl) {
        const wpSearchUrl = `https://www.onlinefilmekingyen1.com/?s=${encodeURIComponent(term)}`;
        const wpRes = await safeFetchText(wpSearchUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
          },
          signal: meta.signal, timeoutMs: 4000, maxBytes: 4 * 1024 * 1024,
          allowedHosts: ['onlinefilmekingyen1.com']
        });
        if (wpRes.ok) {
          const wpHtml = await wpRes.text();
          const resultBlocks = [...wpHtml.matchAll(/<article[^>]*>([\s\S]*?)<\/article>/gi)];
          const targetYear = meta.year ? parseInt(meta.year, 10) : null;
          for (const rb of resultBlocks) {
            const blockHtml = rb[1];
            const tMatch = blockHtml.match(/<div class="title">\s*<a href="([^"]+)">([^<]+)<\/a>/i);
            if (!tMatch) continue;
            const mUrl = tMatch[1];
            const mTitle = tMatch[2];
            const yMatch = blockHtml.match(/<span class="year">\s*(\d{4})\s*<\/span>/i);
            const mYear = yMatch ? parseInt(yMatch[1], 10) : null;

            if (meta.season == null && targetYear && mYear && Math.abs(mYear - targetYear) > 1) {
              continue;
            }

            const normMTitle = normalize(mTitle);
            const normHu = normalize(hu);
            if (isTitleMatch(hu, mTitle, meta.year, meta.season != null)) {
              itemUrl = mUrl;
              postTitle = mTitle;
              break;
            }
          }
        }
      }

      if (!itemUrl) continue;

      // If it's a TV series, convert show url to episode url
      let targetUrl = itemUrl;
      if (meta.season != null && meta.episode != null) {
        const slugMatch = itemUrl.match(/\/tvshows\/([^/]+)\//);
        if (slugMatch) {
          const slug = slugMatch[1];
          targetUrl = `https://www.onlinefilmekingyen1.com/episodes/${slug}-${meta.season}x${meta.episode}/`;
        }
      }

      // Phase 11H: targetUrl is API/HTML-supplied — safeFetch pinned +
      // site-host allowlist (off-host item URLs fail closed).
      const pageRes = await safeFetchText(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        },
        signal: meta.signal, timeoutMs: 5000, maxBytes: 4 * 1024 * 1024,
        allowedHosts: ['onlinefilmekingyen1.com']
      });
      if (!pageRes.ok) continue;

      const pageHtml = await pageRes.text();
      let pageVerified = false;
      if (meta.season == null) {
        const pageCheck = checkPageMetadata(pageHtml, meta);
        if (!pageCheck.match) continue;
        pageVerified = pageCheck.verified === true;
      }

      // Resolve player options in parallel instead of sequentially
      const optionMatches = [...pageHtml.matchAll(/data-type=['"]([^'"]+)['"]\s+data-post=['"]([^'"]+)['"]\s+data-nume=['"]([^'"]+)['"]/g)];
      const embedUrls = await Promise.all(
        optionMatches
          .filter(m => m[3] !== 'trailer')
          .slice(0, 5)
          .map(m => resolveDooPlayPlayer(m[2], m[3], m[1], targetUrl, meta.signal || null).catch(() => null))
      );

      await Promise.allSettled(embedUrls.map(async (embedUrl) => {
        if (!embedUrl || seenUrls.has(embedUrl)) return;
        seenUrls.add(embedUrl);
        // Phase 11I (2E): parsed-hostname dispatch — embedUrl comes from
        // the site API; whole-URL substrings let path/query smuggle a
        // trusted hoster name. Branch order/terminality unchanged.
        const { parseEmbedUrl, regIs, hosterGate, isVoeCandidateHost } = require('../utils/hostMatch');
        const EP = parseEmbedUrl(embedUrl);
        const ePath = EP ? EP.pathname.toLowerCase() : '';

        // 1. Check if Videa embed -> decode to direct MP4
        if (EP && hosterGate(EP) && regIs(EP, 'videa.hu')) {
          const vSources = await resolveVideaEmbed(embedUrl, meta.signal);
          for (const vs of vSources) {
            const qualLabel = vs.height >= 1080 ? '1080p FHD' : vs.height >= 720 ? '720p HD' : `${vs.height}p`;
            streams.push({
              name: `[HU] OnlineFilmek (Videa) ${qualLabel}`,
              title: `${postTitle || hu}\n🇭🇺 OnlineFilmekIngyen (Videa) • ${qualLabel} • 🔊 Nyelv ismeretlen`,
              url: vs.url,
              quality: vs.height >= 1080 ? '1080p' : vs.height >= 720 ? '720p' : '480p',
              height: vs.height,
              source: 'onlinefilmek',
              yearVerified: pageVerified,
              behaviorHints: { bingeGroup: `hu-onlinefilmek-videa-${qualLabel}` }
            });
          }
          if (vSources.length > 0) return;
        }

        // 2. Check if Indavideo embed -> decode to direct MP4
        if (EP && hosterGate(EP) && regIs(EP, 'indavideo.hu')) {
          const iMatch = embedUrl.match(/(?:video\/|v\/)([a-zA-Z0-9]+)/);
          if (iMatch) {
            const iData = await extractIndavideoStreams(iMatch[1]);
            for (const is of (iData?.streams || [])) {
              const qualLabel = is.height >= 1080 ? '1080p FHD' : is.height >= 720 ? '720p HD' : `${is.height}p`;
              streams.push({
                name: `[HU] OnlineFilmek (Indavideo) ${qualLabel}`,
                title: `${postTitle || hu}\n🇭🇺 OnlineFilmekIngyen (Indavideo) • ${qualLabel} • 🔊 Nyelv ismeretlen`,
                url: is.url,
                quality: is.height >= 1080 ? '1080p' : is.height >= 720 ? '720p' : '480p',
                height: is.height,
                source: 'onlinefilmek',
                yearVerified: pageVerified,
                behaviorHints: { bingeGroup: `hu-onlinefilmek-indavideo-${qualLabel}` }
              });
            }
          }
          return;
        }

        // 3. Check if OK.ru embed -> decode to direct MP4/HLS
        if (EP && hosterGate(EP) && regIs(EP, 'ok.ru') && (ePath.startsWith('/videoembed/') || ePath.startsWith('/video/'))) {
          const okStreams = await extractOkRuStreams(embedUrl, 'OnlineFilmek', meta);
          for (const os of okStreams) os.yearVerified = pageVerified;
          streams.push(...okStreams);
          return;
        }

        // 3b. Check if VOE embed -> decode direct HLS/MP4 on Self-Host
        if (EP && isVoeCandidateHost(EP)) {
          const voeStreams = await extractVoeDirectStreams(embedUrl, 'OnlineFilmek', postTitle || hu, 'onlinefilmek');
          for (const vs of voeStreams) vs.yearVerified = pageVerified;
          streams.push(...voeStreams);
          return;
        }

        // 4. Direct video file (.mp4, .m3u8) only — never return HTML iframe embeds that cause infinite buffering in Nuvio
        if (EP && /\.mp4$/i.test(EP.pathname) || EP && /\.m3u8$/i.test(EP.pathname)) {
          // Phase 11M: extension-derived kind only — never invented
          // 720p/height (mirror test-media-honesty direct passthrough).
          const kindLabel = /\.m3u8$/i.test(EP.pathname) ? 'HLS' : 'MP4';
          streams.push({
            name: `[HU] OnlineFilmek ${kindLabel}`,
            title: `${postTitle || hu}\n🇭🇺 OnlineFilmekIngyen • ${kindLabel} • 🔊 Nyelv ismeretlen`,
            url: embedUrl,
            quality: kindLabel,
            height: 0,
            heightSource: 'none',
            isHls: kindLabel === 'HLS',
            source: 'onlinefilmek',
            yearVerified: pageVerified
          });
        }
      }));

      if (streams.length > 0) break;
    } catch (e) {
      // Continue
    }
  }

  return streams;
}

module.exports = {
  scrapeOnlineFilmek
};
