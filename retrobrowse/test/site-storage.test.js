const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');
const test = require('node:test');
const { siteStorage } = require('../site-storage');

test('a missing cookie in an older context does not delete a renewed shared cookie', (t) => {
  const dataDir = mkdtempSync(join(homedir(), '.retrobrowse-storage-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const open = siteStorage(dataDir);
  const state = (...cookies) => ({ cookies, origins: [] });
  const cookie = { name: 'login', value: 'old', domain: 'example.test', path: '/', expires: Date.now() / 1000 + 600 };
  const sessionCookie = { ...cookie, name: 'session', expires: -1 };
  open().save(state(cookie, sessionCookie));

  const older = open();
  const renewal = open();
  const renewed = { ...cookie, expires: cookie.expires + 600 };
  const newSession = { ...sessionCookie, value: 'new' };
  renewal.save(state(renewed, newSession));
  older.save(state());

  assert.deepEqual(siteStorage(dataDir)().initial, state(renewed, newSession));
  renewal.save(state());
  assert.deepEqual(siteStorage(dataDir)().initial, state());
});
