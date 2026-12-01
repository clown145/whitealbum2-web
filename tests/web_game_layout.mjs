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
import { checkSaveManager } from './web_save_manager.mjs';
const { chromium, webkit } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const assets = new Map(Object.entries({
    '/': 'hosts/web-game/index.html', '/game.css': 'hosts/web-game/game.css', '/game.mjs': 'hosts/web-game/game.mjs',
    '/launcher-text.mjs': 'hosts/web-game/launcher-text.mjs', '/save-manager.mjs': 'hosts/web-game/save-manager.mjs',
    '/browser-widgets.mjs': 'platform/web/browser-widgets.mjs', '/remote-pak.mjs': 'platform/web/remote-pak.mjs',
    ...Object.fromEntries(['window-menu', 'widget-labels', 'game-language', 'game-viewport', 'startup-bundles', 'bgm-read-ahead', 'kcap-read-ahead', 'opfs-cache', 'prefetch-assets',
        'story-prefetch', 'story-prediction', 'save-transfer', 'save-zip', 'save-lock'].map(name => ['/' + name + '.mjs', 'platform/web/' + name + '.mjs']))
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
// Two solid colors encoded as 752×448 and 1280×856 WebPs. No game files required.
const titleArt = new Map([
    ['/title-logo.webp', Buffer.from('UklGRjIAAABXRUJQVlA4TCYAAAAv78JvAAfQiyaUpf8BAUnS//2BEf3P+M9//vOf//znP//5z/8RAQ==','base64')],
    ['/title-background.webp', Buffer.from('UklGRlIAAABXRUJQVlA4TEUAAAAv/8TVAAdQ+8pXv/8BAUnS//9hRP8z/vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+/xEA','base64')]
]);
const fixtureFile = path => ({ path, size:1, etag:'"fixture"', url:'./' + path });
const fixtureFiles = ['grp.pak','ck-gal.pak','fon.pak','script.pak','fnt.pak'].map(fixtureFile);
const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Content-Type', path.endsWith('.mjs') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.webp') ? 'image/webp' : 'text/html; charset=utf-8');
    if (assets.has(path)) return res.end(await readFile(assets.get(path)));
    if (path === '/fixture-peer') return res.end('<!doctype html><title>Storage peer</title>');
    if (titleArt.has(path)) return res.end(titleArt.get(path));
    if (path === '/winter-studio.webp') return res.end(titleArt.get('/title-background.webp'));
    if (path === '/wa2-game.mjs') return res.end(fakeModule);
    if (path === '/audio-device.mjs') return res.end('export async function createWorkletOutput() {return {stats(){return {}}}}');
    if (path === '/local/manifest.json' || path === '/assets/manifest.json') {
        const first = !manifestRequests.includes(req.url);
        manifestRequests.push(req.url);
        if (first && path === '/local/manifest.json') return res.writeHead(503).end();
        return res.end(JSON.stringify({ version: 1, files: fixtureFiles }));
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
        await context.addInitScript(() => { window.AudioContext = class {
            resume() { window.fixtureAudioGesture = navigator.userActivation?.isActive; }
            async close() {}
        }; });
        return context.newPage();
    }
    const page = await pageFor({ locale:'zh-CN', viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 });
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
    const start = page.locator('#start-game'), language = page.locator('#language');
    await page.getByRole('button', {name:'重新检查资源'}).waitFor();
    assert.deepEqual(manifestRequests,[override]);
    assert.match(await page.locator('#launch-notice').textContent(), /503/);
    assert(await language.isDisabled());
    assert(!await page.evaluate(() => !!window.fixture));
    await start.click();
    await page.getByRole('button', {name:'开始游戏'}).waitFor();
    assert.deepEqual(manifestRequests,[override,override]);
    assert(!await page.evaluate(() => !!window.fixture));
    const languageChoices = () => language.locator('option').evaluateAll(options => options.map(option => option.value));
    assert.deepEqual(await languageChoices(), ['zh-CN','ja-JP']);
    const logo = page.locator('#game-title.has-art img');
    await logo.waitFor();
    const background = page.locator('.title-scene.has-art #scene-art');
    await background.waitFor();
    assert.deepEqual(await logo.evaluate(img => [img.naturalWidth,img.naturalHeight]), [752,448]);
    assert.deepEqual(await background.evaluate(img => [img.naturalWidth,img.naturalHeight]), [1280,856]);
    assert(!await page.locator('.title-type').isVisible());
    const screen = page.locator('#launch-screen');
    const palette = () => screen.evaluate(el =>
        [getComputedStyle(el).color, getComputedStyle(el.querySelector('form')).backgroundColor]);
    const snowMoves = () => page.locator('.snowfall').evaluate(el => {
        if (getComputedStyle(el).display === 'none') return false;
        return [null,'::before','::after'].some(pseudo => {
            const style = getComputedStyle(el, pseudo);
            return style.animationName !== 'none' && parseFloat(style.animationDuration) > 0 &&
                style.animationPlayState !== 'paused';
        });
    });
    await page.emulateMedia({colorScheme:'light', reducedMotion:'no-preference'});
    const light = await palette();
    assert(await snowMoves());
    await page.emulateMedia({colorScheme:'dark', reducedMotion:'reduce'});
    const dark = await palette();
    assert.notEqual(light[0], dark[0]);
    assert.notEqual(light[1], dark[1]);
    assert(!await snowMoves());
    await page.emulateMedia({colorScheme:'light', reducedMotion:'no-preference'});
    assert.deepEqual(await palette(), light);
    const manage = page.locator('#manage-saves'), saveDialog = page.locator('#save-manager');
    for (const [width,height] of [[1440,900],[960,640],[620,850],[390,844],[320,568]]) {
        await page.setViewportSize({width,height});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const scene = await page.locator('.title-scene').boundingBox();
        const title = await logo.boundingBox(), controls = await page.locator('.launch-controls').boundingBox();
        assert(scene && title && controls);
        assert(title.width > 100 && title.height > 50 && title.x >= scene.x - 1 && title.x + title.width <= scene.x + scene.width + 1);
        const button = await manage.boundingBox();
        assert(button && button.width >= 44 && button.height >= 44 && button.x >= scene.x - 1 &&
            button.x + button.width <= scene.x + scene.width + 1 && button.y >= scene.y - 1 &&
            button.y + button.height <= scene.y + scene.height + 1, JSON.stringify({width,height,button,scene}));
        assert(await manage.evaluate(el => {
            const box = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }));
        for (const control of [start,language]) {
            const rect = await control.boundingBox();
            assert(rect && rect.height >= 44 && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width+1 && rect.y+rect.height<=height+1,
                JSON.stringify({width,height,rect}));
            assert(rect.x >= controls.x - 1 && rect.y >= controls.y - 1 && rect.x + rect.width <= controls.x + controls.width + 1 &&
                rect.y + rect.height <= controls.y + controls.height + 1);
            assert(await control.evaluate(el => {
                const box = el.getBoundingClientRect();
                return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
            }));
        }
    }
    await page.setViewportSize({width:960,height:640});
    await manage.focus();
    await manage.press('Enter');
    await saveDialog.waitFor({state:'visible'});
    assert(await saveDialog.evaluate(el => el.matches(':modal')));
    await page.waitForFunction(() => !document.querySelector('#close-saves').disabled);
    await page.keyboard.press('Escape');
    await saveDialog.waitFor({state:'hidden'});
    assert(await manage.evaluate(el => el === document.activeElement));
    await language.selectOption('ja-JP');
    assert.equal(await page.locator('html').getAttribute('lang'), 'ja-JP');
    assert.equal(await page.locator('label[for="language"] [data-text="language"]').textContent(), 'ゲームの言語');
    assert.equal(await page.locator('#menu-toggle').textContent(), 'ゲームメニュー');
    assert.equal(await page.locator('#canvas').getAttribute('aria-label'), 'ゲーム画面');
    const peer = await page.context().newPage();
    await peer.goto(url + '/fixture-peer');
    const peerTransfer = () => peer.evaluate(async () => {
        const {acquireSaveLock} = await import('./save-lock.mjs');
        window.releaseTransfer = await acquireSaveLock('exclusive');
        return !!window.releaseTransfer;
    });
    assert(await peerTransfer());
    await page.getByRole('button', {name:'ゲームを始める'}).click();
    await page.getByRole('button', {name:'もう一度起動'}).waitFor();
    assert.match(await page.locator('#launch-notice').textContent(), /セーブデータ/);
    assert(!await page.evaluate(() => !!window.fixture));
    await peer.evaluate(() => window.releaseTransfer());
    await start.click();
    await page.waitForFunction(() => !!window.fixture);
    assert.notEqual(await page.evaluate(() => window.fixtureAudioGesture), false);
    assert.equal(await peerTransfer(), false);
    assert.deepEqual(await page.evaluate(() => window.fixture.arguments), ['--language', 'ja-JP']);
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
    assert.deepEqual(await page.locator('#game-menus nav > details > summary').allTextContents(),
        ['画面設定','環境設定','システム','ヘルプ']);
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
    await page.getByRole('button', {name:'いいえ', exact:true}).click();
    assert(!await page.locator('#launch-screen').isVisible());
    await page.waitForFunction(() => document.activeElement === document.querySelector('#canvas'));
    await openByKeyboard();
    await page.locator('#open-settings').click();
    await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'はい',exact:true}).click()]);
    await page.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert.equal(await page.locator('#language').inputValue(),'ja-JP');
    assert.equal(await page.locator('html').getAttribute('lang'),'ja-JP');
    assert(await peerTransfer());
    await peer.evaluate(() => window.releaseTransfer());
    await peer.close();
    assert.equal(await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle('fixture-save');
        return (await handle.getFile()).text();
    }), 'save-closed');
    assert.equal(new URL(page.url()).searchParams.get('manifest'),override);
    assert(preferenceWrites.some(([key]) => key === 'wa2-language'));
    assert(!JSON.stringify(preferenceWrites).includes('private'));
    assert(!JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage }))).includes('private'));

    const japanese = await pageFor({locale:'ja-JP', viewport:{width:960,height:640}});
    await japanese.goto(url);
    await japanese.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert.equal(await japanese.locator('#language').inputValue(),'ja-JP');
    assert.equal(await japanese.evaluate(() => localStorage.getItem('wa2-language')),null);
    await japanese.context().close();

    const touch = await pageFor({ locale:'ja-JP', viewport:{width:390,height:844}, deviceScaleFactor:2, hasTouch:true, isMobile:true });
    await touch.goto(url);
    await touch.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert.equal(await touch.evaluate(() => localStorage.getItem('wa2-language')),null);
    assert.equal(await touch.locator('#language').inputValue(),'ja-JP');
    assert.equal(await touch.locator('html').getAttribute('lang'),'ja-JP');
    assert.equal(await touch.locator('#language option[value="en-US"]').count(),0);
    assert(await touch.locator('#touch-menu-hint').isVisible());
    await touch.locator('#manage-saves').tap();
    await touch.locator('#save-manager').waitFor({state:'visible'});
    await touch.locator('#close-saves').tap();
    await touch.locator('#save-manager').waitFor({state:'hidden'});
    await touch.locator('#start-game').tap();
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
    const saves = await pageFor({locale:'zh-CN', viewport:{width:390,height:844}});
    await saves.goto(url);
    await checkSaveManager(saves);
    await saves.context().close();
    const production = await pageFor({locale:'zh-CN', viewport:{width:1024,height:720},ignoreHTTPSErrors:true});
    await production.addInitScript(() => localStorage.setItem('wa2-language', 'uk-UA'));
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
    await production.getByRole('button', {name:'开始游戏'}).waitFor();
    assert.equal(await production.locator('#language').inputValue(),'zh-CN');
    assert.equal(await production.locator('#language option[value="uk-UA"]').count(),0);
    await production.getByRole('button', {name:'开始游戏'}).click();
    await production.waitForFunction(() => !!window.fixture || (!document.querySelector('#settings').disabled && document.querySelector('#launch-notice').textContent));
    assert(await production.evaluate(() => !!window.fixture), await production.locator('#launch-notice').textContent());
    assert.deepEqual(external,[]);
    assert.equal(manifestRequests.at(-1),'/assets/manifest.json');
    await Promise.all([production.waitForNavigation(),production.evaluate(() => window.fixture.onExit(0))]);
    await production.getByRole('button', {name:'开始游戏'}).waitFor();
    // The same saved Ukrainian preference becomes usable when its assets are installed.
    await production.route('**/assets/manifest.json', route => route.fulfill({json:{
        version:1, files:[...fixtureFiles, ...['en.pak','fon_en.pak','ua.pak','font_ua.pak'].map(fixtureFile)]
    }}));
    await production.reload();
    await production.getByRole('button', {name:'Почати гру'}).waitFor();
    assert.equal(await production.locator('html').getAttribute('lang'),'uk-UA');
    assert.equal(await production.locator('#language').inputValue(),'uk-UA');
    await production.locator('#language').selectOption('en-US');
    assert.equal(await production.locator('html').getAttribute('lang'),'en-US');
    assert.equal(await production.locator('#start-label').textContent(),'Start game');
    assert.equal(await production.locator('#menu-toggle').textContent(),'Game menu');
    const incompatible = await pageFor({locale:'zh-CN'});
    for (const [feature, value, message] of [
        ['isSecureContext', false, /HTTPS.*localhost/],
        ['crossOriginIsolated', false, /系统 WebView.*独立 Chrome/],
        ['SharedArrayBuffer', undefined, /WebAssembly 共享内存/]
    ]) {
        await incompatible.goto(url);
        const start = incompatible.getByRole('button', {name:'开始游戏'});
        await start.waitFor();
        await incompatible.evaluate(([feature, value]) => {
            Object.defineProperty(window, feature, {configurable:true, value});
        }, [feature, value]);
        await start.click();
        await incompatible.getByRole('button', {name:'重试启动'}).waitFor();
        assert.match(await incompatible.locator('#launch-notice').textContent(), message);
        assert(!await incompatible.evaluate(() => !!window.fixture));
    }
    await incompatible.context().close();
    const boot = await pageFor({viewport:{width:390, height:844}, hasTouch:true, isMobile:true});
    await boot.addInitScript(() => localStorage.setItem('wa2-language', 'ja-JP'));
    await boot.route('**/title-*.webp', route => route.fulfill({status:404,body:''}));
    let failModule;
    const delayedModule = new Promise(resolve => { failModule = resolve; });
    await boot.route('**/game.mjs', async route => { await delayedModule; await route.abort(); });
    await boot.goto(url, {waitUntil:'commit'});
    try {
        await boot.locator('#start-game').waitFor();
        assert(await boot.locator('#start-game').isDisabled());
    } finally { failModule(); }
    await boot.getByRole('button', {name:'再読み込み'}).waitFor();
    assert.match(await boot.locator('#launch-notice').textContent(), /ランチャー/);
    await boot.unroute('**/game.mjs');
    await Promise.all([boot.waitForNavigation(), boot.locator('#start-game').tap()]);
    await boot.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert(!await boot.locator('#title-art').isVisible());
    assert(!await boot.locator('#scene-art').isVisible());
    assert(await boot.locator('.title-type').isVisible());
    assert.equal(await boot.getByRole('heading',{name:'WHITE ALBUM2'}).count(), 1);
    assert.equal(await boot.locator('.title-type').textContent(), 'WHITE ALBUM2');
    await boot.evaluate(() => {
        const original = window.setTimeout.bind(window);
        window.setTimeout = (fn, delay, ...args) => original(fn, delay === 45000 ? 120 : delay, ...args);
        AudioContext.prototype.resume = () => new Promise(() => {});
    });
    await boot.locator('#start-game').tap();
    await boot.getByRole('button', {name:'もう一度起動'}).waitFor();
    assert.match(await boot.locator('#launch-notice').textContent(), /タイムアウト/);
    assert(!(await boot.evaluate(() => !!window.fixture)));
    console.log('Passed title art and fallback, responsive controls, available languages, localized launch, menu and errors, saved settings, OPFS exit and mobile controls.');
} finally {
    await browser?.close();
    for (const context of persistentContexts) await context.close();
    if (profileRoot) await rm(profileRoot,{recursive:true,force:true});
    if (secureServer) await new Promise(ok => secureServer.close(ok));
    if (tlsRoot) await rm(tlsRoot,{recursive:true,force:true});
    await new Promise(ok => server.close(ok));
}
