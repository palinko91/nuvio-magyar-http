'use strict';
/**
 * Phase 11 discovery engine — MANUAL research tooling only.
 * Deliberately NOT required by server.js/addon.js/scrapers: production
 * catalog/stream paths never import this directory.
 */
module.exports = {
  canonical: require('./canonical'),
  hosterRegistry: require('./hosterRegistry'),
  siteRegistry: require('./siteRegistry'),
  media: require('./media'),
  analyze: require('./analyze'),
  linkScore: require('./linkScore'),
  player: require('./player'),
  score: require('./score'),
  journal: require('./journal'),
  crawler: require('./crawler'),
  report: require('./report'),
};
