'use strict';
// Vote counting server. No dependencies: run with `node server.js`.
// The code is organised in lib/: see docs/ARCHITECTURE.md.
const os = require('os');
const { loadConfig } = require('./lib/config');
const { Store } = require('./lib/store');
const { createApi } = require('./lib/api');
const { createHandler, createListener } = require('./lib/http');
const audit = require('./lib/audit');

const config = loadConfig();

let store;
try {
  store = new Store(config.dataDir).load();
} catch (e) {
  console.error(`\nThe app cannot start.\n  ${e.message}\n`);
  process.exit(1);
}

const check = audit.verify(store.db.log);
if (!check.ok) console.error(`\nWARNING: the saved history was altered near line ${check.brokenAt + 1}. See the history tab.\n`);

const api = createApi({ store, config });
const { server, secure, scheme } = createListener(createHandler({ api, config }), config);

// A bug in one request must not stop the count for every other device. Each change
// is saved all at once, so the saved data stays consistent.
process.on('uncaughtException', (e) => console.error('Unexpected error:', e));
process.on('unhandledRejection', (e) => console.error('Unexpected error:', e));

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `\nPort ${config.port} is already in use. Is the app already running?\n` : e);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}

server.listen(config.port, '0.0.0.0', () => {
  console.log(`\nVote counting app is running${secure ? ' (HTTPS)' : ''}.\n  This computer:  ${scheme}://localhost:${config.port}`);
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|virbr)/.test(name)) continue;
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  Other computers: ${scheme}://${a.address}:${config.port}`);
    }
  }
  if (!secure) console.log('\n  For HTTPS, run ./make-cert.sh then start again.');
  if (!api.isSetup()) console.log(`\n  First setup from another device needs this key: ${api.setupKey}`);
  console.log('\n  Counting teams: /team   Supervisor: /admin   Public results: /\n');
});
