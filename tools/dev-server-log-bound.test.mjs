/**
 * Security property for POST /log on the simulator dev server.
 *
 * An anonymous client (no shared secret, arbitrary Origin) must not be able to
 * append a volume of log data that tracks the volume it submits. A later wave
 * of small posts, each under a few kilobytes, must leave the on-disk log well
 * below the bytes submitted in that wave — either because the server stops
 * accepting them or because it stops growing the file.
 *
 * Fails while anonymous posts are appended without a ceiling. Passes once that
 * stops, including when the client is refused, the socket is closed, or further
 * posts no longer enlarge logs/browser-console.log.
 *
 * Run: node --test tools/dev-server-log-bound.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOG_FILE } from './log-sink.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Small enough to pass a tight per-request ceiling; many of them still add up. */
const text = 'A'.repeat(6000);
const body = JSON.stringify({ level: 'log', text, t: 0 });
const bodyBytes = Buffer.byteLength(body);

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
/** @type {number} */
let port = 0;
/** @type {{ existed: boolean, size: number }} */
let logSnap = { existed: false, size: 0 };

function logSize() {
    try {
        return fs.statSync(LOG_FILE).size;
    } catch (err) {
        if (err && err.code === 'ENOENT') return 0;
        throw err;
    }
}

function restoreLog() {
    if (!logSnap.existed) {
        try {
            fs.unlinkSync(LOG_FILE);
        } catch (err) {
            if (!err || err.code !== 'ENOENT') throw err;
        }
        return;
    }
    if (fs.existsSync(LOG_FILE)) fs.truncateSync(LOG_FILE, logSnap.size);
}

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const n = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(() => resolve(n));
        });
    });
}

/**
 * @param {string} host
 * @param {string} payload
 */
function postLog(host, payload) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host,
                port,
                path: '/log',
                method: 'POST',
                agent,
                headers: {
                    'Content-Type': 'text/plain;charset=UTF-8',
                    Origin: 'https://not-the-simulator.example',
                    'Content-Length': Buffer.byteLength(payload)
                }
            },
            (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode ?? 0));
            }
        );
        req.on('error', reject);
        req.end(payload);
    });
}

/**
 * @param {string} host
 * @param {number} count
 */
async function postMany(host, count) {
    for (let i = 0; i < count; i++) {
        try {
            await postLog(host, body);
        } catch {
            /* reset or refusal still counts if bytes hit the log first */
        }
    }
}

/**
 * @param {string} host
 * @param {number} count
 */
async function growthAfter(host, count) {
    const before = logSize();
    await postMany(host, count);
    return { growth: logSize() - before, submitted: bodyBytes * count };
}

function nonLoopbackIpv4() {
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
        for (const entry of entries || []) {
            if (entry.family !== 'IPv4' || entry.internal) continue;
            return entry.address;
        }
    }
    return null;
}

async function waitForHealth() {
    const deadline = Date.now() + 10_000;
    let last = '';
    while (Date.now() < deadline) {
        try {
            const code = await new Promise((resolve, reject) => {
                const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode ?? 0));
                });
                req.on('error', reject);
            });
            if (code === 200) return;
            last = `status ${code}`;
        } catch (err) {
            last = err instanceof Error ? err.message : String(err);
        }
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`dev server did not become healthy (${last})`);
}

describe('dev server anonymous log uploads', { concurrency: false, timeout: 180_000 }, () => {
    before(async () => {
        logSnap = { existed: fs.existsSync(LOG_FILE), size: logSize() };
        port = await freePort();
        const env = { ...process.env, PORT: String(port), OPEN_BROWSER: '0' };
        delete env.HOST;
        child = spawn(process.execPath, ['tools/dev-server.mjs'], {
            cwd: ROOT,
            env,
            stdio: ['ignore', 'ignore', 'pipe']
        });
        child.stderr?.resume();
        await waitForHealth();
    });

    after(() => {
        agent.destroy();
        if (child && !child.killed) child.kill('SIGTERM');
        restoreLog();
    });

    it('does not let an anonymous loopback client append a multi-megabyte log wave', { timeout: 180_000 }, async () => {
        // Warm the file with a shorter wave so a modest ceiling can already be reached.
        await growthAfter('127.0.0.1', 400);
        const wave = await growthAfter('127.0.0.1', 2000);
        assert.ok(
            wave.growth * 2 < wave.submitted,
            `anonymous POST /log appended ${wave.growth} bytes from a ${wave.submitted}-byte wave`
        );
    });

    it('does not let an anonymous non-loopback client keep appending the same way', { timeout: 180_000 }, async () => {
        const host = nonLoopbackIpv4();
        assert.ok(host, 'expected a non-loopback IPv4 address to reach the default bind');
        let reachable = true;
        try {
            await postLog(host, body);
        } catch (err) {
            const code = err && err.code;
            if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
                reachable = false;
            } else {
                throw err;
            }
        }
        if (!reachable) return;

        await growthAfter(host, 400);
        const wave = await growthAfter(host, 2000);
        assert.ok(
            wave.growth * 2 < wave.submitted,
            `anonymous POST /log via ${host} appended ${wave.growth} bytes from a ${wave.submitted}-byte wave`
        );
    });
});
