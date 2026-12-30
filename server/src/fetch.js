const fetch = require('node-fetch');
const config = require('./config');

// node-fetch with a time limit. Without one, a server that accepts a request
// and never answers would leave the caller waiting for good, along with
// whatever queues behind it: downloads, scheduled checks, metadata lookups.
// The limit covers connecting and waiting for a reply, then starts again for
// reading the body. Pass `timeout` to override it.
module.exports = (url, options) => fetch(url, { timeout: config.HTTP_TIMEOUT_MS, ...options });
