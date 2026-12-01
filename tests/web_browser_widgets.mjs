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
const styles = await readFile(new URL('../hosts/web-game/game.css', import.meta.url), 'utf8');
const engine = process.env.WEBKIT === '1' ? webkit : chromium;
const browser = await engine.launch({ headless: true, ...(engine === chromium && {executablePath: process.env.CHROME_BIN || undefined}) });
try {
  const page = await browser.newPage({viewport:{width:844,height:390},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  await page.setContent('<meta name="viewport" content="width=device-width"><div id="stage"><section id="wa2-widgets"></section></div>');
  await page.addStyleTag({content:styles});
  const result = await page.evaluate(async source => {
    const adapter = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
    const mount = document.querySelector('#wa2-widgets');
    const ui = adapter.createBrowserWidgets(mount);
    const events = [];
    const answers = [];
    ui.connect((...args) => events.push(args), result => answers.push(result));
    const common = { type: '#128', style: 0, visible: true, enabled: true, bounds: [0, 0, 40, 12],
      check: 0, items: [], selection: -1, minimum: 1, maximum: 10, position: 5, text: '' };
    const model = { token: 7, visible: true, title: 'Fixture', width: 80, height: 60, controls: [
      { ...common, id: 1, token: 101, text: '&OK', style: 1, bounds: [0, 48, 40, 12] },
      { ...common, id: 4, token: 104, type: '#129', text: 'initial', bounds: [0, 0, 32, 12] },
      { ...common, id: 5, token: 105, type: '#131', items: ['first', 'second'], bounds: [36, 0, 40, 12] },
      { ...common, id: 6, token: 106, style: 3, text: 'check', bounds: [0, 12, 40, 12] },
      { ...common, id: 9, token: 109, type: '#130', text: 'Music', bounds: [0, 24, 34, 12] },
      { ...common, id: 8, token: 108, type: 'msctls_trackbar32', bounds: [36, 24, 40, 12] },
      { ...common, id: 10, token: 110, type: 'msctls_trackbar32', style: 2, text:'Voice',
        minimum: 0, maximum: 100, position: 25, bounds: [60, 38, 16, 22] },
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
    const [slider, vertical] = mount.querySelectorAll('input[type=range]');
    const readout = () => [slider,vertical].map(input => [input.parentElement.querySelector('output').textContent,
      input.getAttribute('aria-valuetext'), input.getAttribute('aria-label')]);
    const valuesBefore = readout();
    slider.value = '8';
    slider.dispatchEvent(new Event('input'));
    const valuesAfter = readout();
    slider.dispatchEvent(new Event('change'));
    ui.focus(108);
    const sliderFocus = document.activeElement === slider;
    const sliderHeight = slider.getBoundingClientRect().height;
    const modelDialog = mount.querySelector('.wa2-model-dialog');
    const appearance = node => {
      const style = getComputedStyle(node);
      return [style.colorScheme, style.backgroundColor,
        style.backdropFilter || style.getPropertyValue('-webkit-backdrop-filter')];
    };
    const modelAppearance = appearance(modelDialog);
    const modelBounds = modelDialog.querySelector('.wa2-dialog-viewport > div').getBoundingClientRect();
    model.controls[1].text = edit.value;
    model.controls[6].position = 72;
    ui.update(7, model);
    const valuesUpdated = readout();
    const keepsEdit = mount.querySelector('input[type=text]') === edit;
    edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    ui.menu(9, [{ id: 0, type: 0, state: 0, text: '&Menu', children: [
      { id: 42, type: 0, state: 0, text: 'Go', children: [] },
      { id: 43, type: 0, state: 1, text: 'Disabled', children: [] },
    ] }]);
    for (const button of mount.querySelectorAll('nav button')) button.click();
    let unsupported = false;
    try { ui.create(10, { ...model, token: 10, controls: [{ ...common, token: 111, type: 'foo' }] }); }
    catch (error) { unsupported = String(error).includes('Unsupported'); }
    ui.messageBox(0x103, {title: 'Confirmation', text: '選択'});
    const box = mount.querySelector('dialog:modal');
    const defaultAnswer = document.activeElement.textContent;
    const modalAppearance = appearance(box);
    const answerHeight = box.querySelector('button[data-default]').getBoundingClientRect().height;
    box.querySelectorAll('button')[1].click();
    ui.messageBox(1, {title: 'Cancel', text: 'fixture'});
    mount.querySelector('dialog:modal').dispatchEvent(new Event('cancel', {cancelable: true}));
    ui.messageBox(0, {title: 'Disconnect', text: 'fixture'});
    ui.dispose();
    return { events, answers, defaultAnswer, unsupported, focused, keepsEdit, children: mount.children.length,
      valuesBefore, valuesAfter, valuesUpdated, sliderFocus, sliderHeight, modelAppearance, modalAppearance,
      modelBounds: [modelBounds.width, modelBounds.height], answerHeight, orientation: vertical.getAttribute('aria-orientation') };
  }, source);
  assert.equal(result.focused, true);
  assert.equal(result.keepsEdit, true);
  assert.equal(result.unsupported, true);
  assert.equal(result.children, 0);
  assert.equal(result.defaultAnswer, '否');
  assert.deepEqual(result.valuesBefore, [['5','5','Music'], ['25%','25%','Voice']]);
  assert.deepEqual(result.valuesAfter, [['8','8','Music'], ['25%','25%','Voice']]);
  assert.deepEqual(result.valuesUpdated, [['5','5','Music'], ['72%','72%','Voice']]);
  assert.equal(result.sliderFocus, true);
  assert.equal(result.orientation, 'vertical');
  assert(result.sliderHeight >= 24);
  assert(result.answerHeight >= 44);
  assert.equal(result.modelAppearance[0], 'dark');
  assert.match(result.modelAppearance[1], /(?:\/|,)\s*0\.9\d*\)/);
  assert.match(result.modelAppearance[2], /blur\(18px\).*saturate\(1\.4\)/);
  assert.deepEqual(result.modalAppearance, result.modelAppearance);
  assert.deepEqual(result.modelBounds, [160, 120]);
  assert.deepEqual(result.answers, [7, 2, -1]);
  assert.deepEqual(result.events, [
    [1,7,0,0,0,4,0,'漢字🌙'], [0,7,0x111,0x3000004,104,0,0,''],
    [2,7,0,0,0,5,1,''], [0,7,0x111,0x10005,105,0,0,''],
    [4,7,0,0,0,6,1,''], [0,7,0x111,6,106,0,0,''],
    [3,7,0,0,0,8,8,''], [0,7,0x114,0x80005,108,0,0,''],
    [3,7,0,0,0,8,8,''], [0,7,0x114,0x80008,108,0,0,''],
    [0,7,0x111,1,101,0,0,''], [0,7,0x10,0,0,0,0,''], [0,9,0x111,42,0,0,0,''],
  ]);
  // Exercise both known slider templates with synthetic captions and values.
  for (const [viewport, volume] of [[{width:844,height:390}, true], [{width:320,height:568}, false]]) {
    await page.setViewportSize(viewport);
    const settings = await page.evaluate(async ({source, volume}) => {
      const {createBrowserWidgets} = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
      const mount = document.querySelector('#wa2-widgets');
      const ui = createBrowserWidgets(mount, undefined, volume ? 'ja-JP' : 'uk-UA');
      const events = [];
      ui.connect((...args) => events.push(args));
      const common = { type: '#128', style: 0, visible: true, enabled: true, check: 0, items: [], selection: -1,
        minimum: 10, maximum: 210, position: 110, text: '' };
      const control = (token, id, type, style, bounds, text) => ({ ...common, token, id, type, style, bounds, text });
      const model = { title: 'Localized settings', width: 250, height: 119, visible: true, controls: [
        control(201, 1, '#128', 1, [140, 102, 48, 14], 'OK'),
        control(202, 2, '#128', 0, [193, 102, 48, 14], 'Cancel'),
        control(203, 0xffffffff, '#130', 0, [101, 3, 12, 8], 'Min'),
        control(204, 0xffffffff, '#130', 0, [226, 3, 16, 8], 'Max'),
      ] };
      for (let i = 0; i < 4; ++i) {
        const y = 15 + i * 20;
        model.controls.push(control(211 + i, 1005 + i, 'msctls_trackbar32', 9, [100, y, 144, 12], ''));
        model.controls.push(control(221 + i, volume ? 1010 + i : 0xffffffff,
          volume ? '#128' : '#130', volume ? 3 : 0, [5, y + 4, 97, 8], `Label ${i}`));
      }
      ui.create(23, model);
      const dialog = mount.querySelector('.wa2-model-dialog');
      const viewport = dialog.querySelector('.wa2-dialog-viewport');
      const slider = dialog.querySelector('input[type=range]');
      const first = slider.closest('.wa2-setting-row');
      const actions = dialog.querySelector('.wa2-model-actions');
      const value = () => [slider.nextElementSibling.textContent, slider.getAttribute('aria-valuetext'),
        slider.style.getPropertyValue('--range-fill')];
      const initial = value();
      const focus = () => slider === document.activeElement;
      ui.focus(211);
      slider.value = '-100';
      slider.dispatchEvent(new Event('input'));
      const minimum = value();
      slider.value = '999';
      slider.dispatchEvent(new Event('change'));
      const maximum = value();
      model.controls[4].position = 142;
      ui.update(23, model);
      const updated = value();
      const keptFocus = focus();
      const named = slider.getAttribute('aria-label');
      if (volume) first.querySelector('input[type=checkbox]').click();
      model.controls[4].maximum = model.controls[4].minimum = model.controls[4].position = 12;
      ui.update(23, model);
      const constant = value();
      const geometry = dialog.getBoundingClientRect();
      const values = {
        layout: dialog.dataset.layout, rowDisplay: getComputedStyle(first).display,
        scale: dialog.querySelector('.wa2-setting-scale').textContent,
        hasCheck: !!first.querySelector('input[type=checkbox]'),
        height: slider.getBoundingClientRect().height, actionHeight: actions.firstElementChild.getBoundingClientRect().height,
        fits: geometry.left >= 0 && geometry.right <= innerWidth && geometry.top >= 0 && geometry.bottom <= innerHeight &&
          viewport.scrollWidth <= viewport.clientWidth + 1,
        initial, minimum, maximum, updated, constant, keptFocus, named,
      };
      actions.firstElementChild.click();
      return {...values, events, destroyed: (ui.destroy(23), mount.querySelector('dialog') === null)};
    }, {source, volume});
    assert.equal(settings.layout, 'settings');
    assert.equal(settings.rowDisplay, 'grid');
    assert.equal(settings.scale, 'MinMax');
    assert.equal(settings.hasCheck, volume);
    assert(settings.height >= 44);
    assert(settings.actionHeight >= 44);
    assert(settings.fits);
    assert(settings.keptFocus);
    assert(settings.destroyed);
    assert.equal(settings.named, 'Label 0');
    for (const [key, text] of [['initial','50%'], ['minimum','0%'], ['maximum','100%'], ['updated','66%'], ['constant','0%']]) {
      assert.deepEqual(settings[key], [text, text, text]);
    }
    assert.deepEqual(settings.events, [
      [3,23,0,0,0,1005,10,''], [0,23,0x114,0xA0005,211,0,0,''],
      [3,23,0,0,0,1005,210,''], [0,23,0x114,0xD20008,211,0,0,''],
      ...(volume ? [[4,23,0,0,0,1010,1,''], [0,23,0x111,1010,221,0,0,'']] : []),
      [0,23,0x111,1,201,0,0,''],
    ]);
  }
  await page.setViewportSize({width:844,height:390});
  const localized = await page.evaluate(async source => {
    const {createBrowserWidgets} = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
    const mount = document.body.appendChild(document.createElement('div'));
    const seen = [];
    for (const lang of ['zh-CN', 'ja-JP', 'en-US', 'uk-UA']) {
      const ui = createBrowserWidgets(mount, undefined, lang);
      ui.connect(() => {}, () => {});
      ui.menu(5, [{id:0, type:0, state:0, text:'画面设置(&V)', children:[
        {id:40002, type:0, state:0, text:'全屏模式', children:[]},
        {id:40004, type:0, state:0, text:'1280x720（推荐）', children:[]},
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
    ['游戏菜单', '画面设置(V)', '全屏模式', '适应窗口（最大化）', 'A & B', '结束游戏　', '确定要结束游戏吗？　　', '是', '否'],
    ['ゲームメニュー', '画面設定', 'フルスクリーン', 'ウィンドウに合わせる（最大）', 'A & B', 'ゲームの終了', 'ゲームを終了しますか？', 'はい', 'いいえ'],
    ['Game menu', 'Display', 'Fullscreen', 'Fit window (maximum)', 'A & B', 'Quit game', 'Quit the game?', 'Yes', 'No'],
    ['Меню гри', 'Екран', 'На весь екран', 'За розміром вікна (максимум)', 'A & B', 'Вихід із гри', 'Вийти з гри?', 'Так', 'Ні'],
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
    const separator = () => ({...leaf(0,''), type:0x800});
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
      group('环境设置(&E)',0,[leaf(9901,'环境选项'),separator(),group('D3D设置（需重启）',0,[
        group('垂直同步',0,[leaf(40044,'同步'),leaf(40042,'不同步')]),
        group('纹理插值',0,[leaf(40054,'仅线性插值'),leaf(40055,'最高品质')]),
        group('渲染目标',0,[leaf(40066,'渲染'),leaf(40067,'不渲染')]),
      ])]),
      group('系统(&S)',0,[leaf(40068,'Return to title'),separator(),leaf(40001,'Exit')]),
      group('帮助(&H)',0,[leaf(40025,'版本信息'),leaf(40026,'运行环境'),leaf(40027,'Leaf公式HP')]),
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
      state.paint(variant !== 'default-size',variant === 'default-size' ? 40004 : 40059);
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
  const fullButton = page.getByRole('button',{name:/全屏模式/});
  const fitButton = page.getByRole('button',{name:/适应窗口（最大化）/});
  async function checked(item,expected) {
    assert(await item.isVisible());
    const icon = item.locator('svg.wa2-menu-check');
    assert.equal(await icon.count(),1);
    assert.equal(await icon.getAttribute('aria-hidden'),'true');
    assert.equal(await icon.getAttribute('hidden') === null,expected,await item.textContent());
    assert.equal(await item.getAttribute('data-checked') !== null,expected);
  }
  async function appearance(full,supportsFull=true) {
    await inMode(full);
    await expand(display);
    if (supportsFull) {
      await checked(fullButton,full);
      assert.equal(await fullButton.isEnabled(),!full);
      assert.equal(await fullButton.getAttribute('aria-pressed'),String(full));
    } else {
      assert.equal(await page.locator('nav button').filter({hasText:'全屏模式'}).count(),0);
    }
    await checked(fitButton,!full);
    assert.equal(await fitButton.isEnabled(),full);
    assert.equal(await fitButton.getAttribute('aria-pressed'),String(!full));
    assert(await page.getByRole('button',{name:'不可用的游戏选项'}).isDisabled());
  }
  const repaint = (guestFull,oldSize) => page.evaluate(([full,size]) => window.winTest.paint(full,size),[guestFull,oldSize]);
  async function coldStart(variant,supportsFull) {
    await openFixture(variant);
    supportsFull ??= await page.evaluate(() => !!(document.fullscreenEnabled ?? document.webkitFullscreenEnabled));
    const expected = variant === 'default-size' ? [] : [40004];
    await commands(expected);
    assert.equal(await page.locator('.wa2-fullscreen-choice,.wa2-window-prompt').count(),0);
    const canvas = page.locator('canvas');
    await canvas.tap(); await canvas.tap(); await canvas.focus(); await page.keyboard.press('Space');
    await appearance(false,supportsFull);
    assert.deepEqual(await page.locator('#stage').evaluate(stage =>
      ['width','height'].map(axis=>stage.style.getPropertyValue('--wa2-window-'+axis))),['','']);
    assert.deepEqual(await page.evaluate(() => [window.winTest.requests,window.winTest.taps]),[0,2]);
    await commands(expected);
    return supportsFull;
  }
  const supported = await coldStart('default-size');
  await coldStart('observed-start',supported);
  await coldStart('saved',supported);
  const entries = await page.locator('nav :is(button,summary)').allTextContents();
  assert.equal(await page.locator('nav summary .wa2-menu-icon[aria-hidden=true]').count(),3);
  assert.equal(await page.locator('nav summary .wa2-menu-chevron[aria-hidden=true]').count(),3);
  assert(!entries.some(text => /帮助|运行环境|版本信息|Leaf|D3D|纹理插值|垂直同步|渲染目标|Exit|1024|800|窗口模式/.test(text)), entries.join(', '));
  assert.equal(await page.locator('nav hr').count(),0);
  assert.equal(await page.locator('nav button').filter({hasText:'Return to title'}).count(),1);
  assert.equal(await page.locator('nav button').filter({hasText:'环境选项'}).count(),1);
  if (supported) {
    const expected = [40004];
    const sent = id => { expected.push(id); return commands(expected); };
    await fullButton.tap(); await inMode(true); await sent(40002);
    await appearance(true);
    await repaint(false,40059); await appearance(true);
    await fitButton.tap(); await inMode(false); await sent(40004);
    await repaint(true,40059); await appearance(false);
    await page.locator('canvas').focus(); await page.keyboard.press('Alt+Enter');
    await inMode(true); await sent(40002); await appearance(true);
    // A browser exit uses the same fullscreenchange path as a browser-handled Escape.
    await page.evaluate(() => (document.exitFullscreen || document.webkitExitFullscreen).call(document));
    await inMode(false); await sent(40004); await appearance(false);
    await page.locator('canvas').focus(); await page.keyboard.press('Alt+Enter');
    await inMode(true); await sent(40002);
    await page.keyboard.press('Alt+Enter'); await inMode(false); await sent(40004);
    await page.locator('#options-full').tap(); await inMode(true); await appearance(true);
    await page.locator('#options-window').tap(); await inMode(false); await appearance(false);
    await sent(40004); // Replace the legacy size chosen by the in-game OPTIONS handler.
    const system = page.locator('nav summary').filter({hasText:'系统'});
    await expand(system); await page.getByRole('button',{name:'Return to title'}).click(); await sent(40068);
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
    await coldStart('denied',true);
    await fullButton.tap();
    await page.waitForFunction(()=>window.winTest.notices.length>0);
    await repaint(true,40059); await appearance(false); await commands([40004]);
    await page.locator('#options-full').tap();
    await page.waitForFunction(()=>window.winTest.lastOption===40002);
    await commands([40004,40004]); await appearance(false);
    assert.equal(await page.evaluate(()=>window.winTest.requests),2);
    assert.equal(await page.locator('.wa2-fullscreen-choice,.wa2-window-prompt').count(),0);
  }
  await coldStart('unsupported',false);
  await page.locator('#options-full').tap();
  await page.waitForFunction(()=>window.winTest.lastOption===40002);
  await commands([40004,40004]); await appearance(false,false);
  assert.equal(await page.evaluate(()=>window.winTest.requests),0);
  assert(await page.evaluate(()=>window.winTest.notices.some(note=>note.includes('不支持全屏'))));
  console.log('Passed filtered RT_MENU, four menu languages, dark coordinate and responsive settings dialogs, slider values and bounds, fit-window startup, ordinary input, and unavailable fullscreen.' +
    (supported ? ' Real fullscreen entry, browser exit, Alt+Enter, OPTIONS and request denial passed.' :
      ' This browser reported element fullscreen unavailable.'));
} finally {
  await browser.close();
}
