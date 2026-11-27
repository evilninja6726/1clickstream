'use strict';

const rot13Cipher = require('rot13-cipher');
const { URL } = require('url');
const { isSafePublicUrl } = require('./httpClient');

function safeBase64Decode(input) {
  if (!input || typeof input !== 'string') return '';
  const cleaned = input.trim().replace(/\s+/g, '');
  return Buffer.from(cleaned, 'base64').toString('utf8');
}

/**
 * 5-Layer "Russian Nesting Doll" Redirect Decoder (DeepWiki Page 4.3):
 * 1. Base64 decode -> 2. Base64 decode -> 3. ROT13 cipher ->
 * 4. Base64 decode -> 5. JSON.parse(step4) & Base64 decode `json.o` -> True URL.
 * @param {string} encodedBlob
 * @returns {string|null}
 */
function decodeObfuscatedRedirect(encodedBlob) {
  if (!encodedBlob || typeof encodedBlob !== 'string') return null;
  try {
    const step1 = safeBase64Decode(encodedBlob);
    const step2 = safeBase64Decode(step1);
    const step3 = rot13Cipher(step2);
    const step4 = safeBase64Decode(step3);
    const parsed = JSON.parse(step4);
    if (parsed && typeof parsed.o === 'string') {
      const finalUrl = safeBase64Decode(parsed.o).trim();
      return isSafePublicUrl(finalUrl) ? finalUrl : null;
    }
    return null;
  } catch (_err) {
    return null;
  }
}

/**
 * Scans raw HTML from 4KHDHub / HDHub4u redirect pages for `'o','...'`, `s('o','...')`,
 * or split `ck('_wp_http_N','...')` tokens and decodes the hidden destination URL.
 * @param {string} html
 * @returns {string|null}
 */
function extractObfuscatedRedirectFromHtml(html) {
  if (!html || typeof html !== 'string') return null;

  // Pattern 1: s('o', '<blob>') or 'o':'<blob>'
  const directMatch =
    html.match(/s\(\s*['"]o['"]\s*,\s*['"]([A-Za-z0-9+/=]{20,})['"]/) ||
    html.match(/['"]o['"]\s*[,:]\s*['"]([A-Za-z0-9+/=]{20,})['"]/);
  if (directMatch && directMatch[1]) {
    const decoded = decodeObfuscatedRedirect(directMatch[1]);
    if (decoded) return decoded;
  }

  // Pattern 2: Concatenated ck('_wp_http_...', '<part>') chunks
  const ckRegex = /ck\(\s*['"]_wp_http[^'"]*['"]\s*,\s*['"]([^'"]+)['"]/g;
  const parts = [];
  let match;
  while ((match = ckRegex.exec(html)) !== null) {
    parts.push(match[1]);
  }
  if (parts.length > 0) {
    const combined = parts.join('');
    const decoded = decodeObfuscatedRedirect(combined);
    if (decoded) return decoded;
  }

  return null;
}

/**
 * Pure, deterministic unpacker for Dean Edwards `eval(function(p,a,c,k,e,d){...})`
 * scripts — ZERO `eval()`, ZERO `Function()`, ZERO `vm2` sandbox risk.
 * @param {string} script
 * @returns {string}
 */
function unpackDeanEdwards(script) {
  if (!script || typeof script !== 'string') return '';
  const packedRegex =
    /}\(\s*'((?:\\'|[^'])*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:\\'|[^'])*)'\.split\(\s*'\|'\s*\)/;
  const m = script.match(packedRegex);
  if (!m) return '';

  let payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  const radix = parseInt(m[2], 10);
  let count = parseInt(m[3], 10);
  const symtab = m[4].split('|');
  if (!radix || radix < 2 || radix > 62) return '';

  const alphabet =
    '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function encodeBase(num, base) {
    if (num === 0) return '0';
    let n = num;
    let out = '';
    while (n > 0) {
      out = alphabet[n % base] + out;
      n = Math.floor(n / base);
    }
    return out;
  }

  while (count--) {
    if (symtab[count]) {
      const token = encodeBase(count, radix);
      const wordRegex = new RegExp(`\\b${token}\\b`, 'g');
      payload = payload.replace(wordRegex, symtab[count]);
    }
  }
  return payload;
}

/**
 * Pure string-math deobfuscator for Kwik (`kwik.cx`) `(f, m, p)` cipher + packed player scripts.
 * Extracts playable `.m3u8` / `.mp4` URLs without executing untrusted JS.
 * @param {string} htmlOrJs
 * @returns {string[]}
 */
function unpackKwikScript(htmlOrJs) {
  if (!htmlOrJs || typeof htmlOrJs !== 'string') return [];
  const foundUrls = new Set();

  const collectM3u8 = (text) => {
    if (!text) return;
    const regex = /https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/gi;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const candidate = match[0].replace(/\\+/g, '');
      if (isSafePublicUrl(candidate)) {
        foundUrls.add(candidate);
      }
    }
  };

  collectM3u8(htmlOrJs);

  // Try standard Dean Edwards packed script first
  const unpacked = unpackDeanEdwards(htmlOrJs);
  if (unpacked) {
    collectM3u8(unpacked);
  }

  // Try Kwik custom base-conversion cipher: ("<encoded>", <u1>, "<charset>", <offset>, <base>, <u2>)
  const kwikMatch = htmlOrJs.match(
    /\(\s*"([^"]+)"\s*,\s*(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/
  );
  if (kwikMatch) {
    const [, encoded, , charset, offsetStr, baseStr] = kwikMatch;
    const offset = parseInt(offsetStr, 10);
    const base = parseInt(baseStr, 10);
    const delim = charset[base];
    if (delim && base > 1 && base < charset.length) {
      const segments = encoded.split(delim);
      let decoded = '';
      for (const seg of segments) {
        if (!seg) continue;
        let s = seg;
        for (let idx = 0; idx < charset.length; idx++) {
          s = s.split(charset[idx]).join(String(idx));
        }
        const charCode = parseInt(s, base) - offset;
        if (charCode > 0 && charCode < 65535) {
          decoded += String.fromCharCode(charCode);
        }
      }
      collectM3u8(decoded);
      const nestedUnpacked = unpackDeanEdwards(decoded);
      if (nestedUnpacked) collectM3u8(nestedUnpacked);
    }
  }

  return Array.from(foundUrls);
}

/**
 * Parses an HLS Master Playlist (`#EXT-X-STREAM-INF`) into individual resolution
 * stream descriptors sorted highest resolution first (DeepWiki Page 4.5).
 * @param {string} m3u8Text
 * @param {string} masterUrl
 * @returns {Array<{ url: string, quality: string, height: number, bandwidth: number, codecs: string }>}
 */
function parseMasterM3U8(m3u8Text, masterUrl) {
  if (!m3u8Text || typeof m3u8Text !== 'string') return [];
  const lines = m3u8Text.split(/\r?\n/).map((l) => l.trim());
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = attrs.match(/BANDWIDTH=(\d+)/i);
    const codecsMatch = attrs.match(/CODECS="([^"]+)"/i);
    const nameMatch = attrs.match(/NAME="([^"]+)"/i);

    let nextUrlLine = '';
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] && !lines[j].startsWith('#')) {
        nextUrlLine = lines[j];
        i = j;
        break;
      }
    }
    if (!nextUrlLine) continue;

    let resolvedUrl = nextUrlLine;
    try {
      resolvedUrl = new URL(nextUrlLine, masterUrl).toString();
    } catch (_err) {
      continue;
    }
    if (!isSafePublicUrl(resolvedUrl)) continue;

    const height = resMatch ? parseInt(resMatch[2], 10) : 0;
    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    let quality = 'Auto';
    if (height >= 2160) quality = '2160p';
    else if (height >= 1440) quality = '1440p';
    else if (height >= 1080) quality = '1080p';
    else if (height >= 720) quality = '720p';
    else if (height >= 480) quality = '480p';
    else if (height >= 360) quality = '360p';
    else if (nameMatch && nameMatch[1]) quality = nameMatch[1];

    variants.push({
      url: resolvedUrl,
      quality,
      height,
      bandwidth,
      codecs: codecsMatch ? codecsMatch[1] : ''
    });
  }

  variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return variants;
}

/**
 * Extracts normalized video, HDR/color, audio, and bit-depth codec tags from release titles
 * (DeepWiki Page 4.1 `extractCodecDetails`).
 * @param {string} releaseText
 * @returns {string[]}
 */
function extractCodecDetails(releaseText) {
  if (!releaseText || typeof releaseText !== 'string') return [];
  const t = releaseText;
  const codecs = [];

  // Color / Dynamic Range
  if (/\b(?:dovi|dolby[\s._-]*vision|dv)\b/i.test(t)) codecs.push('DV');
  if (/\bhdr10\+|hdr10plus\b/i.test(t)) codecs.push('HDR10+');
  else if (/\bhdr(?:10)?\b/i.test(t)) codecs.push('HDR');
  else if (/\bsdr\b/i.test(t)) codecs.push('SDR');

  // Video Codec
  if (/\bav1\b/i.test(t)) codecs.push('AV1');
  else if (/\b(?:hevc|x265|h[\s._-]?265)\b/i.test(t)) codecs.push('H.265');
  else if (/\b(?:avc|x264|h[\s._-]?264)\b/i.test(t)) codecs.push('H.264');

  // Audio Codec
  if (/\batmos\b/i.test(t)) codecs.push('Atmos');
  if (/\btruehd\b/i.test(t)) codecs.push('TrueHD');
  if (/\bdts[\s._-]*hd[\s._-]*ma\b/i.test(t)) codecs.push('DTS-HD MA');
  else if (/\bdts[\s._-]*hd\b/i.test(t)) codecs.push('DTS-HD');
  else if (/\bdts\b/i.test(t)) codecs.push('DTS');
  if (/\b(?:eac3|ddp|dd\+|e-ac-3)\b/i.test(t)) codecs.push('EAC3');
  else if (/\b(?:ac3|dd5\.?1)\b/i.test(t)) codecs.push('AC3');
  if (/\baac\b/i.test(t)) codecs.push('AAC');
  if (/\bopus\b/i.test(t)) codecs.push('Opus');
  if (/\bmp3\b/i.test(t)) codecs.push('MP3');

  // Bit Depth
  if (/\b10[\s._-]*bit\b/i.test(t)) codecs.push('10-bit');
  else if (/\b8[\s._-]*bit\b/i.test(t)) codecs.push('8-bit');

  return codecs;
}

/**
 * Parses human-readable file sizes (`"14.2 GB"`, `"850 MB"`) into integer byte counts.
 * @param {string|number} sizeInput
 * @returns {number}
 */
function parseSizeToBytes(sizeInput) {
  if (typeof sizeInput === 'number' && Number.isFinite(sizeInput)) {
    return sizeInput;
  }
  if (!sizeInput || typeof sizeInput !== 'string') return 0;
  const m = sizeInput.match(/([\d.]+)\s*(tb|gb|gib|mb|mib|kb|kib|b)\b/i);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = m[2].toLowerCase();
  if (unit === 'tb') return Math.round(val * 1024 ** 4);
  if (unit === 'gb' || unit === 'gib') return Math.round(val * 1024 ** 3);
  if (unit === 'mb' || unit === 'mib') return Math.round(val * 1024 ** 2);
  if (unit === 'kb' || unit === 'kib') return Math.round(val * 1024);
  return Math.round(val);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function detectQualityLabel(text) {
  const s = String(text || '').toLowerCase().trim();
  if (/\borg\b|original/i.test(s)) return 'ORG';
  if (/\b(?:2160p?|4k|uhd)\b/i.test(s)) return '2160p';
  if (/\b(?:1440p?|2k)\b/i.test(s)) return '1440p';
  if (/\b(?:1080p?|fhd)\b|full[\s._-]*hd/i.test(s)) return '1080p';
  if (/\b(?:720p?|hd)\b/i.test(s)) return '720p';
  if (/\b(?:480p?|sd)\b/i.test(s)) return '480p';
  if (/\b360p?\b/i.test(s)) return '360p';
  if (/camrip|hdcam|\bcam\b/i.test(s)) return 'CAM';
  return 'Auto';
}

module.exports = {
  safeBase64Decode,
  decodeObfuscatedRedirect,
  extractObfuscatedRedirectFromHtml,
  unpackDeanEdwards,
  unpackKwikScript,
  parseMasterM3U8,
  extractCodecDetails,
  parseSizeToBytes,
  formatBytes,
  detectQualityLabel
};
