// Exercise the real launcher/CSS with a synthetic game module and resource manifest.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { checkMobilePlay } from './web_mobile_play.mjs';
const { chromium, webkit } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const assets = new Map(Object.entries({
    '/': 'hosts/web-game/index.html', '/game.css': 'hosts/web-game/game.css', '/game.mjs': 'hosts/web-game/game.mjs',
    '/winter-studio.webp': 'hosts/web-game/winter-studio.webp',
    '/browser-widgets.mjs': 'platform/web/browser-widgets.mjs', '/remote-pak.mjs': 'platform/web/remote-pak.mjs',
    ...Object.fromEntries(['window-menu', 'game-viewport', 'startup-bundles', 'bgm-read-ahead', 'kcap-read-ahead', 'opfs-cache', 'prefetch-assets',
        'story-prefetch', 'story-prediction'].map(name => ['/' + name + '.mjs', 'platform/web/' + name + '.mjs']))
}));
const fakeModule = `export default async function(options) {
    window.fixture = options;
    const ui = options.wa2Widgets;
    ui.connect((...args) => {
        window.lastCommand = args[3];
        if (args[2] === 0x10) ui.messageBox(4, {title:'退出确认',text:'结束游戏？'});
    }, async result => {
        if (result === 6) {
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle('fixture-save',{create:true});
            const file = await handle.createWritable();
            await file.write('save-closed');
            await file.close();
            options.onExit(0);
        }
    });
    ui.parent(1);
    ui.menu(1, ['画面设置(&V)','环境设置(&E)','系统(&S)','帮助(&H)'].map((text, id) => ({text, id, state:0, type:0,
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
let browser, profileRoot, tlsRoot, secureServer;
const persistentContexts=[];
try {
    if (process.env.WEBKIT === '1') profileRoot = await mkdtemp(resolve(tmpdir(),'wa2-webkit-layout-'));
    else browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
    async function pageFor(options) {
        // The private WebKit context disables OPFS. Use a fresh disposable
        // persistent profile to test the same storage API as a normal session.
        const context = profileRoot
            ? await webkit.launchPersistentContext(resolve(profileRoot,'device-' + persistentContexts.length), {headless:true,...options})
            : await browser.newContext(options);
        if (profileRoot) persistentContexts.push(context);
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
    await page.waitForFunction(() => !document.querySelector('#settings').disabled && document.querySelector('#launch-notice').textContent);
    assert.match(await page.locator('#launch-notice').textContent(), /503/);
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
    const nativeBar = (device, state) => device.evaluate(value => window.fixture.wa2HostEvent('menu-bar',value), state);
    const desktopPanel = page.locator('#menu-panel');
    await nativeBar(page,'show'); assert(await desktopPanel.isVisible());
    await nativeBar(page,'hide'); assert(!await desktopPanel.isVisible());
    await nativeBar(page,'show');
    await page.keyboard.press('Tab');
    assert(await page.locator('nav summary').first().evaluate(el=>el===document.activeElement));
    await nativeBar(page,'hide'); assert(await desktopPanel.isVisible());
    await page.keyboard.press('Escape');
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
    await nativeBar(page,'show');
    assert(!await desktopPanel.isVisible());
    await page.getByRole('button', {name:'No', exact:true}).click();
    assert(!await page.locator('#launch-screen').isVisible());
    await page.waitForFunction(() => document.activeElement === document.querySelector('#canvas'));
    await openByKeyboard();
    await page.locator('#open-settings').click();
    await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Yes',exact:true}).click()]);
    assert.equal(await page.locator('#language').inputValue(),'ja-JP');
    assert.equal(await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle('fixture-save');
        return (await handle.getFile()).text();
    }), 'save-closed');
    assert.equal(new URL(page.url()).searchParams.get('manifest'),override);
    assert(preferenceWrites.some(([key]) => key === 'wa2-language'));
    assert(!JSON.stringify(preferenceWrites).includes('private'));
    assert(!JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage }))).includes('private'));

    const touch = await pageFor({ viewport:{width:390,height:844}, deviceScaleFactor:2, hasTouch:true, isMobile:true });
    await touch.goto(url);
    assert(await touch.locator('#touch-menu-hint').isVisible());
    await touch.locator('#launcher button').tap();
    await touch.waitForFunction(() => !!window.fixture);
    assert.equal(manifestRequests.at(-1),'/assets/manifest.json');
    assert(!await touch.locator('#touch-menu-hint').isVisible());
    const panel = touch.locator('#menu-panel'), title = panel.locator('nav > details > summary');
    for (const width of [320,390]) {
        await touch.setViewportSize({width,height:844});
        assert(await touch.locator('#menu-toggle').evaluate(el => getComputedStyle(el).opacity === '0'));
        for (let i=0; i<4; ++i) {
            await touch.touchscreen.tap(Math.round(width/2),3);
            const positions = await title.evaluateAll(titles => titles.map(el => {
                const box=el.getBoundingClientRect(), text=document.createRange();
                text.selectNodeContents(el);
                return {y:box.y, right:box.right, h:box.height, lines:text.getClientRects().length,
                    target:el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2))};
            }));
            assert.equal(positions.length,4);
            assert(positions.every(p=>p.y===positions[0].y && p.right<=width && p.h>=44 && p.lines===1 && p.target), JSON.stringify(positions));
            await title.nth(i).tap();
            await panel.locator('nav > details[open] button').tap();
            assert.equal(await touch.evaluate(() => window.lastCommand),41+i);
            assert(!await panel.isVisible());
        }
    }
    await touch.touchscreen.tap(150,3);
    await nativeBar(touch,'show'); await nativeBar(touch,'hide');
    assert(await panel.isVisible());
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
    await nativeBar(touch,'show');
    await title.first().tap();
    await nativeBar(touch,'hide');
    assert(await panel.locator('nav > details[open]').isVisible());
    await touch.touchscreen.tap(120,440);
    assert(!await panel.isVisible());
    await checkMobilePlay(touch);
    const production = await pageFor({viewport:{width:1024,height:720},ignoreHTTPSErrors:true});
    // The fully qualified localhost name resolves to the real loopback server
    // and falls outside the launcher's three explicit development hosts.
    // WebKit needs HTTPS and real response headers for this origin to be isolated.
    tlsRoot = await mkdtemp(resolve(tmpdir(),'wa2-layout-https-'));
    const key=resolve(tlsRoot,'key.pem'), cert=resolve(tlsRoot,'cert.pem');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-days','1','-nodes',
        '-subj','/CN=localhost','-keyout',key,'-out',cert],{stdio:'ignore'});
    secureServer = createHttpsServer({key:await readFile(key),cert:await readFile(cert)},server.listeners('request')[0]);
    await new Promise(ok=>secureServer.listen(0,'127.0.0.1',ok));
    const deployedOrigin = 'https://localhost.:' + secureServer.address().port;
    const external = [];
    await production.route('https://example.invalid/**', route => { external.push(new URL(route.request().url()).origin); return route.abort(); });
    await production.goto(deployedOrigin + '/?manifest=https%3A%2F%2Fexample.invalid%2Fprivate.json&keep=1#anchor');
    await production.waitForURL(deployedOrigin + '/?keep=1#anchor');
    await production.locator('#start-game').click();
    await production.waitForFunction(() => !!window.fixture || (!document.querySelector('#settings').disabled && document.querySelector('#launch-notice').textContent));
    assert(await production.evaluate(() => !!window.fixture), await production.locator('#launch-notice').textContent());
    assert.deepEqual(external,[]);
    assert.equal(manifestRequests.at(-1),'/assets/manifest.json');
    await Promise.all([production.waitForNavigation(),production.evaluate(() => window.fixture.onExit(0))]);
    await production.getByRole('button', {name:'开始游戏'}).waitFor();
    const boot = await pageFor({viewport:{width:390, height:844}, hasTouch:true, isMobile:true});
    let failModule;
    const delayedModule = new Promise(resolve => { failModule = resolve; });
    await boot.route('**/game.mjs', async route => { await delayedModule; await route.abort(); });
    await boot.goto(url, {waitUntil:'commit'});
    try {
        await boot.locator('#start-game').waitFor();
        assert(await boot.locator('#start-game').isDisabled());
    } finally { failModule(); }
    await boot.getByRole('button', {name:'重新加载'}).waitFor();
    await boot.unroute('**/game.mjs');
    await Promise.all([boot.waitForNavigation(), boot.locator('#start-game').tap()]);
    await boot.getByRole('button', {name:'开始游戏'}).waitFor();
    await boot.evaluate(() => {
        const original = window.setTimeout.bind(window);
        window.setTimeout = (fn, delay, ...args) => original(fn, delay === 45000 ? 120 : delay, ...args);
        AudioContext.prototype.resume = () => new Promise(() => {});
    });
    await boot.locator('#start-game').tap();
    await boot.getByRole('button', {name:'重试启动'}).waitFor();
    assert((await boot.locator('#launch-notice').textContent()).includes('准备超时'));
    assert(!(await boot.evaluate(() => !!window.fixture)));
    console.log('Passed launcher, same-origin manifest, retry, saved settings and OPFS exit, game menus, mobile rotation, safe areas, touch mapping and keyboard-sized dialogs.');
} finally {
    await browser?.close();
    for (const context of persistentContexts) await context.close();
    if (profileRoot) await rm(profileRoot,{recursive:true,force:true});
    if (secureServer) await new Promise(ok => secureServer.close(ok));
    if (tlsRoot) await rm(tlsRoot,{recursive:true,force:true});
    await new Promise(ok => server.close(ok));
}
