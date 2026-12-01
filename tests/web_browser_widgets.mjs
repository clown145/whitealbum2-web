// Exercise synthetic dialog/menu events on a blank page, without a game or a screen capture.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const requireDeps = createRequire(resolve('build/web-test-deps/package.json'));
const { chromium, webkit } = requireDeps('playwright-core');
const moduleUrl = contents => 'data:text/javascript;base64,' + Buffer.from(contents).toString('base64');
const moduleSource = name => readFile(new URL('../platform/web/' + name + '.mjs', import.meta.url), 'utf8');
const labelsUrl = moduleUrl(await moduleSource('widget-labels'));
const source = (await moduleSource('browser-widgets')).replace('./widget-labels.mjs', labelsUrl);
const menuSource = (await moduleSource('window-menu')).replace('./widget-labels.mjs', labelsUrl);
const engine = process.env.WEBKIT === '1' ? webkit : chromium;
const browser = await engine.launch({ headless: true, ...(engine === chromium && {executablePath: process.env.CHROME_BIN || undefined}) });
try {
  const page = await browser.newPage({viewport:{width:844,height:390},isMobile:true,hasTouch:true});
  const result = await page.evaluate(async source => {
    const adapter = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
    const mount = document.body.appendChild(document.createElement('section'));
    const ui = adapter.createBrowserWidgets(mount);
    const events = [];
    const answers = [];
    ui.connect((...args) => events.push(args), result => answers.push(result));
    const common = { type: '#128', style: 0, visible: true, enabled: true, bounds: [0, 0, 40, 12],
      check: 0, items: [], selection: -1, minimum: 1, maximum: 10, position: 5, text: '' };
    const model = { token: 7, visible: true, title: 'Fixture', width: 80, height: 60, controls: [
      { ...common, id: 1, token: 101, text: '&OK', style: 1 },
      { ...common, id: 4, token: 104, type: '#129', text: 'initial' },
      { ...common, id: 5, token: 105, type: '#131', items: ['first', 'second'] },
      { ...common, id: 6, token: 106, style: 3, text: 'check' },
      { ...common, id: 8, token: 108, type: 'msctls_trackbar32' },
    ] };
    ui.create(7, model);
    const edit = mount.querySelector('input[type=text]');
    ui.focus(104);
    const focused = document.activeElement === edit;
    edit.value = '漢字🌙';
    edit.dispatchEvent(new Event('input'));
    const list = mount.querySelector('select');
    list.selectedIndex = 1;
    list.dispatchEvent(new Event('change'));
    mount.querySelector('input[type=checkbox]').click();
    const slider = mount.querySelector('input[type=range]');
    slider.value = '8';
    slider.dispatchEvent(new Event('change'));
    model.controls[1].text = edit.value;
    ui.update(7, model);
    const keepsEdit = mount.querySelector('input[type=text]') === edit;
    edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    ui.menu(9, [{ id: 0, type: 0, state: 0, text: '&Menu', children: [
      { id: 42, type: 0, state: 0, text: 'Go', children: [] },
      { id: 43, type: 0, state: 1, text: 'Disabled', children: [] },
    ] }]);
    for (const button of mount.querySelectorAll('nav button')) button.click();
    let unsupported = false;
    try { ui.create(10, { ...model, token: 10, controls: [{ ...common, token: 109, type: 'foo' }] }); }
    catch (error) { unsupported = String(error).includes('Unsupported'); }
    ui.messageBox(0x103, {title: 'Confirmation', text: '選択'});
    const box = mount.querySelector('dialog:modal');
    const defaultAnswer = document.activeElement.textContent;
    box.querySelectorAll('button')[1].click();
    ui.messageBox(1, {title: 'Cancel', text: 'fixture'});
    mount.querySelector('dialog:modal').dispatchEvent(new Event('cancel', {cancelable: true}));
    ui.messageBox(0, {title: 'Disconnect', text: 'fixture'});
    ui.dispose();
    return { events, answers, defaultAnswer, unsupported, focused, keepsEdit, children: mount.children.length };
  }, source);
  assert.equal(result.focused, true);
  assert.equal(result.keepsEdit, true);
  assert.equal(result.unsupported, true);
  assert.equal(result.children, 0);
  assert.equal(result.defaultAnswer, '否');
  assert.deepEqual(result.answers, [7, 2, -1]);
  assert.deepEqual(result.events, [
    [1,7,0,0,0,4,0,'漢字🌙'], [0,7,0x111,0x3000004,104,0,0,''],
    [2,7,0,0,0,5,1,''], [0,7,0x111,0x10005,105,0,0,''],
    [4,7,0,0,0,6,1,''], [0,7,0x111,6,106,0,0,''],
    [3,7,0,0,0,8,8,''], [0,7,0x114,0x80008,108,0,0,''],
    [0,7,0x111,1,101,0,0,''], [0,7,0x10,0,0,0,0,''], [0,9,0x111,42,0,0,0,''],
  ]);
  const localized = await page.evaluate(async source => {
    const {createBrowserWidgets} = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
    const mount = document.body.appendChild(document.createElement('div'));
    const seen = [];
    for (const lang of ['ja-JP', 'en-US', 'uk-UA']) {
      const ui = createBrowserWidgets(mount, undefined, lang);
      ui.connect(() => {}, () => {});
      ui.menu(5, [{id:0, type:0, state:0, text:'画面设置(&V)', children:[
        {id:40002, type:0, state:0, text:'全屏模式', children:[]},
        {id:81234, type:0, state:0, text:'A && B', children:[]},
      ]}]);
      ui.messageBox(4, {title:'结束游戏　', text:'确定要结束游戏吗？　　'});
      seen.push([mount.querySelector('nav').getAttribute('aria-label'), mount.querySelector('summary').textContent,
        ...Array.from(mount.querySelectorAll('nav button, dialog h2, dialog p, dialog button'), el => el.textContent)]);
      ui.dispose();
    }
    mount.remove();
    return seen;
  }, source);
  assert.deepEqual(localized, [
    ['ゲームメニュー', '画面設定', 'フルスクリーン', 'A & B', 'ゲームの終了', 'ゲームを終了しますか？', 'はい', 'いいえ'],
    ['Game menu', 'Display', 'Fullscreen', 'A & B', 'Quit game', 'Quit the game?', 'Yes', 'No'],
    ['Меню гри', 'Екран', 'На весь екран', 'A & B', 'Вихід із гри', 'Вийти з гри?', 'Так', 'Ні'],
  ]);
  const origin = 'http://localhost/window-menu-test';
  // Install on navigation. Playwright's evaluate() can grant transient activation.
  function setUpWindowMenu(createBrowserWidgets, browserWindowMenu) {
    const stage = document.querySelector('#stage'), canvas = stage.querySelector('canvas');
    const variant = new URL(location.href).searchParams.get('variant');
    const state = window.winTest = {events:[], notices:[], requests:0, taps:0, leaked:0};
    const enter = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (enter) {
      stage.requestFullscreen = function() {
        ++state.requests;
        if (variant === 'denied') return Promise.reject(new DOMException('Fixture denial', 'NotAllowedError'));
        return enter.call(this);
      };
    }
    if (variant === 'unsupported') Object.defineProperty(document, 'fullscreenEnabled', {value:false});
    const ui = createBrowserWidgets(document.querySelector('#widgets'), (send,changed) =>
      browserWindowMenu(stage,send,note => state.notices.push(note),changed));
    const leaf = (id,text,flags=0) => ({id,text,type:0,state:flags,children:[]});
    const group = (text,flags,children) => ({id:0xffffffff,text,type:0,state:flags,children});
    // RT_MENU 104 uses an anonymous window-mode popup. The guest grays the
    // active mode separately from the last checked size, including in fullscreen.
    state.paint = (guestFull, guestSize) => ui.menu(7,[
      group('画面设置(&V)',0,[
        leaf(40002,'全屏模式(&F)',guestFull ? 1 : 0),
        group('窗口模式(&W)',guestFull === false ? 3 : 0,
          [[40004,'1280 × 720'],[40059,'1024 × 576'],[40061,'800 × 450']].map(([id,text]) =>
            leaf(id,text,id === guestSize ? 8 : 0))),
        leaf(9900,'不可用的游戏选项',guestFull === null ? 0 : 3),
      ]),
      group('环境设置(&E)',0,[leaf(9901,'环境选项')]),
      group('系统(&S)',0,[leaf(40068,'Return to title'),leaf(40001,'Exit')]),
      group('帮助(&H)',0,[leaf(9902,'帮助选项')]),
    ]);
    ui.connect((kind,owner,message,id) => {
      state.events.push([owner,message,id]);
      if (message === 0x111) ui.nativeCommand(owner,id);
    });
    ui.parent(7);
    state.paint(null,0);
    if (variant !== 'observed-start') {
      ui.presentationMode(false);
      ui.presentationMode(false);
    }
    // Main publishes a flag-free template before it restores the checked
    // window size from its settings. The first model cannot identify a size.
    setTimeout(() => {
      state.paint(true,variant === 'default-size' ? 40004 : 40059);
      if (variant === 'observed-start') {
        // Production trace: RT_MENU marks 40002 disabled and 40059 checked,
        // then the first D3D presentation reports a windowed device.
        ui.presentationMode(true);
        ui.presentationMode(true);
      }
      state.ready = true;
    },0);
    state.ui = ui;
    canvas.onpointerup = () => ++state.taps;
    canvas.addEventListener('keydown', event => {
      if (event.key === 'Enter') ++state.leaked;
    });
    for (const [button,id] of [['options-full',40002],['options-window',40061]]) {
      document.getElementById(button).onclick = () => setTimeout(() => {
        ui.nativeCommand(7,id);
        ui.presentationMode(id !== 40002);
        state.lastOption = id;
      },0);
    }
  }
  await page.route(origin + '**', route => route.fulfill({contentType:'text/html; charset=utf-8',body:[
    '<meta name="viewport" content="width=device-width"><section id="stage">',
    '<canvas tabindex="0"></canvas><div id="widgets"><div id="menu-panel"><div id="game-menus"></div></div></div>',
    '<button id="options-full">OPTIONS Full</button><button id="options-window">OPTIONS Window</button></section>',
    '<script type="module">import {createBrowserWidgets} from "' + moduleUrl(source) + '";',
    'import {browserWindowMenu} from "' + moduleUrl(menuSource) + '";',
    '(' + setUpWindowMenu.toString() + ')(createBrowserWidgets,browserWindowMenu);</script>',
  ].join('\n')}));
  const openFixture = async variant => {
    await page.goto(origin + '?variant=' + variant);
    await page.waitForFunction(() => window.winTest?.ready);
  };
  async function inMode(full) {
    await page.waitForFunction(expected =>
      ((document.fullscreenElement || document.webkitFullscreenElement) === document.querySelector('#stage')) === expected,
    full,{timeout:5000});
  }
  const commands = async ids => {
    await page.waitForFunction(n => window.winTest.events.length >= n, ids.length,{timeout:4000});
    assert.deepEqual(await page.evaluate(() => window.winTest.events), ids.map(id=>[7,0x111,id]));
  };
  const expand = async summary => {
    assert.equal(await summary.count(),1,'Expected an expandable submenu');
    assert(await summary.isVisible(),'Expected available submenu: ' + await summary.textContent());
    if (!await summary.evaluate(el=>el.parentElement.open)) await summary.tap();
  };
  const display = page.locator('nav summary').filter({hasText:'画面设置'});
  const windowMode = page.locator('nav summary').filter({hasText:'窗口模式'});
  const fullButton = page.getByRole('button',{name:/全屏模式/});
  const sizeButtons = new Map([ [40004,/1280 × 720/], [40059,/1024 × 576/], [40061,/800 × 450/] ]
    .map(([id,name])=>[id,page.getByRole('button',{name})]));
  async function checked(item,expected) {
    assert(await item.isVisible());
    assert.equal((await item.textContent()).trimStart().startsWith('✓'),expected,await item.textContent());
  }
  async function appearance(full,size,supportsFull=true) {
    await inMode(full);
    await expand(display);
    await checked(fullButton,full);
    assert.equal(await fullButton.isEnabled(),supportsFull && !full);
    await checked(windowMode,!full);
    await expand(windowMode);
    for (const [id,button] of sizeButtons) {
      await checked(button,!full && id===size);
      if (id !== size) assert(await button.isEnabled());
    }
    assert(await page.getByRole('button',{name:'不可用的游戏选项'}).isDisabled());
  }
  const repaint = (guestFull,oldSize) => page.evaluate(([full,size]) => window.winTest.paint(full,size),[guestFull,oldSize]);
  async function coldStart(variant,expectedSize,supportsFull) {
    await openFixture(variant);
    supportsFull ??= await page.evaluate(() => !!(document.fullscreenEnabled ?? document.webkitFullscreenEnabled));
    await commands([expectedSize]);
    assert.equal(await page.locator('.wa2-fullscreen-choice,.wa2-window-prompt').count(),0);
    const canvas = page.locator('canvas');
    await canvas.tap(); await canvas.tap(); await canvas.focus(); await page.keyboard.press('Space');
    await appearance(false,expectedSize,supportsFull);
    assert.deepEqual(await page.locator('#stage').evaluate(stage =>
      ['width','height'].map(axis=>stage.style.getPropertyValue('--wa2-window-'+axis))),['','']);
    assert.deepEqual(await page.evaluate(() => [window.winTest.requests,window.winTest.taps]),[0,2]);
    await commands([expectedSize]);
    return supportsFull;
  }
  const supported = await coldStart('default-size',40004);
  await coldStart('observed-start',40059,supported);
  await coldStart('saved',40059,supported);
  if (supported) {
    const expected = [40059];
    const sent = id => { expected.push(id); return commands(expected); };
    await fullButton.tap(); await inMode(true); await sent(40002);
    await appearance(true,40059);
    await repaint(false,40059); await appearance(true,40059);
    await sizeButtons.get(40061).tap(); await inMode(false); await sent(40061);
    await repaint(true,40059); await appearance(false,40061);
    assert.equal(await page.locator('#stage').evaluate(el=>el.style.getPropertyValue('--wa2-window-width')),'800px');
    await sizeButtons.get(40004).tap(); await sent(40004); await appearance(false,40004);
    await page.locator('canvas').focus(); await page.keyboard.press('Alt+Enter');
    await inMode(true); await sent(40002); await appearance(true,40004);
    // A browser exit uses the same fullscreenchange path as a browser-handled Escape.
    await page.evaluate(() => (document.exitFullscreen || document.webkitExitFullscreen).call(document));
    await inMode(false); await sent(40004); await appearance(false,40004);
    await sizeButtons.get(40059).tap(); await sent(40059); await appearance(false,40059);
    await page.locator('canvas').focus(); await page.keyboard.press('Alt+Enter');
    await inMode(true); await sent(40002);
    await page.keyboard.press('Alt+Enter'); await inMode(false); await sent(40059);
    await page.locator('#options-full').tap(); await inMode(true); await appearance(true,40059);
    await page.locator('#options-window').tap(); await inMode(false); await appearance(false,40061);
    await commands(expected); // The in-game OPTIONS handler already issued both commands.
    const system = page.locator('nav summary').filter({hasText:'系统'});
    await expand(system); await page.getByRole('button',{name:'Return to title'}).click(); await sent(40068);
    await expand(system); await page.getByRole('button',{name:'Exit'}).click(); await sent(40001);
    assert(await page.evaluate(()=>window.winTest.ui.offerLeafHomepage()));
    const official = page.getByRole('link',{name:'打开 Leaf 官方网站'});
    assert.equal(await official.getAttribute('href'),'https://leaf.aquaplus.jp/');
    assert.equal(await official.getAttribute('target'),'_blank');
    assert.match(await official.getAttribute('rel'),/noopener/);
    await page.getByRole('button',{name:'关闭'}).click(); assert.equal(await official.count(),0);
    const ended = await page.evaluate(() => {
      const {ui,events,leaked,notices}=window.winTest;
      ui.requestClose(); ui.dispose(); return {events,leaked,notices};
    });
    assert.deepEqual(ended,{events:[...expected.map(id=>[7,0x111,id]),[7,0x10,0]],leaked:0,notices:[]});

    // Inject a rejected request into the real document. Its fullscreen element
    // remains the authority, including after another stale guest menu snapshot.
    await coldStart('denied',40059,true);
    await fullButton.tap();
    await page.waitForFunction(()=>window.winTest.notices.length>0);
    await repaint(true,40059); await appearance(false,40059); await commands([40059]);
    await page.locator('#options-full').tap();
    await page.waitForFunction(()=>window.winTest.lastOption===40002);
    await commands([40059,40059]); await appearance(false,40059);
    assert.equal(await page.evaluate(()=>window.winTest.requests),2);
    assert.equal(await page.locator('.wa2-fullscreen-choice,.wa2-window-prompt').count(),0);
  }
  await coldStart('unsupported',40059,false);
  await page.locator('#options-full').tap();
  await page.waitForFunction(()=>window.winTest.lastOption===40002);
  await commands([40059,40059]); await appearance(false,40059,false);
  assert.equal(await page.evaluate(()=>window.winTest.requests),0);
  assert(await page.evaluate(()=>window.winTest.notices.some(note=>note.includes('不支持全屏'))));
  console.log('Passed cold window startup, ordinary game input, visible RT_MENU state, stale snapshots and unavailable fullscreen.' +
    (supported ? ' Real fullscreen entry, browser exit, Alt+Enter, OPTIONS, all three window sizes and request denial passed.' :
      ' This browser reported element fullscreen unavailable.'));
} finally {
  await browser.close();
}
