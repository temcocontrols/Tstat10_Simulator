/**
 * Optional local POST server so visual JSON edits write to disk (port 5001).
 * Run: npm run save-server   or   node save-server.mjs
 *
 * Only the simulator page served from this machine (http://127.0.0.1:<port>, http://localhost:<port>,
 * http://[::1]:<port>) may save. Extra origins: TSTAT_SAVE_ALLOWED_ORIGINS="http://host:port,..."
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SAVABLE_SCREEN_FILENAMES } from './screen-paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 5001;
const MAX_BODY_BYTES = 1024 * 1024;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ALLOWED_HOST_HEADERS = new Set([...LOOPBACK_HOSTNAMES].map((h) => `${h}:${PORT}`));
const EXTRA_ALLOWED_ORIGINS = new Set(
    (process.env.TSTAT_SAVE_ALLOWED_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
);

function isAllowedOrigin(origin) {
    if (typeof origin !== 'string' || !origin) return false;
    if (EXTRA_ALLOWED_ORIGINS.has(origin)) return true;
    let parsed;
    try {
        parsed = new URL(origin);
    } catch {
        return false;
    }
    return parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname) && parsed.origin === origin;
}

function reject(res, status, message) {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(message);
}

const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    // Host check blocks DNS-rebinding pages that reach this port under their own hostname.
    if (!ALLOWED_HOST_HEADERS.has(String(req.headers.host || '').toLowerCase()) || !isAllowedOrigin(origin)) {
        req.resume();
        res.setHeader('Access-Control-Allow-Origin', '*');
        return reject(res, 403, 'Forbidden');
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    if (req.method !== 'POST' || !req.url.startsWith('/save_settings')) {
        req.resume();
        return reject(res, 404, 'Not Found');
    }

    const requestUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const fileName = requestUrl.searchParams.get('file');

    if (!fileName || !SAVABLE_SCREEN_FILENAMES.includes(fileName)) {
        console.error(`[SAVE ERROR] Attempt to write to an invalid or unspecified file: ${fileName}`);
        req.resume();
        return reject(res, 400, 'Bad Request: Invalid or missing file parameter.');
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        req.resume();
        return reject(res, 413, 'Payload Too Large');
    }

    const chunks = [];
    let received = 0;
    let aborted = false;
    req.on('data', (chunk) => {
        if (aborted) return;
        received += chunk.length;
        if (received > MAX_BODY_BYTES) {
            aborted = true;
            chunks.length = 0;
            reject(res, 413, 'Payload Too Large');
            return;
        }
        chunks.push(chunk);
    });
    req.on('error', () => {
        aborted = true;
    });
    req.on('end', () => {
        if (aborted) return;
        const body = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
            parsed = JSON.parse(body);
        } catch {
            return reject(res, 400, 'Bad Request: body must be JSON.');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return reject(res, 400, 'Bad Request: body must be a JSON object.');
        }
        const filePath = path.join(__dirname, fileName);
        const tmpPath = `${filePath}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(tmpPath, body, 'utf8');
            fs.renameSync(tmpPath, filePath);
            console.log(`[${new Date().toLocaleTimeString()}] Successfully saved to ${fileName}!`);
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('OK');
        } catch (err) {
            try {
                fs.rmSync(tmpPath, { force: true });
            } catch {
                /* ignore */
            }
            console.error('Error writing to file:', err);
            reject(res, 500, 'Failed to save file');
        }
    });
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[save-server] http://127.0.0.1:${PORT}  POST /save_settings?file=…`);
    console.log(`[save-server] Allowed files: ${SAVABLE_SCREEN_FILENAMES.join(', ')}`);
});
