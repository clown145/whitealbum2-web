// Exercise the real launcher/CSS with a synthetic game module and resource manifest.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { stageWebSite, webContentType, webVersion as hostVersion } from '../scripts/stage_web_site.mjs';
import { fixtureFile, fixtureFiles } from './fixtures/web-game/assets.mjs';
import { checkMobilePlay } from './web_mobile_play.mjs';
import { checkSaveManager } from './web_save_manager.mjs';
const { chromium, webkit } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const fixtureSite = await mkdtemp(resolve(tmpdir(), 'wa2-layout-fixture-'));
await stageWebSite('fixture', { output: fixtureSite });
const fakeModule = await readFile(resolve(fixtureSite, 'wa2-game.mjs'), 'utf8');
const manifestRequests = [];
const optionalRequests = [];
const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (path === '/fixture-peer') return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
        .end('<!doctype html><title>Storage peer</title>');
    if (path.startsWith('/api/cloud-save/v1/') || path.startsWith('/startup/')) optionalRequests.push(path);
    if (path === '/local/manifest.json' || path === '/assets/manifest.json') {
        const first = !manifestRequests.includes(req.url);
        manifestRequests.push(req.url);
        if (first && path === '/local/manifest.json') return res.writeHead(503).end();
        return res.writeHead(200, {'Content-Type': 'application/json'})
            .end(JSON.stringify({ version: 1, files: fixtureFiles }));
    }
    const asset = path === '/' ? 'index.html' : path.slice(1);
    const type = webContentType(asset);
    if (type && !asset.includes('/')) {
        try {
            const body = await readFile(resolve(fixtureSite, asset));
            return res.writeHead(200, {'Content-Type': type}).end(body);
        } catch (error) {
            if (error.code !== 'ENOENT') return res.writeHead(500).end();
        }
    }
    res.writeHead(404).end();
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const url = 'http://127.0.0.1:' + server.address().port;
let browser, profileRoot, tlsRoot, secureServer;
const persistentContexts=[];

const languageValue = page => page.locator('#language').evaluate(button => button.value);
const languageOption = (page, tag) => page.locator('#language-list [role="option"][data-value="' + tag + '"]');
const unloadProtected = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', {cancelable:true})));

async function checkPickerBounds(page) {
    const bounds = await page.locator('#language-list').evaluate(list => {
        const {x,y,right,bottom} = list.getBoundingClientRect();
        const width = document.documentElement.clientWidth, height = innerHeight;
        const row = list.querySelector('[data-active]');
        const box = row.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        const button = document.querySelector('#language').getBoundingClientRect();
        const side = list.closest('.language-picker').dataset.side;
        return {x,y,right,bottom,width,height,rowHeight:box.height,hit:row.contains(hit),side,
            separated:side === 'above' ? bottom <= button.top + 1 : side === 'below' && y >= button.bottom - 1};
    });
    assert(bounds.x >= -1 && bounds.y >= -1 && bounds.right <= bounds.width + 1 &&
        bounds.bottom <= bounds.height + 1 && bounds.rowHeight >= 44 && bounds.separated && bounds.hit, JSON.stringify(bounds));
}

async function checkLauncherBounds(page, width, height) {
    const screen = page.locator('#launch-screen');
    const scene = await page.locator('.title-scene').boundingBox();
    const viewport = await page.evaluate(() => ({
        width:innerWidth, height:innerHeight, scrollWidth:document.documentElement.scrollWidth,
        scrollHeight:document.documentElement.scrollHeight,
    }));
    assert.equal(viewport.width, width);
    assert.equal(viewport.height, height);
    assert(viewport.scrollWidth <= width && viewport.scrollHeight <= height + 1, JSON.stringify(viewport));
    const pageBox = await screen.boundingBox();
    assert.deepEqual(scene, pageBox);
    assert.equal(scene.width, width);
    assert(Math.abs(scene.height - height) < 1);
    const title = await page.locator('#game-title').boundingBox();
    const controls = await page.locator('.launch-controls').boundingBox();
    const footer = await page.locator('.launch-footer').boundingBox();
    // Wide short screens place the menu beside the title; elsewhere it sits below.
    const beside = title.x + title.width <= controls.x + 1;
    assert(beside || title.y + title.height <= controls.y + 1, JSON.stringify({width,height,title,controls}));
    assert(controls.y + controls.height <= footer.y + 1, JSON.stringify({width,height,controls,footer}));
}

async function checkStartupProgress(page) {
    let allowManifest;
    const manifestGate = new Promise(resolve => { allowManifest = resolve; });
    await page.route('**/assets/manifest.json', async route => {
        await manifestGate;
        await route.fulfill({json:{version:1, files:fixtureFiles}});
    });
    await page.route('**/wa2-game.mjs', route => route.fulfill({
        contentType:'text/javascript',
        body:`await new Promise(resolve => window.releaseRuntime = resolve);\n${fakeModule}`,
    }));
    await page.route('**/site-config.mjs', route => route.fulfill({
        contentType:'text/javascript',
        body:`export const siteConfig = {cloudSave:false, startup:{
            indexHash:'${'a'.repeat(64)}', manifestRevision:'${'b'.repeat(40)}', assetRevision:'${'c'.repeat(40)}'
        }};`,
    }));
    await page.route('**/startup-bundles.mjs', route => route.fulfill({
        contentType:'text/javascript',
        body:`export const createStartupBundleLoader = () => async (catalog, {onProgress}) => {
            window.openingProgress = loaded => onProgress({loaded, total:4 * 1048576});
            await new Promise(resolve => window.releaseOpening = resolve);
            return {status:'ready', lookup() {}};
        };`,
    }));
    const phase = page.locator('#startup-phase'), progress = page.getByRole('progressbar');
    const assertPhase = async message => {
        await phase.filter({hasText:message}).waitFor();
        assert(await progress.isVisible());
        assert.equal(await progress.getAttribute('aria-valuenow'), null);
    };
    await page.goto(url, {waitUntil:'domcontentloaded'});
    try {
        await assertPhase('正在校验资源清单');
    } finally {
        allowManifest();
    }
    const start = page.getByRole('button', {name:'开始游戏'});
    await start.click();
    await assertPhase('正在加载游戏运行环境');
    await page.waitForFunction(() => window.releaseRuntime);
    await page.evaluate(() => window.releaseRuntime());
    await assertPhase('正在准备开场包');
    await page.waitForFunction(() => window.openingProgress);
    await page.evaluate(() => window.openingProgress(1048576));
    assert.equal(await progress.getAttribute('aria-valuenow'), '25');
    assert.equal(await progress.getAttribute('aria-valuetext'), '25% · 1.0 / 4.0 MiB');
    assert.equal(await progress.evaluate(meter => meter.style.getPropertyValue('--startup-value')), '25%');
    assert.equal(await page.locator('#startup-bytes').evaluate(label => getComputedStyle(label).fontVariantNumeric), 'tabular-nums');
    await page.evaluate(() => { window.openingProgress(4 * 1048576); window.releaseOpening(); });
    await page.waitForFunction(() => window.fixture);
    assert(await progress.isHidden());
    assert(!await page.locator('.snowfall').evaluate(el => el.hasAttribute('data-active')));
    assert(await page.evaluate(() => globalThis.crossOriginIsolated));
    await page.evaluate(() => window.fixture.onExit(1));
    assert(await page.locator('#stage').isHidden());
    assert.equal(await page.evaluate(() => window.fixtureWakeLock.held), 0);
}

async function checkLanguageKeyboard(page) {
    const trigger = page.getByRole('combobox', {name:/游戏语言/}), list = page.getByRole('listbox');
    const active = async (pending, committed) => {
        await list.waitFor();
        assert.equal(await trigger.getAttribute('aria-expanded'),'true');
        const cursor = list.locator('[data-active]');
        assert.equal(await cursor.getAttribute('data-value'), pending);
        assert.equal(await trigger.getAttribute('aria-activedescendant'), await cursor.getAttribute('id'));
        assert.equal(await list.locator('[aria-selected="true"]').getAttribute('data-value'), committed);
        assert.equal(await languageValue(page), committed);
        assert(await trigger.evaluate(el => el === document.activeElement));
    };
    for (const cancel of ['Escape','Tab','outside']) {
        await trigger.press('ArrowDown');
        await active('zh-CN','zh-CN');
        await trigger.press('End');
        await active('ja-JP','zh-CN');
        if (cancel === 'outside') await page.locator('#game-title').click();
        else await trigger.press(cancel);
        await list.waitFor({state:'hidden'});
        assert.equal(await trigger.getAttribute('aria-expanded'),'false');
        assert.equal(await trigger.getAttribute('aria-activedescendant'),null);
        assert.equal(await languageValue(page),'zh-CN');
        assert.equal(await page.locator('#language-value').textContent(),'简体中文');
        assert.equal(await page.evaluate(() => localStorage.getItem('wa2-language')),null);
        if (cancel === 'Tab') assert(!await trigger.evaluate(el => el === document.activeElement));
    }
    await trigger.press('Space');
    await active('zh-CN','zh-CN');
    await trigger.press('End');
    await trigger.press('Home');
    await active('zh-CN','zh-CN');
    await trigger.press('ArrowDown');
    await active('ja-JP','zh-CN');
    await trigger.press('Enter');
    await list.waitFor({state:'hidden'});
    assert.equal(await page.locator('#language-value').textContent(),'日本語');
    assert.equal(await languageValue(page),'ja-JP');
    assert.equal(await page.evaluate(() => localStorage.getItem('wa2-language')),'ja-JP');
}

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
        await context.addInitScript(() => {
            window.AudioWorkletNode ??= class {};
            window.AudioContext = class extends EventTarget {
                constructor() { super(); window.fixtureAudio = this; }
                state = 'suspended';
                currentTime = 2.5;
                resumeAttempts = 0;
                audioWorklet = {async addModule() {}};
                createGain() {
                    return window.fixtureGain = {gain:{
                        value:1,
                        setTargetAtTime(value, time, constant) {
                            this.target = [value,time,constant];
                            this.value = value;
                        }
                    }, connect() {}};
                }
                async resume() {
                    window.fixtureAudioGesture = navigator.userActivation?.isActive;
                    ++this.resumeAttempts;
                    if (this.blockResume) throw new Error('Gesture required by fixture');
                    this.state = 'running';
                }
                async close() { this.state = 'closed'; }
            };
            const wake = window.fixtureWakeLock = {requests:[], held:0};
            Object.defineProperty(navigator, 'wakeLock', { configurable:true, value:{
                async request(type) {
                    wake.requests.push(type);
                    ++wake.held;
                    return Object.assign(new EventTarget(), {
                        released:false,
                        async release() {
                            if (this.released) return;
                            this.released = true;
                            --wake.held;
                            this.dispatchEvent(new Event('release'));
                        }
                    });
                }
            }});
        });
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
    assert(await page.evaluate(() => globalThis.crossOriginIsolated));
    const pwa = await page.evaluate(async () => {
        const link = document.querySelector('link[rel=manifest]');
        const response = await fetch(link.href), manifest = await response.json();
        const icons = await Promise.all([
            document.querySelector('link[rel=apple-touch-icon]').href,
            document.querySelector('link[rel=icon]').href,
            ...manifest.icons.map(icon => new URL(icon.src, response.url).href),
        ].map(async url => {
            const result = await fetch(url);
            return { sameOrigin: new URL(url).origin === location.origin, ok:result.ok, mime:result.headers.get('content-type') };
        }));
        return { display:manifest.display, type:response.headers.get('content-type'), icons };
    });
    assert.equal(pwa.display, 'standalone');
    assert.equal(pwa.type, 'application/manifest+json');
    assert(pwa.icons.length >= 4 && pwa.icons.every(icon => icon.ok && icon.sameOrigin && icon.mime.startsWith('image/')));
    assert.equal(await page.locator('#version-number').textContent(), hostVersion);
    assert.equal(await unloadProtected(page), false);
    assert.equal(await page.locator('#launcher input, #launcher select').count(), 0);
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
    assert.equal(await language.getAttribute('role'),'combobox');
    assert.equal(await language.getAttribute('aria-controls'),'language-list');
    assert.equal(await language.getAttribute('aria-expanded'),'false');
    assert.equal(await language.getAttribute('type'),'button');
    const choices = page.locator('#language-list [role="option"]');
    assert.deepEqual(await choices.evaluateAll(options => options.map(o => [o.dataset.value,o.lang])),
        [['zh-CN','zh-CN'],['ja-JP','ja-JP']]);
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
    const snowMoves = () => page.locator('.snowfall').evaluate(el => el.hasAttribute('data-active'));
    await page.emulateMedia({colorScheme:'light', reducedMotion:'no-preference'});
    const light = await palette();
    assert(await snowMoves());
    await page.locator('#language-label').click();
    const list = page.getByRole('listbox');
    await list.waitFor();
    const pickerColors = () => list.evaluate(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
    const pickerLight = await pickerColors();
    await page.emulateMedia({colorScheme:'dark', reducedMotion:'reduce'});
    // The launcher keeps one night palette regardless of the system scheme.
    assert.deepEqual(await palette(), light);
    // The snow canvas reacts to the media query change event.
    await page.waitForFunction(() => !document.querySelector('.snowfall').hasAttribute('data-active'));
    assert.deepEqual(await pickerColors(), pickerLight);
    assert(await list.evaluate(el => [el,document.querySelector('#language'),document.querySelector('.language-chevron'),...el.children].every(node => {
        const style = getComputedStyle(node);
        const durations = value => value.split(',').map(s => parseFloat(s) * (s.trim().endsWith('ms') ? 1 : 1000));
        const animation = style.animationName !== 'none' && durations(style.animationDuration).some(ms => ms > 1);
        const transition = /(^|,\s*)(all|transform)(,|$)/.test(style.transitionProperty) &&
            durations(style.transitionDuration).some(ms => ms > 1);
        return !animation && !transition;
    })));
    await page.locator('#language-label').click();
    assert(!await page.locator('#language-list').isVisible());
    await page.emulateMedia({colorScheme:'light', reducedMotion:'no-preference'});
    assert.deepEqual(await palette(), light);
    const manage = page.locator('#manage-saves'), saveDialog = page.locator('#save-manager');
    for (const [width,height] of [[3840,2160],[2560,1440],[1920,1080],[1440,900],[960,640],[844,390],[620,850],[390,844],[320,568]]) {
        await page.setViewportSize({width,height});
        await checkLauncherBounds(page, width, height);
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
    await checkLanguageKeyboard(page);
    assert.equal(await page.locator('html').getAttribute('lang'), 'ja-JP');
    assert.equal(await page.locator('#language-label').textContent(), 'ゲームの言語');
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
    await page.bringToFront();
    await start.click();
    await page.waitForFunction(() => !!window.fixture);
    assert.notEqual(await page.evaluate(() => window.fixtureAudioGesture), false);
    assert.equal(await peerTransfer(), false);
    assert.deepEqual(await page.evaluate(() => window.fixture.arguments), ['--language', 'ja-JP']);
    assert.deepEqual(manifestRequests,[override,override]);
    assert(!await page.locator('#launch-screen').isVisible());
    assert(!await page.locator('#status').isVisible());
    const desktopPanel = page.locator('#menu-panel');
    assert(await desktopPanel.isHidden());
    assert(await page.locator('#stage').evaluate(node => getComputedStyle(node).colorScheme === 'dark'));
    assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true);
    assert.equal(await unloadProtected(page), true);
    for (const [width, height] of [[960,640],[620,850],[1300,500],[1920,1080],[2560,1440],[3840,2160]]) {
        await page.setViewportSize({width,height});
        const rect = await page.locator('#canvas').boundingBox();
        assert(Math.abs(rect.x - (width - rect.width) / 2) < 1 && Math.abs(rect.y - (height - rect.height) / 2) < 1);
        assert(Math.abs(rect.width - Math.min(width, height * 16 / 9)) < 1);
        assert(Math.abs(rect.height - Math.min(height, width * 9 / 16)) < 1);
    }
    await page.setViewportSize({width:960,height:640});
    await page.mouse.move(30, 3);
    await desktopPanel.waitFor({state:'visible'});
    const pill = await desktopPanel.boundingBox();
    assert(pill.width < 960 && Math.abs(pill.x - (960 - pill.width) / 2) < 1);
    assert.equal(await page.locator('#game-menus nav > details').count(), 3);
    assert.deepEqual(await page.locator('#game-menus nav > details > summary').allTextContents(),
        ['画面設定','環境設定','システム']);
    assert.equal(await page.locator('nav button').count(), 3);
    const fullscreen = page.locator('#toggle-fullscreen'), portraitHint = page.locator('#portrait-hint');
    const supportsFullscreen = await page.evaluate(() => document.fullscreenEnabled ?? document.webkitFullscreenEnabled);
    if (supportsFullscreen) {
        assert.equal(await fullscreen.textContent(), '全画面');
        assert.equal(await portraitHint.textContent(), '画面の上端をタップし、「画面設定」で全画面に切り替えられます。');
        await fullscreen.click();
        await page.waitForFunction(() => (document.fullscreenElement || document.webkitFullscreenElement)?.id === 'stage');
        assert.equal(await fullscreen.textContent(), '全画面を終了');
        assert(await portraitHint.evaluate(el => el.hidden));
        await page.evaluate(() => window.fixture.wa2HostEvent('menu-bar','show'));
        await fullscreen.click();
        await page.waitForFunction(() => !(document.fullscreenElement || document.webkitFullscreenElement));
        assert.equal(await fullscreen.textContent(), '全画面');
        assert(!await portraitHint.evaluate(el => el.hidden));
        await page.evaluate(() => window.fixture.wa2HostEvent('menu-bar','show'));
    } else assert(await fullscreen.isHidden());
    const mute = page.getByRole('button', {name:'消音', exact:true});
    const backgroundMute = page.getByRole('checkbox', {name:'バックグラウンドで消音'});
    assert.equal(await mute.getAttribute('aria-pressed'), 'false');
    assert(!await backgroundMute.isChecked());
    const gain = () => page.evaluate(() => window.fixtureGain.gain.value);
    const setVisibility = hidden => page.evaluate(value => {
        if (value === null) delete document.hidden;
        else Object.defineProperty(document, 'hidden', {configurable:true, value});
        document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    assert.equal(await gain(), 1);
    assert.deepEqual(await page.evaluate(() => window.fixtureWakeLock), {requests:['screen'], held:1});
    await mute.click();
    assert.equal(await mute.getAttribute('aria-pressed'), 'true');
    assert.equal(await gain(), 0);
    assert.deepEqual(await page.evaluate(() => window.fixtureGain.gain.target), [0,2.5,.018]);
    assert(await mute.locator('.mute-cross').isVisible());
    assert(!await mute.locator('.sound-waves').isVisible());
    await setVisibility(true);
    assert.equal(await gain(), 0);
    await setVisibility(false);
    assert.equal(await gain(), 0);
    await mute.press('Space');
    assert.equal(await mute.getAttribute('aria-pressed'), 'false');
    assert.equal(await gain(), 1);
    assert(await mute.locator('.sound-waves').isVisible());
    await backgroundMute.check();
    assert.equal(await gain(), 1);
    await setVisibility(true);
    assert.equal(await page.evaluate(() => window.fixtureWakeLock.held), 0);
    assert.equal(await gain(), 0);
    await page.evaluate(() => { window.fixtureAudio.state = 'interrupted'; });
    await setVisibility(false);
    assert.equal(await gain(), 1);
    assert.deepEqual(await page.evaluate(() => window.fixtureGain.gain.target), [1,2.5,.018]);
    assert.deepEqual(await page.evaluate(() => window.fixtureWakeLock), {requests:['screen','screen','screen'], held:1});
    assert.deepEqual(await page.evaluate(() => [window.fixtureAudio.state, window.fixtureAudio.resumeAttempts]), ['running',2]);
    await setVisibility(true);
    await page.evaluate(() => Object.assign(window.fixtureAudio,{state:'suspended',blockResume:true}));
    await setVisibility(false);
    assert.deepEqual(await page.evaluate(() => [window.fixtureAudio.state, window.fixtureAudio.resumeAttempts]), ['suspended',3]);
    await page.evaluate(() => {
        window.fixtureAudio.blockResume = false;
        document.getElementById('canvas').dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch'}));
    });
    assert.deepEqual(await page.evaluate(() => [window.fixtureAudio.state, window.fixtureAudio.resumeAttempts]), ['running',4]);
    await page.evaluate(() => { delete document.hidden; });
    await page.keyboard.press('Escape');
    await page.mouse.move(31, 3);
    await desktopPanel.waitFor({state:'visible'});
    await page.locator('#game-menus summary').first().click();
    const leaf = page.locator('nav button').first();
    await page.mouse.move(620, 300);
    await page.waitForTimeout(230);
    assert(await leaf.isVisible());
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
        assert(await desktopPanel.isVisible());
        assert(await page.locator('nav summary').first().evaluate(node => node === document.activeElement));
    }
    await openByKeyboard();
    assert(await page.locator('nav summary').first().evaluate(node => node === document.activeElement));
    await page.keyboard.press('Escape');
    assert(await page.locator('#canvas').evaluate(node => node === document.activeElement));
    await openByKeyboard();
    await mute.click();
    await page.getByRole('button', {name:'起動設定に戻る', exact:true}).click();
    await nativeBar(page,'show');
    assert(!await desktopPanel.isVisible());
    await page.getByRole('button', {name:'いいえ', exact:true}).click();
    assert(!await page.locator('#launch-screen').isVisible());
    assert.equal(await unloadProtected(page), true);
    await page.waitForFunction(() => document.activeElement === document.querySelector('#canvas'));
    await openByKeyboard();
    await page.locator('#open-settings').click();
    await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'はい',exact:true}).click()]);
    await page.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert.equal(await unloadProtected(page), false);
    assert.equal(await page.evaluate(() => localStorage.getItem('wa2-mute-background')), '1');
    assert(await page.locator('#mute-background').isChecked());
    assert.equal(await page.evaluate(() => localStorage.getItem('wa2-muted')), '1');
    assert.equal(await page.locator('#toggle-mute').getAttribute('aria-pressed'), 'true');
    assert.equal(await languageValue(page),'ja-JP');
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
    await start.click();
    await page.waitForFunction(() => !!window.fixture);
    assert.equal(await gain(), 0);
    await page.close();

    const japanese = await pageFor({locale:'ja-JP', viewport:{width:960,height:640}});
    await japanese.goto(url);
    await japanese.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert.equal(await languageValue(japanese),'ja-JP');
    assert.equal(await japanese.evaluate(() => localStorage.getItem('wa2-language')),null);
    await japanese.locator('#language').click();
    await languageOption(japanese,'ja-JP').click();
    assert.equal(await japanese.evaluate(() => localStorage.getItem('wa2-language')),'ja-JP');
    await japanese.locator('#manage-saves').click();
    await japanese.waitForFunction(() => !document.querySelector('#close-saves').disabled);
    assert.equal(await japanese.evaluate(async () => {
        const dialog = document.getElementById('save-manager');
        const closed = new Promise(resolve => dialog.addEventListener('close', resolve, {once:true}));
        dialog.close();
        document.getElementById('language').focus();
        await closed;
        return document.activeElement.id;
    }), 'language');
    await japanese.context().close();

    // Measure the settled touch targets independently of the dock's entry animation.
    const touch = await pageFor({ locale:'ja-JP', viewport:{width:390,height:844}, deviceScaleFactor:2,
        hasTouch:true, isMobile:true, reducedMotion:'reduce' });
    await touch.addInitScript(() => Object.defineProperty(document, 'fullscreenEnabled', {value:false}));
    await touch.route('**/wa2-game.mjs', route => route.fulfill({contentType:'text/javascript', body:fakeModule.replace(
        '    ui.parent(1);', '    await new Promise(resolve => window.releaseFixtureParent = resolve);\n    ui.parent(1);'
    )}));
    await touch.goto(url);
    await touch.getByRole('button', {name:'ゲームを始める'}).waitFor();
    assert.equal(await touch.evaluate(() => localStorage.getItem('wa2-language')),null);
    assert.equal(await languageValue(touch),'ja-JP');
    assert.equal(await touch.locator('html').getAttribute('lang'),'ja-JP');
    assert.equal(await languageOption(touch,'en-US').count(),0);
    assert(await touch.locator('#touch-menu-hint').isVisible());
    await touch.setViewportSize({width:844,height:390});
    await checkLauncherBounds(touch, 844, 390);
    await touch.locator('#language').tap();
    await checkPickerBounds(touch);
    await languageOption(touch,'ja-JP').tap();
    await touch.setViewportSize({width:320,height:568});
    await touch.locator('#language').tap();
    await touch.getByRole('listbox').waitFor();
    await checkPickerBounds(touch);
    await languageOption(touch,'zh-CN').tap();
    assert.equal(await touch.locator('html').getAttribute('lang'),'zh-CN');
    assert(!await touch.locator('#language-list').isVisible());
    await touch.locator('#language').tap();
    await languageOption(touch,'ja-JP').tap();
    assert.equal(await touch.evaluate(() => localStorage.getItem('wa2-language')),'ja-JP');
    await touch.setViewportSize({width:390,height:844});
    await touch.locator('#manage-saves').tap();
    await touch.locator('#save-manager').waitFor({state:'visible'});
    await touch.locator('#close-saves').tap();
    await touch.locator('#save-manager').waitFor({state:'hidden'});
    await touch.locator('#start-game').tap();
    await touch.waitForFunction(() => !!window.releaseFixtureParent);
    assert.deepEqual(await touch.evaluate(() => window.fixture.arguments), ['--language', 'ja-JP']);
    assert.equal(manifestRequests.at(-1),'/assets/manifest.json');
    assert(!await touch.locator('#touch-menu-hint').isVisible());
    const panel = touch.locator('#menu-panel'), title = panel.locator('nav > details > summary');
    assert(await panel.isHidden());
    await touch.touchscreen.tap(150,3);
    assert(await touch.locator('#touch-secondary').isVisible());
    assert(await touch.locator('#touch-secondary').isDisabled());
    await touch.evaluate(() => window.releaseFixtureParent());
    assert(await touch.locator('#touch-secondary').isEnabled());
    await touch.locator('#menu-dismiss').evaluate(button => button.click());
    for (const width of [320,390]) {
        await touch.setViewportSize({width,height:844});
        assert(await touch.locator('#menu-toggle').evaluate(el => getComputedStyle(el).opacity === '0'));
        for (let i=0; i<3; ++i) {
            await touch.touchscreen.tap(Math.round(width/2),3);
            assert(await touch.locator('#toggle-fullscreen').isHidden());
            const positions = await title.evaluateAll(titles => titles.map(el => {
                const box=el.getBoundingClientRect(), text=document.createRange();
                text.selectNodeContents(el.querySelector('.wa2-menu-caption'));
                return {y:box.y, right:box.right, w:box.width, h:box.height, lines:text.getClientRects().length,
                    target:el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2))};
            }));
            assert.equal(positions.length,3);
            assert(positions.every(p=>p.y===positions[0].y && p.right<=width && p.w>=44 && p.h>=44 && p.lines===1 && p.target), JSON.stringify(positions));
            await title.nth(i).tap();
            await panel.locator('nav > details[open] button').tap();
            assert.equal(await touch.evaluate(() => window.lastCommand),41+i);
            assert(!await panel.isVisible());
        }
    }
    await touch.touchscreen.tap(150,3);
    await touch.locator('#background-audio').tap();
    assert(await touch.locator('#mute-background').isChecked());
    assert(await panel.isHidden());
    for (const muted of [true,false]) {
        await touch.touchscreen.tap(150,3);
        const mute = touch.locator('#toggle-mute');
        const target = await mute.boundingBox();
        assert(target.width >= 44 && target.height >= 44);
        await mute.tap();
        assert.equal(await mute.getAttribute('aria-pressed'), String(muted));
        assert.equal(await touch.evaluate(() => window.fixtureGain.gain.value), muted ? 0 : 1);
        assert(await panel.isHidden());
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
    assert.equal(await languageValue(production),'zh-CN');
    assert.equal(await languageOption(production,'uk-UA').count(),0);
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
    assert.equal(await languageValue(production),'uk-UA');
    assert.equal(await production.locator('#toggle-fullscreen').textContent(),'На весь екран');
    await production.setViewportSize({width:320,height:568});
    await checkLauncherBounds(production, 320, 568);
    await production.locator('#language').click();
    await production.getByRole('listbox').waitFor();
    assert.equal(await production.getByRole('option').count(),4);
    await checkPickerBounds(production);
    await production.locator('#language').press('Home');
    await checkPickerBounds(production);
    await production.locator('#language').press('End');
    await checkPickerBounds(production);
    await production.locator('#language').press('e');
    assert.equal(await production.locator('#language-list [data-active]').getAttribute('data-value'),'en-US');
    assert.equal(await languageValue(production),'uk-UA');
    await production.locator('#language').press('Space');
    assert.equal(await production.locator('html').getAttribute('lang'),'en-US');
    assert.equal(await production.locator('#start-label').textContent(),'Start game');
    assert.equal(await production.locator('#menu-toggle').textContent(),'Game menu');
    assert.equal(await production.locator('#toggle-fullscreen').textContent(),'Fullscreen');
    await checkLauncherBounds(production, 320, 568);
    await production.getByRole('button', {name:'Start game'}).click();
    await production.waitForFunction(() => !!window.fixture);
    assert.equal(await unloadProtected(production), true);
    await production.evaluate(() => window.fixture.onAbort('Fixture failure'));
    await production.getByRole('button', {name:'Back to launcher'}).waitFor();
    assert.equal(await unloadProtected(production), false);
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
    const startup = await pageFor({locale:'zh-CN', viewport:{width:844,height:390}});
    await checkStartupProgress(startup);
    await startup.context().close();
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
    assert(await boot.locator('.title-scene').evaluate(scene =>
        getComputedStyle(scene).backgroundImage.includes('/winter-studio.webp')));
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
    assert.deepEqual(optionalRequests, [], 'The default site must not fetch cloud APIs or startup files');
    console.log('Passed localized launch and menus, responsive fit, fullscreen shortcut, unload protection, manual and background mute, OPFS exit and mobile gestures.');
} finally {
    await browser?.close();
    for (const context of persistentContexts) await context.close();
    if (profileRoot) await rm(profileRoot,{recursive:true,force:true});
    if (secureServer) await new Promise(ok => secureServer.close(ok));
    if (tlsRoot) await rm(tlsRoot,{recursive:true,force:true});
    await new Promise(ok => server.close(ok));
    await rm(fixtureSite, {recursive:true,force:true});
}
