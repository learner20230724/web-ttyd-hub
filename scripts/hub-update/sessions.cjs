'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { createHmac } = require('node:crypto');

// The request never leaves loopback. Mirror the short-lived cookie used by hub-local.
async function getSessions({ port, authFile, base = '' }) {
  const headers = {};
  if (authFile) {
    const { cookieKey } = JSON.parse(fs.readFileSync(authFile));
    if (typeof cookieKey !== 'string' || cookieKey.length < 16) throw Error('Missing local Hub identity');
    const expiry = String(Date.now() + 30000);
    headers.cookie = 'hub_windows_auth=' + expiry + '.' + createHmac('sha256', cookieKey).update(expiry).digest('hex');
  }
  return new Promise((resolve, reject) => {
    const req = http.get({ host:'127.0.0.1', port, path:base + '/api/sessions', headers,
      agent:false, signal:AbortSignal.timeout(10000) }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        if ((size += chunk.length) > 16 * 1024 * 1024) return res.destroy(Error('Local response too large'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const { sessions } = JSON.parse(Buffer.concat(chunks));
          if (res.statusCode !== 200 || !Array.isArray(sessions)) throw Error();
          resolve(sessions);
        } catch { reject(Error('Local Hub unavailable')); }
      });
    });
    req.on('error', reject);
  });
}
module.exports = { getSessions };
