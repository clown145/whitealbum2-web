import { widgetCaption, widgetStrings } from './widget-labels.mjs';

// Windows resource IDs and notifications are passed back to the shared GUI.
const wmCommand = 0x111;
const wmClose = 0x10;
const label = value => value.replace(/&&|&/g, match => match === '&&' ? '&' : '');
const menuSeparator = 0x800;
const windowSizes = new Set([40004, 40059, 40061]);
const hiddenMenuCommands = new Set([
  40001, // Exit is available from Launch settings.
  40025, 40026, 40027, // PC version information, system information and Leaf website.
  40044, 40042, 40054, 40055, 40066, 40067, // Desktop D3D settings.
  40059, 40061, // The browser always fits the available window.
]);

function browserMenuItems(items, fullscreenSupported) {
  const visible = [];
  let separator;
  for (const item of items) {
    if (item.type & menuSeparator) { separator = item; continue; }
    if (hiddenMenuCommands.has(item.id) || (item.id === 40002 && !fullscreenSupported)) continue;
    let entry = item;
    if (item.children.length) {
      const children = browserMenuItems(item.children, fullscreenSupported);
      if (!children.length) continue;
      const windowSizePopup = item.children.every(child => child.type & menuSeparator || windowSizes.has(child.id));
      entry = windowSizePopup && children.length === 1 ? children[0] : { ...item, children };
    }
    if (separator && visible.length) visible.push(separator);
    separator = undefined;
    visible.push(entry);
  }
  return visible;
}

function iconUrl(icon) {
  const { width, height, dib } = icon;
  if (!(width >= 1 && width <= 256 && height >= 1 && height <= 256) ||
      !/^(?:[a-f0-9]{2})+$/i.test(dib) || dib.length > 2097152) {
    throw new Error('Invalid browser dialog icon');
  }
  // The shared parser already supplies the icon DIB. Wrap it in a one-image
  // ICO directory so the browser can render its mask and alpha channel.
  const image = new Uint8Array(22 + dib.length / 2);
  const view = new DataView(image.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, 1, true);
  image[6] = width & 255;
  image[7] = height & 255;
  view.setUint32(14, dib.length / 2, true);
  view.setUint32(18, 22, true);
  for (let i = 0; i < dib.length; i += 2) image[22 + i / 2] = parseInt(dib.slice(i, i + 2), 16);
  return URL.createObjectURL(new Blob([image], { type: 'image/x-icon' }));
}

export function createBrowserWidgets(mount, createWindowMenu, language = 'zh-CN') {
  if (!mount?.ownerDocument) throw new Error('Browser widgets require a DOM mount element');
  const doc = mount.ownerDocument;
  const element = tag => doc.createElement(tag);
  const menus = new Map();
  const dialogs = new Map();
  const controls = new Map();
  const strings = widgetStrings(language);
  const captionText = value => widgetCaption(label(value), language);
  let sink, reply, activeMessage, mainWindow, help, closeRequested = false;
  const windowMenu = createWindowMenu?.(id => {
    if (!mainWindow || !sink) return false;
    message(mainWindow, wmCommand, id);
    return true;
  }, refreshDisplayItems, language);
  function requestClose() {
    if (mainWindow && sink) message(mainWindow, wmClose);
    else closeRequested = true;
  }
  function offerLeafHomepage() {
    if (!sink) return false;
    if (!help) {
      help = element('div');
      help.className = 'wa2-window-prompt';
      const link = element('a'), dismiss = element('button');
      link.href = 'https://leaf.aquaplus.jp/';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = strings.homepage;
      dismiss.type = 'button';
      dismiss.textContent = strings.close;
      const clear = () => { help?.remove(); help = undefined; };
      link.addEventListener('click', clear);
      dismiss.addEventListener('click', clear);
      help.append(link, dismiss);
      mount.append(help);
    }
    help.querySelector('a').focus();
    return true;
  }

  function message(owner, msg, wp = 0, lp = 0) {
    sink?.(0, owner, msg, wp, lp, 0, 0, '');
  }
  function command(dialog, c, notification = 0) {
    message(dialog.token, wmCommand, (c.id & 65535) | (notification << 16), c.token);
  }
  function state(dialog, c, kind, value, text = '') {
    sink?.(kind, dialog.token, 0, 0, 0, c.id, value, text);
  }
  function getDialog(token) {
    const dialog = dialogs.get(token);
    if (!dialog) throw new Error('Unknown browser dialog ' + token);
    return dialog;
  }
  function removeControl(item) {
    if (item.iconUrl) URL.revokeObjectURL(item.iconUrl);
    controls.delete(item.token);
    item.node.remove();
  }

  function makeControl(dialog, c) {
    const type = c.type.toLowerCase();
    const kind = c.style & 15;
    let node, input, caption, apply;
    if (type === '#128' && [0, 1, 11].includes(kind)) {
      node = input = element('button');
      input.type = 'button';
      if (kind === 1) input.dataset.default = '';
      node.onclick = () => command(dialog, c);
      apply = model => { node.textContent = captionText(model.text); };
    } else if (type === '#128' && [2, 3, 4, 5, 6, 9].includes(kind)) {
      node = element('label');
      input = element('input');
      input.type = [4, 9].includes(kind) ? 'radio' : 'checkbox';
      caption = element('span');
      node.append(input, caption);
      input.onchange = () => {
        state(dialog, c, 4, input.checked ? 1 : 0);
        command(dialog, c);
      };
      apply = model => {
        input.checked = model.check === 1;
        input.indeterminate = model.check === 2;
        caption.textContent = captionText(model.text);
      };
    } else if (type === '#128' && kind === 7) {
      node = input = element('fieldset');
      caption = element('legend');
      node.append(caption);
      node.style.pointerEvents = 'none';
      node.style.zIndex = '0';
      apply = model => { caption.textContent = captionText(model.text); };
    } else if (type === '#129') {
      node = input = element(c.style & 4 ? 'textarea' : 'input');
      if (input.tagName === 'INPUT') input.type = c.style & 0x20 ? 'password' : 'text';
      input.readOnly = !!(c.style & 0x800);
      input.maxLength = 32768;
      input.oninput = () => { state(dialog, c, 1, 0, input.value); command(dialog, c, 0x300); };
      apply = model => { if (input.value !== model.text) input.value = model.text; };
    } else if (type === '#130') {
      const style = c.style & 31;
      if (style === 3) {
        node = input = element('img');
        node.alt = '';
        node.style.objectFit = 'contain';
        apply = (model, item) => {
          if (item.iconData === model.icon?.dib) return;
          if (item.iconUrl) URL.revokeObjectURL(item.iconUrl);
          item.iconUrl = model.icon ? iconUrl(model.icon) : null;
          item.iconData = model.icon?.dib;
          if (item.iconUrl) node.src = item.iconUrl;
          else node.removeAttribute('src');
        };
      } else if ([0, 1, 2, 11, 12, 13, 16, 17, 18].includes(style)) {
        node = input = element('span');
        node.style.textAlign = ['left', 'center', 'right'][style] ?? 'left';
        if (style >= 16) node.style.border = '1px solid GrayText';
        apply = model => { node.textContent = captionText(model.text); };
      } else throw new Error('Unsupported browser static control style ' + style);
    } else if (type === '#131') {
      if (c.style & (8 | 0x800)) throw new Error('Multiple-selection browser listboxes are unsupported');
      node = input = element('select');
      input.size = Math.max(2, Math.floor(c.bounds[3] / 9));
      input.onchange = () => { state(dialog, c, 2, input.selectedIndex); command(dialog, c, 1); };
      apply = model => {
        if (input.options.length !== model.items.length ||
            model.items.some((text, i) => text !== input.options[i].textContent)) {
          input.replaceChildren(...model.items.map(text => {
            const option = element('option');
            option.textContent = text;
            return option;
          }));
        }
        input.selectedIndex = model.selection;
      };
    } else if (type === 'msctls_trackbar32') {
      node = element('div');
      node.className = 'wa2-trackbar';
      input = element('input');
      input.type = 'range';
      const vertical = !!(c.style & 2);
      if (vertical) {
        node.dataset.vertical = '';
        input.setAttribute('aria-orientation', 'vertical');
      }
      const value = element('output');
      value.setAttribute('aria-hidden', 'true');
      node.append(input, value);
      function showValue() {
        const text = input.min === '0' && input.max === '100' ? input.value + '%' : input.value;
        value.value = text;
        input.setAttribute('aria-valuetext', text);
      }
      function slide(code) {
        showValue();
        const position = Number(input.value);
        state(dialog, c, 3, position);
        message(dialog.token, vertical ? 0x115 : 0x114, code | ((position & 65535) << 16), c.token);
      }
      input.oninput = () => slide(5);
      input.onchange = () => slide(8);
      apply = model => {
        input.min = model.minimum;
        input.max = model.maximum;
        input.value = model.position;
        showValue();
      };
    } else {
      throw new Error('Unsupported browser control ' + c.type + ' (style ' + c.style + ')');
    }
    node.style.position = 'absolute';
    node.style.boxSizing = 'border-box';
    if (!node.style.zIndex) node.style.zIndex = '1';
    dialog.body.append(node);
    const item = { token: c.token, id: c.id, type, style: c.style, node, input, apply };
    controls.set(c.token, item);
    return item;
  }

  function show(token, visible) {
    const { node } = getDialog(token);
    if (visible && !node.open) node.show();
    if (!visible && node.open) node.close();
  }
  function update(token, model) {
    const dialog = getDialog(token);
    dialog.heading.textContent = widgetCaption(model.title, language);
    dialog.body.style.width = Math.max(model.width * 2, 1) + 'px';
    dialog.body.style.height = Math.max(model.height * 2, 1) + 'px';
    const keep = new Set();
    for (const c of model.controls) {
      let item = dialog.items.get(c.token);
      if (item && (item.type !== c.type.toLowerCase() || item.style !== c.style || item.id !== c.id)) {
        removeControl(item);
        item = undefined;
      }
      if (!item) {
        item = makeControl(dialog, c);
        dialog.items.set(c.token, item);
      }
      keep.add(c.token);
      item.apply(c, item);
      const [x, y, w, h] = c.bounds;
      if (item.type === 'msctls_trackbar32') {
        let nearbyLabel, nearEdge = -Infinity;
        for (const control of model.controls) {
          if (control.type !== '#130' || !control.visible || !control.text.trim()) continue;
          const [left, top, width, height] = control.bounds;
          const right = left + width;
          if (right <= x && right > nearEdge && top < y + h && top + height > y) {
            nearbyLabel = control.text;
            nearEdge = right;
          }
        }
        item.input.setAttribute('aria-label', captionText(c.text || nearbyLabel || strings.slider));
      }
      Object.assign(item.node.style, { left: x * 2 + 'px', top: y * 2 + 'px',
        width: Math.max(1, w * 2) + 'px', height: Math.max(1, h * 2) + 'px' });
      item.node.hidden = !c.visible;
      item.input.disabled = !c.enabled;
    }
    for (const [id, item] of dialog.items) {
      if (!keep.has(id)) { removeControl(item); dialog.items.delete(id); }
    }
    show(token, model.visible);
  }
  function destroy(token) {
    const dialog = dialogs.get(token);
    if (!dialog) return;
    for (const item of dialog.items.values()) removeControl(item);
    if (dialog.node.open) dialog.node.close();
    dialog.node.remove();
    dialogs.delete(token);
  }
  function create(token, model) {
    if (dialogs.has(token)) throw new Error('Duplicate browser dialog ' + token);
    const node = element('dialog'), heading = element('h2'), close = element('button'), body = element('div');
    const bar = element('header'), viewport = element('div');
    node.tabIndex = -1;
    node.className = 'wa2-model-dialog';
    heading.id = 'wa2-dialog-title-' + token;
    node.setAttribute('aria-labelledby', heading.id);
    bar.className = 'wa2-dialog-heading';
    viewport.className = 'wa2-dialog-viewport';
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', strings.close);
    close.onclick = () => message(token, wmClose);
    node.oncancel = event => { event.preventDefault(); message(token, wmClose); };
    node.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); message(token, wmClose); }
      if (event.key === 'Enter' && event.target.tagName === 'INPUT' && event.target.type !== 'range') {
        const button = [...getDialog(token).items.values()].find(item =>
          item.type === '#128' && (item.style & 15) === 1 && !item.input.disabled && !item.node.hidden);
        if (button) { event.preventDefault(); button.input.click(); }
      }
      event.stopPropagation();
    };
    node.onkeypress = node.onkeyup = event => event.stopPropagation();
    bar.append(heading, close);
    viewport.append(body);
    node.append(bar, viewport);
    mount.append(node);
    dialogs.set(token, { token, node, heading, body, items: new Map() });
    try { update(token, model); } catch (error) { destroy(token); throw error; }
  }

  function paintMenuItem(node, item, display) {
    const checked = display?.checked ?? Boolean(item.state & 8);
    const caption = item.id === 40004 ? strings.fitWindow : captionText(item.text);
    node.textContent = (checked ? '✓ ' : '') + caption;
    if (node.tagName === 'BUTTON') {
      node.disabled = display?.disabled ?? Boolean(item.state & 3);
      if (display) node.setAttribute('aria-pressed', String(checked));
    }
  }
  function refreshDisplayItems() {
    for (const {displayItems} of menus.values()) {
      for (const [node,item] of displayItems) paintMenuItem(node,item,windowMenu.itemState(item));
    }
  }
  function menu(owner, items) {
    menus.get(owner)?.nav.remove();
    menus.delete(owner);
    windowMenu?.observe(items);
    items = browserMenuItems(items, windowMenu?.supported ?? true);
    if (!items.length) return;
    const nav = element('nav');
    const displayItems = [];
    nav.className = 'wa2-game-menu';
    nav.setAttribute('aria-label', strings.menu);
    function add(parent, entries) {
      for (const item of entries) {
        if (item.type & menuSeparator) { parent.append(element('hr')); continue; }
        const display = windowMenu?.itemState(item);
        const disabled = display?.disabled ?? Boolean(item.state & 3);
        let node;
        if (!disabled && item.children.length) {
          const group = element('details'), title = element('summary'), contents = element('div');
          node = title;
          contents.className = 'wa2-submenu';
          title.addEventListener('click', () => {
            if (!group.open) for (const sibling of parent.children) {
              if (sibling !== group && sibling.tagName === 'DETAILS') sibling.open = false;
            }
          });
          group.append(title, contents);
          add(contents, item.children);
          parent.append(group);
        } else {
          const button = element('button');
          node = button;
          button.type = 'button';
          button.onclick = () => {
            for (const group of nav.querySelectorAll('details[open]')) group.open = false;
            nav.dispatchEvent(new Event('wa2-menu-command', { bubbles: true }));
            if (!windowMenu?.command(item.id)) message(owner, wmCommand, item.id);
          };
          parent.append(button);
        }
        paintMenuItem(node,item,display);
        if (display) displayItems.push([node,item]);
      }
    }
    add(nav, items);
    menus.set(owner, {nav,displayItems});
    (mount.querySelector('#game-menus') ?? mount).prepend(nav);
  }
  function messageBox(flags, model) {
    const sets = [[1], [1, 2], [3, 4, 5], [6, 7, 2], [6, 7], [4, 2]];
    const ids = sets[flags & 15];
    if (!ids || !reply || activeMessage) throw new Error('Unsupported or nested browser message box');
    const dialog = element('dialog'), heading = element('h2'), body = element('p');
    const actions = element('div');
    actions.className = 'wa2-dialog-actions';
    dialog.className = 'wa2-message-dialog';
    heading.textContent = widgetCaption(model.title, language);
    body.textContent = widgetCaption(model.text, language);
    body.style.whiteSpace = 'pre-wrap';
    dialog.setAttribute('aria-label', heading.textContent);
    dialog.append(heading, body, actions);
    const defaultId = ids[(flags >>> 8) & 3] ?? ids[0];
    const cancel = ids.includes(2) ? 2 : ids.length === 1 ? ids[0] : 0;
    let defaultButton;
    function finish(result) {
      if (activeMessage !== finish) return;
      activeMessage = undefined;
      if (dialog.open) dialog.close();
      dialog.remove();
      reply(result);
    }
    for (const id of ids) {
      const button = element('button');
      button.type = 'button';
      button.textContent = strings.answers[id];
      button.onclick = () => finish(id);
      actions.append(button);
      if (id === defaultId) {
        defaultButton = button;
        button.dataset.default = '';
      }
    }
    dialog.onkeydown = dialog.onkeypress = dialog.onkeyup = event => event.stopPropagation();
    dialog.oncancel = event => { event.preventDefault(); if (cancel) finish(cancel); };
    mount.append(dialog);
    try {
      dialog.showModal();
      activeMessage = finish;
      defaultButton.focus();
    } catch (error) {
      activeMessage = undefined;
      dialog.remove();
      throw error;
    }
  }
  function disconnect() {
    if (activeMessage) activeMessage(-1);
    help?.remove();
    help = undefined;
    sink = undefined;
    reply = undefined;
    mainWindow = undefined;
    closeRequested = false;
    for (const token of [...dialogs.keys()]) destroy(token);
    for (const {nav} of menus.values()) nav.remove();
    menus.clear();
  }
  return {
    connect(callback, messageResult) {
      if (sink || typeof callback !== 'function') throw new Error('Invalid browser widget connection');
      sink = callback;
      reply = messageResult;
    },
    parent(owner) {
      mainWindow = owner;
      if (closeRequested && owner) { closeRequested = false; requestClose(); }
    },
    requestClose, offerLeafHomepage,
    nativeCommand(owner, id) { if (owner === mainWindow) windowMenu?.command(id, true); },
    presentationMode(windowed) { windowMenu?.initialPresentation(!!windowed); },
    create, update, destroy, show, menu, messageBox, disconnect,
    dispose() { disconnect(); windowMenu?.dispose(); },
    title(token, text) { getDialog(token).heading.textContent = widgetCaption(text, language); },
    focus(token) {
      const input = controls.get(token)?.input ?? getDialog(token).node;
      input.focus();
    },
  };
}
