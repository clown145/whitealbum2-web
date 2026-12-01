import { widgetCaption, widgetStrings } from './widget-labels.mjs';

// Windows resource IDs and notifications are passed back to the shared GUI.
const wmCommand = 0x111;
const wmClose = 0x10;
const label = value => value.replace(/&&|&/g, match => match === '&&' ? '&' : '');
const trackbar = 'msctls_trackbar32';
const dialogActions = new Set([1, 2]); // IDOK and IDCANCEL.
const settingsTrackbars = [1005, 1006, 1007, 1008]; // The Main volume and transparency templates.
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

const iconPaths = {
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm5 12 4 4L19 6',
  chevron: 'm7 10 5 5 5-5',
  display: 'M3 4h18v12H3zM8 21h8m-4-5v5',
  preferences: 'M4 6h3m4 0h9M4 12h9m4 0h3M4 18h2m4 0h10M7 4v4m10 2v4M6 16v4',
  system: 'M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 8v4m0 4h.01',
};

function menuIcon(item) {
  const hasCommand = (item, ids) => ids.includes(item.id) || item.children.some(child => hasCommand(child, ids));
  if (hasCommand(item, [40002, 40004])) return 'display';
  if (hasCommand(item, [40001, 40068])) return 'system';
  return 'preferences';
}

function controlRole(c) {
  const type = c.type.toLowerCase(), kind = c.style & 15;
  if (type === trackbar) return c.style & 2 ? 'other' : 'range';
  if (type === '#129') return 'edit';
  if (type === '#130' && (c.style & 31) <= 2) return 'label';
  if (type === '#128') {
    if (kind === 7) return 'group';
    if ([0, 1, 11].includes(kind)) return dialogActions.has(c.id) ? 'action' : 'button';
    if ([2, 3, 4, 5, 6, 9].includes(kind)) return 'choice';
  }
  return 'other';
}

const readOrder = (a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0];

function insideGroup(control, group) {
  const [x, y, w, h] = control.bounds, [left, top, width, height] = group.bounds;
  return x >= left && y >= top && x + w <= left + width && y + h <= top + height;
}

function adjacentLabel(control, labels, tolerance = 0) {
  const [x, y, , h] = control.bounds;
  let closest, distance = Infinity;
  for (const candidate of labels) {
    const [left, top, width, height] = candidate.bounds;
    const right = left + width, bottom = top + height;
    if (right > x + tolerance || top >= y + h || bottom <= y) continue;
    const gap = Math.abs(x - right);
    if (gap < distance) { closest = candidate; distance = gap; }
  }
  return closest;
}

function trackbarScale(ranges, labels) {
  if (!ranges.length) return [];
  const [x, y, w] = ranges[0].bounds;
  const above = labels.filter(c => {
    const [, top, , height] = c.bounds;
    return top + height <= y && y - top - height <= 10;
  });
  const start = above.find(c => Math.abs(c.bounds[0] - x) <= 15);
  const end = above.find(c => Math.abs(c.bounds[0] + c.bounds[2] - x - w) <= 15);
  return start && end && start !== end ? [start, end] : [];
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
  function glyph(name, className) {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('class', 'wa2-icon ' + className);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = doc.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', iconPaths[name]);
    svg.append(path);
    return svg;
  }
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
    let node, input, caption, apply, showValue;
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
    } else if (type === trackbar) {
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
      showValue = () => {
        const span = Number(input.max) - Number(input.min);
        const ratio = span > 0 ? Math.min(1, Math.max(0, (Number(input.value) - Number(input.min)) / span)) : 0;
        const percent = Math.round(ratio * 100);
        const text = dialog.node.dataset.layout === 'settings' ? percent + '%' :
          input.min === '0' && input.max === '100' ? input.value + '%' : input.value;
        input.style.setProperty('--range-fill', percent + '%');
        value.value = text;
        input.setAttribute('aria-valuetext', text);
      };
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
      };
    } else {
      throw new Error('Unsupported browser control ' + c.type + ' (style ' + c.style + ')');
    }
    const item = { token: c.token, id: c.id, type, style: c.style, node, input, apply, showValue };
    controls.set(c.token, item);
    return item;
  }

  function layoutControls(dialog, model, settings) {
    const { body, actions, items } = dialog;
    // Reparent only when the template changes. Trackbar updates can arrive
    // during a drag and must keep both the focused element and its capture.
    const signature = JSON.stringify(model.controls.map(c => [c.token, c.type, c.id, c.style, c.bounds,
      controlRole(c) === 'group' && c.visible && c.enabled]));
    if (dialog.layoutSignature === signature) return;
    dialog.layoutSignature = signature;
    dialog.labels.clear();
    dialog.node.dataset.layout = settings ? 'settings' : 'coordinates';
    const focused = doc.activeElement;
    const restoreFocus = dialog.node.contains(focused);
    const node = c => items.get(c.token).node;
    body.replaceChildren();
    actions.replaceChildren();
    for (const c of model.controls) {
      if (controlRole(c) === 'group') node(c).querySelector('.wa2-setting-group-content')?.remove();
    }
    if (settings) {
      const groups = model.controls.filter(c => controlRole(c) === 'group' && c.visible && c.enabled);
      const contents = new Map([[undefined, []], ...groups.map(group => [group, []])]);
      for (const c of model.controls) {
        const role = controlRole(c);
        if (role === 'action') { actions.append(node(c)); continue; }
        const group = role === 'group' ? undefined : groups.find(candidate => insideGroup(c, candidate));
        contents.get(group).push(c);
      }
      for (const [group, entries] of contents) {
        const section = group ? element('div') : body;
        if (group) {
          section.className = 'wa2-setting-group-content';
          node(group).append(section);
        }
        const controls = [...entries].sort(readOrder);
        const labels = controls.filter(c => controlRole(c) === 'label');
        const choices = controls.filter(c => controlRole(c) === 'choice');
        const ranges = controls.filter(c => controlRole(c) === 'range');
        const endpoints = trackbarScale(ranges, labels);
        const paired = new Set(endpoints);
        const rows = new Map();
        if (endpoints.length) {
          const scale = element('div'), values = element('div');
          scale.className = 'wa2-setting-row wa2-setting-scale';
          values.className = 'wa2-setting-scale-labels';
          values.append(...endpoints.map(node));
          scale.append(values);
          section.append(scale);
        }
        for (const c of controls.filter(c => ['range', 'edit'].includes(controlRole(c)))) {
          const candidates = (controlRole(c) === 'range' ? [...choices, ...labels] : labels).filter(c => !paired.has(c));
          const nearby = adjacentLabel(c, candidates, 4);
          if (nearby) paired.add(nearby);
          const row = element('div'), labelGroup = element('div'), caption = element('span');
          row.className = 'wa2-setting-row';
          labelGroup.className = 'wa2-setting-label';
          if (nearby) labelGroup.append(node(nearby));
          labelGroup.append(caption);
          row.append(labelGroup, node(c));
          rows.set(c, row);
          dialog.labels.set(c.token, { nearby: nearby?.token, group: group?.token, caption, row });
        }
        for (const c of controls) {
          if (!paired.has(c)) section.append(rows.get(c) ?? node(c));
        }
      }
    } else {
      for (const c of model.controls) body.append(node(c));
    }
    if (restoreFocus && focused.isConnected) focused.focus({ preventScroll: true });
  }

  function show(token, visible) {
    const { node } = getDialog(token);
    if (visible && !node.open) node.show();
    if (!visible && node.open) node.close();
  }
  function update(token, model) {
    const dialog = getDialog(token);
    dialog.heading.textContent = widgetCaption(model.title, language);
    const roles = model.controls.map(controlRole);
    // Resource IDs aren't part of the dialog JSON. Identify Main's two
    // settings layouts by their shared trackbar IDs and supported controls.
    const ranges = new Set(model.controls.filter((_, i) => roles[i] === 'range').map(c => c.id));
    const settings = !roles.includes('other') && roles.includes('action') && settingsTrackbars.every(id => ranges.has(id));
    dialog.body.style.width = settings ? '' : Math.max(model.width * 2, 1) + 'px';
    dialog.body.style.height = settings ? '' : Math.max(model.height * 2, 1) + 'px';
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
      Object.assign(item.node.style, { left: settings ? '' : x * 2 + 'px', top: settings ? '' : y * 2 + 'px',
        width: settings ? '' : Math.max(1, w * 2) + 'px', height: settings ? '' : Math.max(1, h * 2) + 'px' });
      item.node.hidden = !c.visible;
      item.input.disabled = !c.enabled;
    }
    for (const [id, item] of dialog.items) {
      if (!keep.has(id)) { removeControl(item); dialog.items.delete(id); }
    }
    layoutControls(dialog, model, settings);
    dialog.actions.hidden = !settings || !model.controls.some(c => c.visible && controlRole(c) === 'action');
    const byToken = new Map(model.controls.map(c => [c.token, c]));
    for (const c of model.controls) {
      const item = dialog.items.get(c.token), pairing = dialog.labels.get(c.token);
      if (item.type !== trackbar && !pairing) continue;
      const nearby = pairing ? byToken.get(pairing.nearby) : adjacentLabel(c,
        model.controls.filter(control => control.type === '#130' && control.visible && control.text.trim()));
      const extra = byToken.get(pairing?.group)?.text;
      const visibleLabel = nearby?.visible && nearby.text.trim();
      const nativeLabel = item.type === trackbar && c.text;
      const preferredLabel = pairing ? visibleLabel || nativeLabel : nativeLabel || visibleLabel;
      const caption = captionText(preferredLabel || extra || (item.type === trackbar ? strings.slider : strings.field));
      if (pairing) {
        pairing.caption.textContent = caption;
        pairing.caption.hidden = Boolean(visibleLabel) || !c.visible;
        pairing.row.hidden = !c.visible && !nearby?.visible;
      }
      item.input.setAttribute('aria-label', caption);
      item.showValue?.();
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
    const bar = element('header'), viewport = element('div'), actions = element('footer');
    node.tabIndex = -1;
    node.className = 'wa2-model-dialog';
    heading.id = 'wa2-dialog-title-' + token;
    node.setAttribute('aria-labelledby', heading.id);
    bar.className = 'wa2-dialog-heading';
    viewport.className = 'wa2-dialog-viewport';
    actions.className = 'wa2-dialog-actions wa2-model-actions';
    actions.hidden = true;
    close.type = 'button';
    close.append(glyph('close', 'wa2-dialog-close-icon'));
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
    node.append(bar, viewport, actions);
    mount.append(node);
    dialogs.set(token, { token, node, heading, body, actions, labels: new Map(), items: new Map() });
    try { update(token, model); } catch (error) { destroy(token); throw error; }
  }

  function paintMenuItem(node, item, display) {
    const checked = display?.checked ?? Boolean(item.state & 8);
    const caption = item.id === 40004 ? strings.fitWindow : captionText(item.text);
    node.querySelector('.wa2-menu-caption').textContent = caption;
    node.querySelector('.wa2-menu-check')?.toggleAttribute('hidden', !checked);
    node.toggleAttribute('data-checked', checked);
    if (node.tagName === 'BUTTON') {
      node.disabled = display?.disabled ?? Boolean(item.state & 3);
      if (display || checked || (item.type & 0x200)) node.setAttribute('aria-pressed', String(checked));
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
        const topLevel = parent === nav;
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
        const caption = element('span');
        caption.className = 'wa2-menu-caption';
        if (topLevel) node.append(glyph(menuIcon(item), 'wa2-menu-icon'));
        node.append(caption);
        if (node.tagName === 'SUMMARY') node.append(glyph('chevron', 'wa2-menu-chevron'));
        else node.append(glyph('check', 'wa2-menu-check'));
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
