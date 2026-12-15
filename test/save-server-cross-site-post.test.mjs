/**
 * Security properties for the optional screen save server.
 * These tests fail while an untrusted page can overwrite allowlisted screen files.
 *
 * Run: node --test test/save-server-cross-site-post.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { firefox } from 'playwright';
import { SAVABLE_SCREEN_FILENAMES } from '../screen-paths.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const originals = new Map(
  SAVABLE_SCREEN_FILENAMES.map((name) => [name, fs.readFileSync(path.join(root, name))])
);

function restoreScreens() {
  for (const [name, bytes] of originals) {
    fs.writeFileSync(path.join(root, name), bytes);
  }
}

function assertUnchanged(name) {
  const current = fs.readFileSync(path.join(root, name));
  const expected = originals.get(name);
  if (Buffer.compare(current, expected) !== 0) {
    throw new Error(
      `${name} changed (${expected.length} bytes -> ${current.length} bytes) after a cross-origin POST`
    );
  }
}

function postRaw(fileName, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 5001,
        path: `/save_settings?file=${encodeURIComponent(fileName)}`,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

let saveServer;
let serverLog = '';

test.before(async () => {
  restoreScreens();
  saveServer = spawn(process.execPath, ['save-server.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  saveServer.stdout.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  saveServer.stderr.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  const started = Date.now();
  while (!serverLog.includes('[save-server]')) {
    if (saveServer.exitCode != null) throw new Error(serverLog);
    if (Date.now() - started > 8000) throw new Error(`save server did not start\n${serverLog}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

test.after(() => {
  restoreScreens();
  saveServer?.kill('SIGTERM');
});

test('a public website cannot replace allowlisted screen files', async () => {
  const browser = await firefox.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    const posted = await page.evaluate(async (names) => {
      const results = [];
      for (const name of names) {
        const body = JSON.stringify({
          page: 'CLOCK_SETTINGS',
          widgets: [{ type: 'header', text: `planted-by-page:${name}` }]
        });
        const response = await fetch(`http://127.0.0.1:5001/save_settings?file=${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body
        });
        results.push({ name, status: response.status, text: await response.text() });
      }
      return results;
    }, [...SAVABLE_SCREEN_FILENAMES]);

    assert.equal(posted.length, SAVABLE_SCREEN_FILENAMES.length);
    for (const name of SAVABLE_SCREEN_FILENAMES) assertUnchanged(name);
  } finally {
    await browser.close();
    restoreScreens();
  }
});

test('an oversized cross-origin body does not replace a screen file or stop the server', async () => {
  const target = 'clock_setup.json';
  const oversized = Buffer.alloc(2 * 1024 * 1024, 0x41);
  await postRaw(
    target,
    { Origin: 'https://example.com', 'Content-Type': 'text/plain;charset=UTF-8' },
    oversized
  );
  assertUnchanged(target);

  const followUp = await postRaw(
    target,
    { Origin: 'https://example.com', 'Content-Type': 'text/plain;charset=UTF-8' },
    '{"page":"CLOCK_SETTINGS","widgets":[]}'
  );
  assert.equal(saveServer.exitCode, null);
  assert.ok(followUp.status);
  assertUnchanged(target);
  restoreScreens();
});
