/**
 * Security property: a request target or Host header that the URL parser
 * rejects must not stop the process, and must not write a file.
 * These tests exercise tools/dev-server.mjs and save-server.mjs.
 * They fail while an invalid target is thrown out of the request handler.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAVE_FILE = path.join(ROOT, 'main_display.json');

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close((err) => (err ? reject(err) : resolve(port)));
        });
    });
}

function onceExit(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
    });
}

function httpExchange(port, payload, timeoutMs = 2000) {
    return new Promise((resolve) => {
        const chunks = [];
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const socket = net.connect({ host: '127.0.0.1', port });
        const timer = setTimeout(() => {
            socket.destroy();
            finish({
                timedOut: true,
                error: null,
                raw: Buffer.concat(chunks).toString('utf8')
            });
        }, timeoutMs);
        socket.on('connect', () => {
            socket.write(payload);
        });
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', (err) => {
            finish({
                timedOut: false,
                error: err.code || err.message,
                raw: Buffer.concat(chunks).toString('utf8')
            });
        });
        socket.on('close', () => {
            finish({
                timedOut: false,
                error: null,
                raw: Buffer.concat(chunks).toString('utf8')
            });
        });
    });
}

function statusCode(raw) {
    const match = /^HTTP\/1\.[01] (\d{3})\b/.exec(raw);
    return match ? Number(match[1]) : null;
}

function originRequest(method, target, headers = '') {
    return `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${headers}\r\n`;
}

async function stopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const exited = await Promise.race([
        onceExit(child),
        new Promise((resolve) => setTimeout(() => resolve(null), 1000))
    ]);
    if (!exited && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await onceExit(child);
    }
}

function startProcess(script, env) {
    let log = '';
    const child = spawn(process.execPath, [script], {
        cwd: ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', (chunk) => {
        log += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
        log += chunk.toString();
    });
    return {
        child,
        log() {
            return log;
        }
    };
}

async function startDevServer() {
    const port = await freePort();
    const env = { ...process.env, PORT: String(port), OPEN_BROWSER: '0' };
    delete env.HOST;
    const started = startProcess(path.join(ROOT, 'tools', 'dev-server.mjs'), env);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if (started.child.exitCode !== null) {
            throw new Error(`dev server exited during startup\n${started.log()}`);
        }
        const health = await httpExchange(
            port,
            originRequest('GET', '/health'),
            500
        );
        if (statusCode(health.raw) === 200) {
            return { ...started, port };
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await stopChild(started.child);
    throw new Error(`dev server did not answer /health\n${started.log()}`);
}

async function assertDevServerStillServes(server, label) {
    assert.equal(
        server.child.exitCode,
        null,
        `${label}: dev server process exited\n${server.log()}`
    );
    const health = await httpExchange(server.port, originRequest('GET', '/health'));
    assert.equal(
        server.child.exitCode,
        null,
        `${label}: dev server process exited after a later request\n${server.log()}`
    );
    assert.equal(
        statusCode(health.raw),
        200,
        `${label}: dev server stopped serving a well-formed request ` +
            `(error=${health.error || 'none'} timedOut=${health.timedOut})\n${server.log()}`
    );
}

const DEV_SERVER_TARGETS = [
    {
        label: 'absolute-form port above 65535',
        raw: originRequest('GET', 'http://127.0.0.1:99999/health')
    },
    {
        label: 'absolute-form port 65536',
        raw: originRequest('GET', 'http://127.0.0.1:65536/')
    },
    {
        label: 'IPv6 absolute-form port above 65535',
        raw: originRequest('GET', 'http://[::1]:99999/')
    },
    {
        label: 'absolute-form negative port',
        raw: originRequest('GET', 'http://127.0.0.1:-1/')
    },
    {
        label: 'POST absolute-form port above 65535',
        raw: originRequest(
            'POST',
            'http://127.0.0.1:99999/log',
            'Content-Length: 0\r\n'
        )
    },
    {
        label: 'HEAD absolute-form port above 65535',
        raw: originRequest('HEAD', 'http://example.com:99999/Tstat10.html')
    }
];

for (const attack of DEV_SERVER_TARGETS) {
    test(`dev server keeps serving after ${attack.label}`, async () => {
        const server = await startDevServer();
        try {
            await httpExchange(server.port, attack.raw);
            await assertDevServerStillServes(server, attack.label);
        } finally {
            await stopChild(server.child);
        }
    });
}

async function startSaveServer() {
    const started = startProcess(path.join(ROOT, 'save-server.mjs'), { ...process.env });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if (started.child.exitCode !== null) {
            throw new Error(`save server exited during startup\n${started.log()}`);
        }
        const probe = await httpExchange(
            5001,
            'OPTIONS /save_settings HTTP/1.1\r\nHost: 127.0.0.1:5001\r\nConnection: close\r\n\r\n',
            500
        );
        if (statusCode(probe.raw) !== null) return started;
        await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await stopChild(started.child);
    throw new Error(`save server did not answer\n${started.log()}`);
}

function saveRequest(host) {
    const body = '{"replaced":true}';
    return (
        'POST /save_settings?file=main_display.json HTTP/1.1\r\n' +
        `Host: ${host}\r\n` +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n' +
        '\r\n' +
        body
    );
}

const SAVE_SERVER_HOSTS = [
    { label: 'Host port above 65535', host: '127.0.0.1:99999' },
    { label: 'Host port 65536', host: '127.0.0.1:65536' },
    { label: 'IPv6 Host port above 65535', host: '[::1]:99999' }
];

describe('save server', { concurrency: 1 }, () => {
for (const attack of SAVE_SERVER_HOSTS) {
    test(`save server keeps serving and does not write after ${attack.label}`, async () => {
        const before = fs.readFileSync(SAVE_FILE);
        const server = await startSaveServer();
        try {
            await httpExchange(5001, saveRequest(attack.host));
            assert.equal(
                server.child.exitCode,
                null,
                `${attack.label}: save server process exited\n${server.log()}`
            );
            assert.ok(
                fs.readFileSync(SAVE_FILE).equals(before),
                `${attack.label}: screen file changed`
            );
            const follow = await httpExchange(
                5001,
                'OPTIONS /save_settings HTTP/1.1\r\nHost: 127.0.0.1:5001\r\nConnection: close\r\n\r\n'
            );
            assert.equal(
                server.child.exitCode,
                null,
                `${attack.label}: save server process exited after a later request\n${server.log()}`
            );
            assert.notEqual(
                statusCode(follow.raw),
                null,
                `${attack.label}: save server stopped answering ` +
                    `(error=${follow.error || 'none'} timedOut=${follow.timedOut})\n${server.log()}`
            );
            assert.ok(
                fs.readFileSync(SAVE_FILE).equals(before),
                `${attack.label}: screen file changed after the server stayed up`
            );
        } finally {
            await stopChild(server.child);
            if (!fs.readFileSync(SAVE_FILE).equals(before)) {
                fs.writeFileSync(SAVE_FILE, before);
            }
        }
    });
}
});
