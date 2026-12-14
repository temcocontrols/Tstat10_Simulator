/**
 * Shared append for browser console lines → logs/browser-console.log
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const LOG_DIR = path.join(ROOT, 'logs');
export const LOG_FILE = path.join(LOG_DIR, 'browser-console.log');
export const LOG_FILE_PREVIOUS = `${LOG_FILE}.1`;

/** Ceiling for logs/browser-console.log; once reached, further lines are dropped until restart. */
export const MAX_LOG_FILE_BYTES = positiveIntFromEnv('TSTAT_LOG_MAX_BYTES', 5_000_000);
/** Longest `text` kept per entry; the rest is cut and marked. */
export const MAX_LOG_TEXT_CHARS = 8_192;

const CAP_NOTICE = '[log-sink] log size limit reached; further browser log lines are dropped until the dev server restarts';

/** @type {number | null} */
let currentSize = null;
let capNoticeWritten = false;

function positiveIntFromEnv(name, fallback) {
    const n = Number(process.env[name]);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function ensureLogDir() {
    if (!fs.existsSync(LOG_DIR)) {
        fs.mkdirSync(LOG_DIR, { recursive: true });
    }
}

function fileSize(file) {
    try {
        return fs.statSync(file).size;
    } catch (err) {
        if (err && err.code === 'ENOENT') return 0;
        throw err;
    }
}

/**
 * Called once at server start: a log already past half the limit is moved to `.1`
 * (replacing any older one) so the new session has room, and disk use stays at most two files.
 */
export function prepareLogFile() {
    ensureLogDir();
    currentSize = fileSize(LOG_FILE);
    capNoticeWritten = false;
    if (currentSize >= MAX_LOG_FILE_BYTES / 2) {
        fs.renameSync(LOG_FILE, LOG_FILE_PREVIOUS);
        currentSize = 0;
    }
}

/**
 * @param {string} body raw JSON POST body
 * @returns {string | null} formatted line (without trailing newline), or null when the size limit dropped it
 */
export function appendBrowserLogFromBody(body) {
    const j = JSON.parse(body || '{}');
    const t = j.t != null ? new Date(j.t).toISOString() : new Date().toISOString();
    const level = String(j.level || 'log').slice(0, 16);
    let text = String(j.text != null ? j.text : '');
    if (text.length > MAX_LOG_TEXT_CHARS) {
        text = `${text.slice(0, MAX_LOG_TEXT_CHARS)} …[truncated ${text.length - MAX_LOG_TEXT_CHARS} chars]`;
    }
    const line = `[${t}] [${level}] ${text}`;
    const entry = line + '\n';
    const entryBytes = Buffer.byteLength(entry, 'utf8');

    ensureLogDir();
    if (currentSize === null) currentSize = fileSize(LOG_FILE);
    if (currentSize + entryBytes > MAX_LOG_FILE_BYTES) {
        if (!capNoticeWritten) {
            capNoticeWritten = true;
            const notice = CAP_NOTICE + '\n';
            fs.appendFileSync(LOG_FILE, notice, 'utf8');
            currentSize += Buffer.byteLength(notice, 'utf8');
            process.stderr.write(notice);
        }
        return null;
    }
    fs.appendFileSync(LOG_FILE, entry, 'utf8');
    currentSize += entryBytes;
    return line;
}
