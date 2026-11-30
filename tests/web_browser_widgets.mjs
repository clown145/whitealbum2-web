// Exercise synthetic dialog/menu events on a blank page, without a game or a screen capture.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const requireDeps = createRequire(resolve('build/web-test-deps/package.json'));
const { chromium } = requireDeps('playwright-core');
const source = await readFile(new URL('../platform/web/browser-widgets.mjs', import.meta.url), 'utf8');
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
  console.log('Passed browser widget input and notification checks');
} finally {
  await browser.close();
}
