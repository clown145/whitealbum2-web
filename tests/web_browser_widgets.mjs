// Exercise synthetic dialog/menu events on a blank page, without a game or a screen capture.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const requireDeps = createRequire(resolve('build/web-test-deps/package.json'));
const { chromium } = requireDeps('playwright-core');
const source = await readFile(new URL('../platform/web/browser-widgets.mjs', import.meta.url), 'utf8');
const menuSource = await readFile(new URL('../platform/web/window-menu.mjs', import.meta.url), 'utf8');
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined });
try {
  const page = await browser.newPage();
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
  assert.equal(result.defaultAnswer, 'No');
  assert.deepEqual(result.answers, [7, 2, -1]);
  assert.deepEqual(result.events, [
    [1,7,0,0,0,4,0,'漢字🌙'], [0,7,0x111,0x3000004,104,0,0,''],
    [2,7,0,0,0,5,1,''], [0,7,0x111,0x10005,105,0,0,''],
    [4,7,0,0,0,6,1,''], [0,7,0x111,6,106,0,0,''],
    [3,7,0,0,0,8,8,''], [0,7,0x114,0x80008,108,0,0,''],
    [0,7,0x111,1,101,0,0,''], [0,7,0x10,0,0,0,0,''], [0,9,0x111,42,0,0,0,''],
  ]);
  const fixtureUrl = 'http://localhost/window-menu-test';
  await page.route(fixtureUrl, route => route.fulfill({contentType:'text/html',
    body:'<section id="stage"><button id="canvas">Game</button><div id="widgets"></div></section>'}));
  await page.goto(fixtureUrl);
  await page.evaluate(async ([widgets, menu]) => {
    const load = source => import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
    const {createBrowserWidgets} = await load(widgets);
    const {browserWindowMenu} = await load(menu);
    const stage = document.querySelector('#stage');
    const state = window.winTest = {events:[], notices:[], leaked:0};
    const ui = createBrowserWidgets(document.querySelector('#widgets'), send =>
      browserWindowMenu(stage, send, note => state.notices.push(note)));
    ui.connect((kind, owner, message, id) => {
      state.events.push([owner,message,id]);
      if (message === 0x111) ui.nativeCommand(owner,id);
    });
    ui.parent(7);
    ui.menu(7, [[40002,'Fullscreen'],[40061,'Window 800'],[40068,'Return to title'],[40001,'Exit']]
      .map(([id,text]) => ({id,text,state:0,type:0,children:[]})));
    state.ui = ui;
    document.querySelector('#canvas').addEventListener('keydown', event => {
      if (event.key === 'Enter') ++state.leaked;
    });
  }, [source, menuSource]);
  const inMode = async full => {
    try {
      await page.waitForFunction(full =>
        (document.fullscreenElement === document.querySelector('#stage')) === full, full, {timeout:5000});
    } catch (error) {
      const state = await page.evaluate(() => ({enabled:document.fullscreenEnabled,
        element:document.fullscreenElement?.id, events:window.winTest.events, notices:window.winTest.notices}));
      throw new Error('Fullscreen did not reach ' + full + ' ' + JSON.stringify(state), {cause:error});
    }
  };
  const count = length => page.waitForFunction(length => window.winTest.events.length === length, length);
  await page.getByRole('button', {name:'Fullscreen',exact:true}).click();
  await inMode(true); await count(1);
  await page.getByRole('button', {name:'Window 800'}).click(); await inMode(false); await count(2);
  await page.locator('#canvas').focus();
  await page.keyboard.press('Alt+Enter'); await inMode(true); await count(3);
  await page.keyboard.press('Alt+Enter'); await inMode(false); await count(4);
  await page.getByRole('button', {name:'Fullscreen',exact:true}).click(); await inMode(true); await count(5);
  // A browser-initiated transition traverses the same fullscreenchange path as Esc.
  await page.evaluate(() => document.exitFullscreen()); await inMode(false); await count(6);
  assert.equal(await page.locator('#stage').evaluate(stage =>
    stage.style.getPropertyValue('--wa2-window-width')),'800px');
  await page.getByRole('button', {name:'Return to title'}).click();
  await page.getByRole('button', {name:'Exit'}).click();
  assert.equal(await page.evaluate(() => window.winTest.ui.offerLeafHomepage()),true);
  const official = page.getByRole('link', {name:'打开 Leaf 官方网站'});
  assert.equal(await official.getAttribute('href'),'https://leaf.aquaplus.jp/');
  assert.equal(await official.getAttribute('target'),'_blank');
  assert.match(await official.getAttribute('rel'),/noopener/);
  await page.getByRole('button',{name:'关闭'}).click();
  assert.equal(await official.count(),0);
  const checked = await page.evaluate(() => {
    const {ui,events,leaked,notices} = window.winTest;
    ui.requestClose(); ui.dispose();
    return {events,leaked,notices};
  });
  assert.deepEqual(checked, {events:[
    ...[40002,40061,40002,40061,40002,40061,40068,40001].map(id => [7,0x111,id]),[7,0x10,0],
  ],leaked:0,notices:[]});
  console.log('Passed browser widget, trusted fullscreen, Alt+Enter, window restoration and original menu message checks');
} finally {
  await browser.close();
}
