// Exercise the real launcher/CSS with a synthetic game module and resource manifest.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const assets = new Map(Object.entries({
    '/': 'hosts/web-game/index.html', '/game.css': 'hosts/web-game/game.css', '/game.mjs': 'hosts/web-game/game.mjs',
    '/winter-studio.webp': 'hosts/web-game/winter-studio.webp',
    '/browser-widgets.mjs': 'platform/web/browser-widgets.mjs', '/remote-pak.mjs': 'platform/web/remote-pak.mjs',
    ...Object.fromEntries(['bgm-read-ahead', 'kcap-read-ahead', 'opfs-cache', 'prefetch-assets',
        'story-prefetch', 'story-prediction'].map(name => ['/' + name + '.mjs', 'platform/web/' + name + '.mjs']))
}));
const fakeModule = `export default async function(options) {
    window.fixture = options;
    const ui = options.wa2Widgets;
    ui.connect((...args) => { window.lastCommand = args[3]; });
    ui.menu(1, ['File','View','Settings','Help'].map((text, id) => ({text, id, state:0, type:0,
        children:[{text:'Fixture command', id:41 + id, type:0, state:0, children:[]}]})));
    options.wa2HostEvent('frame','1');
}`;
const manifestRequests = [];
const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Content-Type', path.endsWith('.mjs') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.webp') ? 'image/webp' : 'text/html; charset=utf-8');
    if (assets.has(path)) return res.end(await readFile(assets.get(path)));
    if (path === '/wa2-game.mjs') return res.end(fakeModule);
    if (path === '/audio-device.mjs') return res.end('export async function createWorkletOutput() {return {stats(){return {}}}}');
    if (path === '/local/manifest.json' || path === '/assets/manifest.json') {
        const first = !manifestRequests.includes(req.url);
        manifestRequests.push(req.url);
        if (first && path === '/local/manifest.json') return res.writeHead(503).end();
        return res.end(JSON.stringify({ version: 1, files: [
            { path: 'dummy.pak', size: 1, etag: '"fixture"', url: './dummy.pak' }
        ] }));
    }
    res.writeHead(404).end();
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const url = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
    async function pageFor(options) {
        const context = await browser.newContext(options);
        await context.addInitScript(() => { window.AudioContext = class { resume() {} async close() {} }; });
        return context.newPage();
    }
    const page = await pageFor({ viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 });
    const preferenceWrites = [];
    await page.exposeFunction('recordPreference', (key, value) => preferenceWrites.push([key, value]));
    await page.addInitScript(() => {
        const store = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
            window.recordPreference(key, String(value));
            return store.call(this, key, value);
        };
    });
    const override = '/local/manifest.json?signature=private-copied-only';
    await page.goto(url + '/?manifest=' + encodeURIComponent(override));
    assert.equal(await page.locator('#launcher input').count(), 0);
    for (const [width,height] of [[1440,900],[960,640],[620,850],[390,844],[320,568]]) {
        await page.setViewportSize({width,height});
        const cover = page.locator('.sleeve img'), start = page.locator('#start-game'), language = page.locator('#language');
        assert.equal(await cover.evaluate(img => img.complete && img.naturalWidth === 904), true);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        for (const control of [start,language]) {
            const rect = await control.boundingBox();
            assert(rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width+1 && rect.y+rect.height<=height+1);
        }
        const art = await cover.boundingBox(), title = await page.locator('#game-title').boundingBox();
        if (width>704) assert(title.x+title.width<=art.x+1);
        else assert(art.y+art.height<title.y);
    }
    assert.equal(manifestRequests.length, 0);
    await page.setViewportSize({width:960,height:640});
    await page.locator('#launcher button').click();
    await page.waitForFunction(() => !document.querySelector('#settings').disabled && document.querySelector('#launch-notice').textContent.includes('503'));
    await page.locator('#language').selectOption('ja-JP');
    await page.locator('#launcher button').click();
    await page.waitForFunction(() => !!window.fixture);
    assert.deepEqual(manifestRequests,[override,override]);
    assert(!await page.locator('#launch-screen').isVisible());
    assert(!await page.locator('#status').isVisible());
    for (const [width, height] of [[960,640],[620,850],[1300,500]]) {
        await page.setViewportSize({width,height});
        const rect = await page.locator('#canvas').boundingBox();
        assert(Math.abs(rect.x - (width - rect.width) / 2) < 1 && Math.abs(rect.y - (height - rect.height) / 2) < 1);
        assert(Math.abs(rect.width - Math.min(width, height * 16 / 9)) < 1);
        assert(Math.abs(rect.height - Math.min(height, width * 9 / 16)) < 1);
    }
    await page.mouse.move(30, 3);
    await page.locator('#menu-panel').waitFor({state:'visible'});
    assert.equal(await page.locator('#game-menus nav > details').count(), 4);
    await page.locator('#game-menus summary').first().click();
    const leaf = page.locator('nav button').first();
    await leaf.hover();
    await page.waitForTimeout(230);
    assert(await leaf.isVisible());
    await leaf.click();
    assert.equal(await page.evaluate(() => window.lastCommand),41);
    await page.mouse.move(210, 3);
    await page.locator('#menu-panel').waitFor({state:'visible'});
    await page.mouse.move(600, 300);
    await page.locator('#menu-panel').waitFor({state:'hidden'});
    await page.evaluate(() => document.querySelector('#canvas').addEventListener('keydown', event => {
        if (event.key === 'F10') window.fixtureSkipKey = true;
    }));
    await page.keyboard.press('F10');
    assert(await page.evaluate(() => window.fixtureSkipKey && document.querySelector('#menu-panel').hidden));
    async function openByKeyboard() {
        await page.keyboard.press('Tab');
        assert(await page.locator('#menu-toggle').evaluate(node => node === document.activeElement));
        await page.keyboard.press('Enter');
    }
    await openByKeyboard();
    assert(await page.locator('nav summary').first().evaluate(node => node === document.activeElement));
    await page.keyboard.press('Escape');
    assert(await page.locator('#canvas').evaluate(node => node === document.activeElement));
    await openByKeyboard();
    await page.locator('#open-settings').click();
    await page.getByRole('button', {name:'继续游戏'}).click();
    assert(!await page.locator('#launch-screen').isVisible());
    await page.waitForFunction(() => document.activeElement === document.querySelector('#canvas'));
    await openByKeyboard();
    await page.locator('#open-settings').click();
    await Promise.all([page.waitForNavigation(),page.locator('#return-dialog [value=return]').click()]);
    assert.equal(await page.locator('#language').inputValue(),'ja-JP');
    assert.equal(new URL(page.url()).searchParams.get('manifest'),override);
    assert(preferenceWrites.some(([key]) => key === 'wa2-language'));
    assert(!JSON.stringify(preferenceWrites).includes('private'));
    assert(!JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage }))).includes('private'));

    const touch = await pageFor({ viewport:{width:390,height:844}, deviceScaleFactor:2, hasTouch:true, isMobile:true });
    await touch.goto(url);
    await touch.locator('#launcher button').tap();
    await touch.waitForFunction(() => !!window.fixture);
    assert.equal(manifestRequests.at(-1),'/assets/manifest.json');
    const tap = touch.locator('#menu-toggle'), panel = touch.locator('#menu-panel');
    await tap.tap(); assert(await panel.isVisible());
    await tap.tap(); assert(!await panel.isVisible());
    await tap.tap();
    // Create a modeless game dialog and deliberately overlay it on the menu.
    const dialogOnTop = await touch.evaluate(() => {
        window.fixture.wa2Widgets.create(7,{token:7,title:'Fixture',width:100,height:50,visible:true,controls:[]});
        const dialog = document.querySelector('#wa2-widgets dialog');
        Object.assign(dialog.style,{top:'0',left:'0',margin:'0'});
        return dialog.contains(document.elementFromPoint(20,10));
    });
    assert(dialogOnTop);
    await touch.evaluate(() => window.fixture.wa2Widgets.destroy(7));
    await touch.touchscreen.tap(120,440);
    assert(!await panel.isVisible());
    const production = await pageFor({viewport:{width:1024,height:720}});
    const deployedOrigin = 'https://launcher.example.test';
    const external = [];
    await production.route('**/*', async route => {
        const target = new URL(route.request().url());
        if (target.origin !== deployedOrigin) { external.push(target.origin); return route.abort(); }
        const response = await route.fetch({url:url + target.pathname + target.search});
        return route.fulfill({response});
    });
    await production.goto(deployedOrigin + '/?manifest=https%3A%2F%2Fexample.invalid%2Fprivate.json&keep=1#anchor');
    await production.waitForURL(deployedOrigin + '/?keep=1#anchor');
    await production.locator('#start-game').click();
    await production.waitForFunction(() => !!window.fixture);
    assert.deepEqual(external,[]);
    assert.equal(manifestRequests.at(-1),'/assets/manifest.json');
    await production.evaluate(() => window.fixture.onExit(0));
    await production.locator('#start-game').getByText('返回启动设置').waitFor();
    await Promise.all([production.waitForNavigation(),production.locator('#start-game').click()]);
    assert.equal(await production.locator('#start-label').textContent(),'开始游戏');
    console.log('Passed responsive sleeve and launch controls, production same-origin manifest, local override and retry, language, canvas and four-menu keyboard/mouse/touch checks.');
} finally {
    await browser?.close();
    await new Promise(ok => server.close(ok));
}
