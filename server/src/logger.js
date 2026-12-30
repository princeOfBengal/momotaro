const util = require('util');
const config = require('./config');

const MAX_ENTRIES = 2000;
const buffer = [];

const LEVELS = ['debug', 'info', 'warn', 'error'];
const levelIsValid = LEVELS.includes(config.LOG_LEVEL);
const threshold = LEVELS.indexOf(levelIsValid ? config.LOG_LEVEL : 'info');

function isEnabled(level) {
  return LEVELS.indexOf(level) >= threshold;
}

function formatArgs(args) {
  return args
    .map(a => (typeof a === 'string' ? a : util.inspect(a, { depth: 3, colors: false, breakLength: 120 })))
    .join(' ');
}

function record(level, args) {
  const message = formatArgs(args);
  buffer.push({ ts: new Date().toISOString(), level, message });
  if (buffer.length > MAX_ENTRIES) buffer.splice(0, buffer.length - MAX_ENTRIES);
}

const original = {
  log:   console.log.bind(console),
  info:  console.info.bind(console),
  warn:  console.warn.bind(console),
  error: console.error.bind(console),
};

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  const intercept = (level, write) => (...args) => {
    if (!isEnabled(level)) return;
    record(level, args);
    write(...args);
  };
  console.log   = intercept('info',  original.log);
  console.info  = intercept('info',  original.info);
  console.warn  = intercept('warn',  original.warn);
  console.error = intercept('error', original.error);
  if (!levelIsValid) {
    console.warn(`[Server] Unknown LOG_LEVEL "${config.LOG_LEVEL}", using "info". Valid levels: ${LEVELS.join(', ')}`);
  }
}

// Troubleshooting detail, only logged when LOG_LEVEL=debug.
function debug(...args) {
  if (!isEnabled('debug')) return;
  record('debug', args);
  original.log(...args);
}

function getEntries() {
  return buffer.slice();
}

function formatAsText(entries) {
  return entries
    .map(e => `[${e.ts}] [${e.level.toUpperCase()}] ${e.message}`)
    .join('\n');
}

module.exports = { install, debug, getEntries, formatAsText, MAX_ENTRIES };
