import assert from 'node:assert/strict';
import test from 'node:test';
import {browserWindowMenu} from '../platform/web/window-menu.mjs';

function fixture({legacy = false, supported = true, active = true, menuPanel = false} = {}) {
    const doc = new EventTarget(), sent = [], notices = [], prompt = [], style = new Map();
    doc.defaultView = {navigator:{userActivation:{isActive:active}}};
    doc.querySelector = () => null;
    doc.createElement = () => ({append(...buttons) { this.buttons = buttons; },
        remove() { const at = prompt.indexOf(this); if (at >= 0) prompt.splice(at,1); }, style:{}});
    const stage = {ownerDocument:doc, contains:() => true, append:p => prompt.push(p),
        style:{setProperty:(key,value) => style.set(key,value), removeProperty:key => style.delete(key)}};
    if (menuPanel) stage.querySelector = selector => selector === '#menu-panel'
        ? {append(item) { item.inMenu = true; prompt.push(item); }} : null;
    const prop = legacy ? 'webkitFullscreenElement' : 'fullscreenElement';
    let onEnter, onLeave, requests = 0, exits = 0;
    const change = (flag) => {
        doc[prop] = flag ? stage : null;
        doc.dispatchEvent(new Event(legacy ? 'webkitfullscreenchange' : 'fullscreenchange'));
    };
    if (supported) {
        stage[legacy ? 'webkitRequestFullscreen' : 'requestFullscreen'] = () => {
            ++requests;
            if (legacy) return;
            return new Promise((resolve,reject) => { onEnter = {resolve,reject}; });
        };
        doc[legacy ? 'webkitExitFullscreen' : 'exitFullscreen'] = () => {
            ++exits;
            if (legacy) return;
            return new Promise(resolve => { onLeave = resolve; });
        };
    }
    const menu = browserWindowMenu(stage, id => sent.push(id), text => notices.push(text));
    return {doc, stage, menu, sent, notices, prompt, style, change, requests:() => requests, exits:() => exits,
        enter:() => { change(true); onEnter?.resolve(); }, leave:() => { change(false); onLeave?.(); },
        deny:() => onEnter.reject(new Error('Denied'))};
}
for (const legacy of [false,true]) {
    test((legacy ? 'void WebKit' : 'standard')+' full/window commands wait for actual transitions and Esc restores window size', async () => {
        const f = fixture({legacy});
        f.menu.observe([{id:0,children:[{id:40059,state:8}]}]);
        assert.equal(f.style.get('--wa2-window-width'),'1024px');
        assert.ok(f.menu.command(40002));
        await Promise.resolve();
        assert.deepEqual(f.sent, []);
        f.enter();
        assert.deepEqual(f.sent,[40002]);
        assert.equal(f.style.has('--wa2-window-width'),false);
        f.menu.command(40002,true); // Guest dispatch of our own command.
        f.change(false); // Escape or OS gesture.
        assert.deepEqual(f.sent,[40002,40059]);
        assert.equal(f.style.get('--wa2-window-height'),'576px');
        f.menu.command(40002); f.enter();
        f.menu.command(40061);
        assert.notEqual(f.sent.at(-1),40061);
        f.leave();
        assert.deepEqual(f.sent,[40002,40059,40002,40061]);
        assert.equal(f.style.get('--wa2-window-width'),'800px');
        assert.equal(f.menu.command(40068), false);
        f.menu.dispose();
    });
}
test('denial, unsupported mode and gestureless in-game requests keep the original procedure in sync', async () => {
    const denied = fixture();
    denied.menu.command(40002);
    denied.deny(); await Promise.resolve();
    assert.deepEqual(denied.sent,[]);
    assert.equal(denied.notices.length,1);
    denied.menu.dispose();
    const none = fixture({supported:false});
    assert.equal(none.menu.enabled(40002),false);
    none.menu.initialPresentation(false);
    none.menu.initialPresentation(false);
    assert.deepEqual(none.sent,[40004]);
    none.menu.dispose();
    const f = fixture({active:false});
    f.menu.command(40002,true);
    f.menu.initialPresentation(false);
    assert.equal(f.prompt.length,1);
    assert.equal(f.requests(),0);
    f.prompt[0].buttons[1].onclick();
    f.menu.initialPresentation(false); // A late reset cannot prompt in a loop.
    f.menu.command(40002,true); // A repeated guest request is the same intent.
    assert.equal(f.prompt.length,0);
    assert.deepEqual(f.sent,[40004]);
    f.menu.command(40004,true); // The original game applies the fallback.
    f.menu.command(40002,true); // New explicit guest request.
    delete f.doc.defaultView.navigator.userActivation; // Older WebKit lacks this interface.
    f.prompt[0].buttons[0].onclick(); f.enter();
    assert.deepEqual(f.sent,[40004]); // Guest already received the original command.
    f.menu.dispose();
});
test('automatic and explicit 1280-window modes keep distinct sizes through browser Escape', () => {
    const f = fixture();
    f.menu.observe([{id:40004,state:8}]);
    assert.equal(f.style.size,0);
    f.menu.command(40002); f.enter(); f.menu.command(40002,true); f.change(false);
    f.menu.command(40004,true);
    assert.equal(f.style.size,0);
    f.menu.command(40004);
    assert.equal(f.style.get('--wa2-window-width'),'1280px');
    f.menu.dispose();
});
test('legacy fullscreen entry arriving after disposal releases the stage without posting commands', () => {
    const f = fixture({legacy:true});
    f.menu.command(40002);
    f.menu.dispose();
    f.enter();
    assert.equal(f.exits(),1);
    f.leave();
    assert.deepEqual(f.sent,[]);
});
test('an original device mode change from fullscreen to windowed releases the browser even during legacy entry', () => {
    const f = fixture({legacy:true});
    f.menu.initialPresentation(false);
    f.menu.initialPresentation(true);
    assert.equal(f.requests(),1);
    f.enter();
    assert.equal(f.exits(),1);
    f.leave();
    assert.deepEqual(f.sent,[]);
    assert.equal(f.style.size,0);
    f.menu.dispose();
});
test('the last original OPTIONS command wins during a pending browser transition', () => {
    const f = fixture({legacy:true});
    f.menu.command(40002,true);               // Actual OPTIONS → SendMessageA code.
    f.menu.command(40061,true);
    f.menu.initialPresentation(false);        // Late device echo from the first command.
    f.enter();
    assert.equal(f.exits(),1);
    f.leave();
    assert.deepEqual(f.sent,[]);              // Both commands already reached the guest.
    assert.equal(f.style.get('--wa2-window-width'),'800px');
    f.menu.dispose();
});
test('menu refresh preserves the guest window size without exiting fullscreen', () => {
    const f = fixture();
    const draw = size => f.menu.observe([{id:0,children:[
        {id:40002,state:1}, ...[40004,40059,40061].map(id => ({id,state:id === size ? 8 : 0})),
    ]}]);
    draw(40004);                             // Main enables/checks independently.
    f.menu.command(40002,true); f.enter();
    draw(40059);                             // The guest changes its stored window size.
    assert.equal(f.exits(),0);
    assert.equal(f.style.size,0);
    f.change(false);
    assert.deepEqual(f.sent,[40059]);
    assert.equal(f.style.get('--wa2-window-width'),'1024px');
    f.menu.dispose();
});
test('OPTIONS reuses existing activation and the restored preference does not open two prompts', () => {
    const f = fixture({active:false});
    f.menu.initialPresentation(false);
    assert.equal(f.prompt.length,1);
    f.doc.defaultView.navigator.userActivation.isActive=true;
    f.menu.command(40002,true);
    assert.equal(f.requests(),1);
    assert.equal(f.prompt.length,0);
    f.enter(); f.menu.initialPresentation(false);
    assert.deepEqual(f.sent,[]);
    f.menu.dispose();
});
test('a stored fullscreen choice lives in the menu and cancellation removes it', () => {
    const f = fixture({active:false,menuPanel:true});
    f.menu.observe([{id:40059,state:8}]);
    f.menu.initialPresentation(false);
    assert.equal(f.prompt[0].inMenu,true);
    assert.equal(f.prompt[0].className,'wa2-fullscreen-choice');
    assert.equal(f.requests(),0);
    f.prompt[0].buttons[1].onclick();
    f.menu.initialPresentation(false);
    assert.deepEqual(f.sent,[40059]);
    assert.equal(f.prompt.length,0);
    f.menu.dispose();
});
