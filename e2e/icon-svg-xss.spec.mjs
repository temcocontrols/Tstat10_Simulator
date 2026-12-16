/**
 * Security spec: SVG from the icon library, the asset importer, and screen JSON
 * must not run script when the layout editor or the LCD renderer inserts it.
 *
 * These tests fail while event handlers in that SVG still execute. They pass
 * once insertion of those icons cannot run a handler or issue the handler's
 * same-origin request.
 */
import fs from 'fs';
import path from 'path';
import { test, expect } from '@playwright/test';

const CANARY = '/tstat-xss-canary';
const LIB_FILE = 'tstat-xss-probe.svg';
const LIB_PATH = path.join('lcd-lib', 'icons', LIB_FILE);
const SCREEN_CACHE_KEY = 'tstat_cache_./main_display.json';
const PALETTE_KEY = 'tstat_icon_palette_custom_svgs_v2';

function attackSvg(via) {
    if (!/^[a-z-]+$/.test(via)) throw new Error('via');
    /* Handler source uses only single quotes so it stays intact inside a double-quoted attribute. */
    const js =
        `window.__tstatIconXss=(window.__tstatIconXss||[]);` +
        `if(window.__tstatIconXss.indexOf('${via}')<0){` +
        `window.__tstatIconXss.push('${via}');` +
        `fetch('/package.json').then(function(r){return r.text()}).then(function(t){` +
        `if(t&&t.length>2)fetch('${CANARY}?via=${via}')` +
        `})}`;
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" onload="${js}">` +
        `<image href="/tstat-xss-missing.svg" onerror="${js}"></image>` +
        `<rect width="8" height="8"><animate attributeName="x" begin="0s" dur="0.01s" onbegin="${js}"></animate></rect>` +
        `<foreignObject width="1" height="1"><img src="/tstat-xss-missing.svg" onerror="${js}"></img></foreignObject>` +
        `</svg>`
    );
}

/** Give asynchronous handlers time to read a same-origin file and call out. */
async function settled(page) {
    await page
        .waitForFunction(() => Array.isArray(window.__tstatIconXss) && window.__tstatIconXss.length > 0, null, {
            timeout: 4_000
        })
        .catch(() => {});
    await page.waitForTimeout(400);
}

function trackCanary(page) {
    const hits = [];
    page.on('request', (req) => {
        const url = req.url();
        if (url.includes(CANARY)) hits.push(url);
    });
    return hits;
}

async function enterLayoutEdit(page) {
    await page.locator('#thermostat-shell-lock-btn').click();
    await page.waitForFunction(() => !!window._isVisualEditMode, null, { timeout: 15_000 });
}

async function handlerRan(page) {
    return page.evaluate(() => (Array.isArray(window.__tstatIconXss) ? window.__tstatIconXss.slice() : []));
}

test.describe('unsanitized icon SVG', () => {
    test.beforeAll(() => {
        fs.mkdirSync(path.dirname(LIB_PATH), { recursive: true });
        fs.writeFileSync(LIB_PATH, attackSvg('library'), 'utf8');
    });

    test.afterAll(() => {
        try {
            fs.unlinkSync(LIB_PATH);
        } catch {
            /* already removed */
        }
    });

    test('library SVG does not run when layout edit builds the asset list', async ({ page }) => {
        const hits = trackCanary(page);
        await page.goto('/Tstat10.html', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#tstat-lcd-container')).toBeVisible({ timeout: 45_000 });
        await enterLayoutEdit(page);
        await expect(page.locator('.layout-sl-asset-row__src', { hasText: 'Library' }).first()).toBeVisible({
            timeout: 20_000
        });
        await settled(page);

        expect({ ran: await handlerRan(page), hits }).toEqual({ ran: [], hits: [] });
    });

    test('imported SVG does not run when stored and shown again in the asset list', async ({ page }) => {
        const hits = trackCanary(page);
        await page.goto('/Tstat10.html', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#tstat-lcd-container')).toBeVisible({ timeout: 45_000 });
        await enterLayoutEdit(page);
        await page.locator('#icon-palette-file').setInputFiles({
            name: 'probe.svg',
            mimeType: 'image/svg+xml',
            buffer: Buffer.from(attackSvg('import'))
        });
        await expect(page.locator('.layout-sl-asset-row__src', { hasText: 'Imported' }).first()).toBeVisible({
            timeout: 15_000
        });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('#tstat-lcd-container')).toBeVisible({ timeout: 45_000 });
        await enterLayoutEdit(page);
        await expect(page.locator('.layout-sl-asset-row__src', { hasText: 'Imported' }).first()).toBeVisible({
            timeout: 15_000
        });
        await settled(page);

        expect({ ran: await handlerRan(page), hits }).toEqual({ ran: [], hits: [] });
    });

    test('icon placed on the LCD does not run from the stored screen on a later view', async ({ page }) => {
        const hits = trackCanary(page);
        await page.goto('/Tstat10.html', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#tstat-lcd-container')).toBeVisible({ timeout: 45_000 });
        await page.evaluate((key) => localStorage.removeItem(key), SCREEN_CACHE_KEY);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('#tstat-lcd-container')).toBeVisible({ timeout: 45_000 });
        await enterLayoutEdit(page);
        await page.locator('#icon-palette-file').setInputFiles({
            name: 'probe.svg',
            mimeType: 'image/svg+xml',
            buffer: Buffer.from(attackSvg('screen'))
        });
        await expect(page.locator('.layout-sl-asset-row__src', { hasText: 'Imported' }).first()).toBeVisible({
            timeout: 15_000
        });
        await page.locator('[data-widget-add="icon"]').click();
        await expect(page.locator('[id^="icon_"]')).toBeAttached({ timeout: 15_000 });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('#tstat-lcd-container')).toBeVisible({ timeout: 45_000 });
        await expect(page.locator('[id^="icon_"]')).toBeAttached({ timeout: 20_000 });
        await page.waitForFunction(() => !window._isVisualEditMode);
        await settled(page);

        expect({ ran: await handlerRan(page), hits }).toEqual({ ran: [], hits: [] });
    });

    test('SVG stored in screen JSON does not run when the screen is shown', async ({ page }) => {
        const hits = trackCanary(page);
        const screen = JSON.parse(fs.readFileSync('main_display.json', 'utf8'));
        screen.widgets.unshift({
            type: 'label',
            id: 'xss_probe_label',
            text: attackSvg('screen-file'),
            libraryIconId: 'probe',
            libraryIconName: 'Probe',
            x: 8,
            y: 80,
            width: 40,
            align: 'left',
            color: '#ffffff'
        });
        await page.route('**/main_display.json*', (route) => {
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(screen)
            });
        });
        await page.addInitScript(
            (keys) => {
                for (const key of keys) localStorage.removeItem(key);
            },
            [SCREEN_CACHE_KEY, PALETTE_KEY]
        );
        await page.goto('/Tstat10.html', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#xss_probe_label')).toBeAttached({ timeout: 45_000 });
        await page.waitForFunction(() => !window._isVisualEditMode);
        await settled(page);

        expect({ ran: await handlerRan(page), hits }).toEqual({ ran: [], hits: [] });
    });
});
