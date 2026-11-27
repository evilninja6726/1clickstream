'use strict';

const { scrapeNexDriveSite } = require('./rogmovies');

/**
 * VegaMovies Hollywood & Dual-Audio (Hindi + English) Direct Cloud Provider (`vegamovies.lease/search.php`).
 */
async function getStreams(ctx) {
  return scrapeNexDriveSite('vegamovies', 'VegaMovies', ctx);
}

module.exports = { getStreams };
