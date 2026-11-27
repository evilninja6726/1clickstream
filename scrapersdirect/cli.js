#!/usr/bin/env node
'use strict';

/**
 * Standalone CLI Scraper Test Harness (`scrapersdirect/cli.js`) — DeepWiki Page 7 & 7.1
 * Allows developers to test and debug any individual provider in seconds from the terminal
 * without booting Stremio or running all 16 providers concurrently.
 *
 * Usage:
 *   node scrapersdirect/cli.js --provider vixsrc --tmdb 27205 --title "Inception" --year 2010
 *   node scrapersdirect/cli.js --provider hdrezka --title "Inception" --year 2010 --type movie
 */

require('dotenv').config();

const readline = require('readline');
const { loadProviderRegistry } = require('../addon');
const hdrezka = require('../providers/hdrezkas');

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    }
  }
  return out;
}

async function promptQuestion(rl, query, fallback = '') {
  return new Promise((resolve) => {
    rl.question(query, (ans) => resolve(ans.trim() || fallback));
  });
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const registry = loadProviderRegistry();
  const available = [...Object.keys(registry), 'hdrezka'];

  if (args.help || args.h) {
    console.log('1ClickStream Standalone Scraper Tester');
    console.log('Available providers:', available.join(', '));
    console.log(
      'Example: node scrapersdirect/cli.js --provider vixsrc --tmdb 27205 --imdb tt1375666 --title "Inception" --year 2010'
    );
    return;
  }

  let provider = (args.provider || '').toLowerCase();
  let title = args.title || '';
  let year = args.year || '';
  let type = args.type === 'series' || args.type === 'tv' ? 'series' : 'movie';
  let tmdbId = args.tmdb || '27205';
  let imdbId = args.imdb || 'tt1375666';
  let season = args.season ? Number(args.season) : 1;
  let episode = args.episode ? Number(args.episode) : 1;

  if (!provider) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });
    console.log('Available providers:', available.join(', '));
    provider = (await promptQuestion(rl, 'Provider [vixsrc]: ', 'vixsrc')).toLowerCase();
    title = await promptQuestion(rl, 'Title [Inception]: ', 'Inception');
    year = await promptQuestion(rl, 'Year [2010]: ', '2010');
    type = await promptQuestion(rl, 'Type (movie/series) [movie]: ', 'movie');
    tmdbId = await promptQuestion(rl, 'TMDB ID [27205]: ', '27205');
    imdbId = await promptQuestion(rl, 'IMDb ID [tt1375666]: ', 'tt1375666');
    rl.close();
  }

  const ctx = {
    type,
    expectedTmdbType: type === 'series' ? 'tv' : 'movie',
    tmdbId: String(tmdbId),
    imdbId: String(imdbId),
    title: title || 'Inception',
    originalTitle: title || 'Inception',
    year: String(year || '2010'),
    season: type === 'series' ? season : null,
    episode: type === 'series' ? episode : null,
    mediaInfo: { tmdbId: String(tmdbId), imdbId, title, year },
    userConfig: {}
  };

  console.log(`\n[CLI] Running standalone provider "${provider}" for "${ctx.title}" (${ctx.year})...`);
  const started = Date.now();

  let streams = [];
  if (provider === 'hdrezka') {
    streams = await hdrezka.getStreams(ctx);
  } else if (registry[provider]) {
    streams = await registry[provider].run(ctx);
  } else {
    console.error(`Unknown provider "${provider}". Choose one of: ${available.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[CLI] Completed in ${Date.now() - started}ms — Found ${streams.length} stream(s):`);
  console.log(JSON.stringify(streams, null, 2));
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('[CLI] Fatal error:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { parseCliArgs, runCli };
