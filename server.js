const path = require('path');
const { createServer } = require('./online-server/server.js');

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '0.0.0.0';
const dataFile = process.env.DATA_FILE || path.join(__dirname, 'online-server', 'data.json');
const server = createServer({ dataFile });

server.listen(port, host, () => {
  console.log('[online] listening on http://' + host + ':' + port);
});

const stop = () => {
  try { server.store.saveNow(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
