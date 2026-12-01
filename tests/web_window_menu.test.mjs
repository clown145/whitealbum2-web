import assert from 'node:assert/strict';
import test from 'node:test';
import {browserWindowMenu} from '../platform/web/window-menu.mjs';

function fixture({legacy = false, supported = true, active = true, ready = true, language} = {}) {
    const doc = new EventTarget(), sent = [], notices = [], changes = [], style = new Map();
    doc.defaultView = {navigator:{userActivation:{isActive:active}}};
    doc.querySelector = () => null;
    const stage = {ownerDocument:doc, contains:() => true,
        style:{setProperty:(key,value) => style.set(key,value), removeProperty:key => style.delete(key)}};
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
    const menu = browserWindowMenu(stage, id => {
        if (!ready) return false;
        sent.push(id);
        return true;
    }, text => notices.push(text), state => changes.push(state), language);
    return {doc, stage, menu, sent, notices, changes, style, change, requests:() => requests, exits:() => exits,
        connect:() => { ready = true; },
        enter:() => { change(true); onEnter?.resolve(); }, leave:() => { change(false); onLeave?.(); },
        deny:() => onEnter.reject(new Error('Denied'))};
}
test('fullscreen failures use the selected game language', () => {
    for (const [language,expected] of [['zh-CN',/全屏/],['ja-JP',/全画面/],['en-US',/fullscreen/],['uk-UA',/повноекранний/]]) {
        const f = fixture({supported:false,language});
        f.menu.command(40002);
        assert.match(f.notices[0],expected);
        f.menu.dispose();
    }
});
for (const legacy of [false,true]) {
    test((legacy ? 'void WebKit' : 'standard')+' fullscreen commands wait for actual transitions and Escape restores fit window', async () => {
        const f = fixture({legacy});
        f.menu.observe([{id:0,children:[{id:40059,state:8}]}]);
        assert.ok(f.menu.toggle());
        await Promise.resolve();
        assert.deepEqual(f.sent, []);
        assert.deepEqual(f.changes, []);
        f.enter();
        assert.deepEqual(f.sent,[40002]);
        assert.deepEqual(f.changes.map(value => value.fullscreen),[true]);
        f.menu.command(40002,true); // Guest dispatch of our own command.
        f.change(false); // Escape or OS gesture.
        assert.deepEqual(f.sent,[40002,40004]);
        f.menu.command(40004,true);
        f.menu.toggle(); f.enter();
        f.menu.toggle();
        assert.equal(f.sent.at(-1),40002);
        f.leave();
        assert.deepEqual(f.sent,[40002,40004,40002,40004]);
        assert.deepEqual(f.changes.map(value => value.fullscreen),[true,false,true,false]);
        assert.equal(f.style.size,0);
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
    for (const options of [{supported:false},{active:false}]) {
        const f = fixture(options);
        f.menu.command(40002,true);
        assert.deepEqual(f.sent,[40004]);
        assert.equal(f.notices.length,1);
        assert.equal(f.requests(),0);
        f.menu.command(40004,true);
        f.menu.initialPresentation(false);
        assert.deepEqual(f.sent,[40004]);
        f.menu.dispose();
    }
});
test('default and explicit fit never set a CSS size cap', () => {
    const f = fixture();
    f.menu.observe([{id:40004,state:8}]);
    assert.equal(f.style.size,0);
    f.menu.command(40002); f.enter(); f.menu.command(40002,true); f.change(false);
    f.menu.command(40004,true);
    assert.equal(f.style.size,0);
    f.menu.command(40004);
    assert.equal(f.style.size,0);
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
test('repeated D3D mode reports do not override an explicit fullscreen command', () => {
    const f = fixture({legacy:true});
    f.menu.command(40002,true);
    f.menu.initialPresentation(false);
    f.menu.initialPresentation(true);
    f.enter();
    assert.equal(f.requests(),1);
    assert.equal(f.exits(),0);
    assert.equal(f.menu.state().fullscreen,true);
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
    assert.deepEqual(f.sent,[40004]);         // Replace the legacy window size.
    assert.equal(f.style.size,0);
    f.menu.dispose();
});
test('a refreshed legacy size preserves real fullscreen and Escape restores fit', () => {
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
    assert.deepEqual(f.sent,[40004]);
    assert.equal(f.style.size,0);
    f.menu.dispose();
});
function nativeMenu(guestFull, windowId) {
    return [{id:40002,state:guestFull ? 1 : 0}, ...[40004,40059,40061].map(id => ({
        id,state:id === windowId ? (guestFull ? 8 : 9) : 0,
    }))];
}
for (const deviceFirst of [true,false]) {
    test('normalize the saved mode and size after both menu and device are ready, device first = ' + deviceFirst, () => {
        for (const [guestFull, size] of [[true,40004],[true,40059],[false,40061]]) {
            const f = fixture();
            f.menu.observe(nativeMenu(false,0));
            if (deviceFirst) f.menu.initialPresentation(true);
            f.menu.observe(nativeMenu(guestFull,size));
            if (!deviceFirst) f.menu.initialPresentation(true);
            f.menu.observe(nativeMenu(guestFull,size));
            f.menu.initialPresentation(true);
            assert.equal(f.requests(),0);
            assert.deepEqual(f.sent,[40004]);
            f.menu.command(40004,true);
            f.menu.observe(nativeMenu(false,40004));
            assert.equal(f.style.size,0);
            assert.deepEqual(f.menu.state(),{fullscreen:false,windowCommand:40004,supported:true});
            f.menu.dispose();
        }
    });
}
test('a matching windowed preference needs no command or device reset', () => {
    const f = fixture();
    f.menu.observe(nativeMenu(false,40004));
    f.menu.initialPresentation(true);
    assert.deepEqual(f.sent,[]);
    assert.equal(f.style.size,0);
    f.menu.dispose();
});
test('fullscreen opened before the guest connects is synchronized after startup', () => {
    const f = fixture({ready:false});
    f.menu.toggle(); f.enter();
    assert.deepEqual(f.sent,[]);
    f.connect();
    f.menu.observe(nativeMenu(false,40059));
    f.menu.initialPresentation(true);
    assert.deepEqual(f.sent,[40002]);
    f.menu.command(40002,true);
    f.change(false);
    assert.deepEqual(f.sent,[40002,40004]);
    f.menu.dispose();
});
test('OPTIONS fit-window command exits fullscreen without an extra guest command', () => {
    const f = fixture();
    f.menu.command(40002,true); f.enter();
    f.menu.command(40004,true); f.leave();
    assert.deepEqual(f.sent,[]);
    assert.deepEqual(f.changes.map(value => value.fullscreen),[true,false]);
    f.menu.dispose();
});
