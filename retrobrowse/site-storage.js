const { randomBytes } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const cookieKey = ({ name, domain, path, partitionKey }) => JSON.stringify([name, domain, path, partitionKey]);

function flatten({ cookies, origins }) {
  const values = new Map(cookies.map((cookie) => [cookieKey(cookie), cookie]));
  for (const { origin, localStorage } of origins) {
    for (const item of localStorage) values.set(JSON.stringify([origin, item.name]), { origin, item });
  }
  return values;
}

function expand(values) {
  const cookies = [], origins = new Map();
  for (const value of values.values()) {
    if (!value.item) {
      if (value.expires === -1 || value.expires > Date.now() / 1000) cookies.push(value);
      continue;
    }
    if (!origins.has(value.origin)) origins.set(value.origin, []);
    origins.get(value.origin).push(value.item);
  }
  return { cookies, origins: [...origins].map(([origin, localStorage]) => ({ origin, localStorage })) };
}

function siteStorage(dataDir) {
  const filename = join(dataDir, 'site-storage.json');
  let saved = new Map();
  try {
    saved = flatten(JSON.parse(readFileSync(filename, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot read RetroBrowse site storage', { cause: error });
  }
  return () => {
    const initial = expand(saved);
    let previous = flatten(initial);
    return {
      initial,
      save(state) {
        const current = flatten(state);
        const merged = new Map(saved);
        let changed = false;
        for (const [key, value] of previous) {
          if (current.has(key)) continue;
          const shared = saved.get(key);
          if (!value.item && (shared?.value !== value.value || shared?.expires !== value.expires)) continue;
          changed = merged.delete(key) || changed;
        }
        for (const [key, value] of current) {
          if (JSON.stringify(previous.get(key)) !== JSON.stringify(value)) {
            merged.set(key, value);
            changed = true;
          }
        }
        if (changed) {
          mkdirSync(dataDir, { recursive: true, mode: 0o700 });
          const temporary = filename + '.' + randomBytes(8).toString('hex');
          writeFileSync(temporary, JSON.stringify(expand(merged)), { mode: 0o600, flag: 'wx' });
          try {
            renameSync(temporary, filename);
          } catch (error) {
            unlinkSync(temporary);
            throw error;
          }
          saved = merged;
        }
        previous = current;
      },
    };
  };
}

module.exports = { siteStorage };
