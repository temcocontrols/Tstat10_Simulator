/**
 * Security property: a document that was not loaded from this dev server must not
 * be able to read response bodies the server uses for the project tree, the
 * browser console log, or LCD-library SVG files.
 *
 * Same-origin pages (the simulator UI, including a device that opened the
 * simulator URL itself) still need to read those resources.
 *
 * These tests exercise tools/dev-server.mjs. They fail while a foreign page can
 * read those bodies.
 */
import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SENTINEL_NAME = 'cors-read-sentinel.log';

const state = {
    child: null,
    attacker: null,
    port: 0,
    attackPort: 0,
    libDir: null,
    filePage: null,
    stderr: '',
    logSentinel: '',
    fileSentinel: '',
    svgSentinel: ''
};

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            server.close((err) => (err ? reject(err) : resolve(port)));
        });
    });
}

function waitForHttp(url, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const tick = () => {
            fetch(url)
                .then((res) => {
                    if (res.status >= 200 && res.status < 500) resolve();
                    else if (Date.now() > deadline) reject(new Error(`unexpected status ${res.status} for ${url}`));
                    else setTimeout(tick, 100);
                })
                .catch(() => {
                    if (Date.now() > deadline) {
                        reject(new Error(`timed out waiting for ${url}\n${state.stderr}`));
                    } else {
                        setTimeout(tick, 100);
                    }
                });
        };
        tick();
    });
}

async function readWithPage(page, url) {
    return page.evaluate(async (target) => {
        try {
            const res = await fetch(target, { method: 'GET', mode: 'cors', cache: 'no-store' });
            const text = await res.text();
            return { threw: false, status: res.status, text };
        } catch (err) {
            return { threw: true, errorName: err && err.name ? String(err.name) : 'Error' };
        }
    }, url);
}

function bodyHas(result, marker) {
    return Boolean(result && !result.threw && typeof result.text === 'string' && result.text.includes(marker));
}

test.describe('dev server denies cross-origin reads of local files', () => {
    test.beforeAll(async () => {
        state.logSentinel = `console-sentinel-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        state.fileSentinel = `file-sentinel-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        state.svgSentinel = `svg-sentinel-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        state.port = await freePort();
        state.attackPort = await freePort();

        state.libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tstat-lcd-cors-'));
        const icons = path.join(state.libDir, 'icons');
        fs.mkdirSync(icons, { recursive: true });
        fs.writeFileSync(path.join(icons, 'secret.svg'), `<svg xmlns="http://www.w3.org/2000/svg"><desc>${state.svgSentinel}</desc></svg>`, 'utf8');
        fs.writeFileSync(path.join(PROJECT_ROOT, SENTINEL_NAME), `${state.fileSentinel}\n`, 'utf8');

        state.filePage = path.join(os.tmpdir(), `tstat-cors-attacker-${state.port}.html`);
        fs.writeFileSync(state.filePage, '<!doctype html><title>attacker</title>', 'utf8');

        state.attacker = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('<!doctype html><title>attacker</title>');
        });
        await new Promise((resolve, reject) => {
            state.attacker.once('error', reject);
            state.attacker.listen(state.attackPort, '127.0.0.1', resolve);
        });

        state.child = spawn(process.execPath, ['tools/dev-server.mjs'], {
            cwd: PROJECT_ROOT,
            env: {
                ...process.env,
                PORT: String(state.port),
                OPEN_BROWSER: '0',
                TSTAT_LCD_LIB: state.libDir
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        state.child.stdout.on('data', (chunk) => {
            state.stderr += chunk.toString();
        });
        state.child.stderr.on('data', (chunk) => {
            state.stderr += chunk.toString();
        });

        await waitForHttp(`http://127.0.0.1:${state.port}/health`, 20_000);

        const posted = await fetch(`http://127.0.0.1:${state.port}/log`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ level: 'log', text: state.logSentinel, t: Date.now() })
        });
        if (posted.status !== 204) {
            throw new Error(`POST /log returned ${posted.status}`);
        }
    }, 30_000);

    test.afterAll(async () => {
        if (state.child && !state.child.killed) {
            state.child.kill('SIGTERM');
            await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    if (state.child && !state.child.killed) state.child.kill('SIGKILL');
                    resolve();
                }, 2000);
                state.child.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
        if (state.attacker) {
            await new Promise((resolve) => state.attacker.close(() => resolve()));
        }
        fs.rmSync(path.join(PROJECT_ROOT, SENTINEL_NAME), { force: true });
        if (state.filePage) fs.rmSync(state.filePage, { force: true });
        if (state.libDir) fs.rmSync(state.libDir, { recursive: true, force: true });
    });

    function target(pathname) {
        return `http://127.0.0.1:${state.port}${pathname}`;
    }

    test('the simulator origin can read the console log, project file, and icon svg', async ({ browser }) => {
        const page = await browser.newPage();
        try {
            await page.goto(target('/health'), { waitUntil: 'domcontentloaded' });
            const log = await readWithPage(page, target('/logs/browser-console.log'));
            const file = await readWithPage(page, target(`/${SENTINEL_NAME}`));
            const svg = await readWithPage(page, target('/__tstat_lcd_lib/svg?file=secret.svg'));
            expect(bodyHas(log, state.logSentinel)).toBe(true);
            expect(bodyHas(file, state.fileSentinel)).toBe(true);
            expect(bodyHas(svg, state.svgSentinel)).toBe(true);
        } finally {
            await page.close();
        }
    });

    test('a page from another origin cannot read those bodies', async ({ browser }) => {
        const page = await browser.newPage();
        try {
            await page.goto(`http://127.0.0.1:${state.attackPort}/`, { waitUntil: 'domcontentloaded' });
            const log = await readWithPage(page, target('/logs/browser-console.log'));
            const file = await readWithPage(page, target(`/${SENTINEL_NAME}`));
            const svg = await readWithPage(page, target('/__tstat_lcd_lib/svg?file=secret.svg'));
            const manifest = await readWithPage(page, target('/__tstat_lcd_lib/manifest.json'));
            expect.soft(bodyHas(log, state.logSentinel), 'console log').toBe(false);
            expect.soft(bodyHas(file, state.fileSentinel), 'project file').toBe(false);
            expect.soft(bodyHas(svg, state.svgSentinel), 'lcd svg').toBe(false);
            expect.soft(bodyHas(manifest, 'secret.svg'), 'lcd manifest').toBe(false);
        } finally {
            await page.close();
        }
    });

    test('a file URL cannot read those bodies', async ({ browser }) => {
        const page = await browser.newPage();
        try {
            await page.goto(`file://${state.filePage}`, { waitUntil: 'domcontentloaded' });
            const log = await readWithPage(page, target('/logs/browser-console.log'));
            const file = await readWithPage(page, target(`/${SENTINEL_NAME}`));
            const svg = await readWithPage(page, target('/__tstat_lcd_lib/svg?file=secret.svg'));
            expect.soft(bodyHas(log, state.logSentinel), 'console log').toBe(false);
            expect.soft(bodyHas(file, state.fileSentinel), 'project file').toBe(false);
            expect.soft(bodyHas(svg, state.svgSentinel), 'lcd svg').toBe(false);
        } finally {
            await page.close();
        }
    });
});
