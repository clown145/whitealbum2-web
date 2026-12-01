import assert from 'node:assert/strict';

async function swipeEdge(page, from, to) {
    if (process.env.WEBKIT !== '1') {
        const input = await page.context().newCDPSession(page);
        try {
            for (const [type, points] of [['touchStart',[from]],['touchMove',[to]],['touchEnd',[]]]) {
                await input.send('Input.dispatchTouchEvent',{type,touchPoints:points});
            }
        } finally { await input.detach(); }
        return;
    }
    // Playwright WebKit exposes real taps but no swipe driver. Deliver the
    // same DOM touch sequence to its hit-tested starting target.
    await page.evaluate(([from,to]) => {
        const target = document.elementFromPoint(from.x,from.y);
        for (const [type,at] of [['touchstart',from],['touchmove',to],['touchend',to]]) {
            const finger = {identifier:1,clientX:at.x,clientY:at.y};
            const e = new Event(type,{bubbles:true,cancelable:true});
            Object.assign(e,{changedTouches:[finger],touches:type==='touchend'?[]:[finger]});
            target.dispatchEvent(e);
        }
    }, [from,to]);
}

// Uses the layout test's synthetic host, never the game module or any game data.
export async function checkMobilePlay(page) {
    const canvas = page.locator('#canvas'), stage = page.locator('#stage');
    const edge = page.locator('#menu-toggle'), hint = page.locator('#rotate-hint');
    const insets = async (top, right, bottom, left) => stage.evaluate((el, values) => {
        ['top','right','bottom','left'].forEach((name, i) => el.style.setProperty('--safe-' + name, values[i] + 'px'));
    }, [top,right,bottom,left]);
    const near = (actual, expected, tolerance=1) => assert(Math.abs(actual - expected) <= tolerance, actual + ' vs ' + expected);
    await insets(47,0,34,0);
    let box = await canvas.boundingBox();
    near(box.width,390); near(box.height,390*9/16);
    near(box.y,47 + (844-47-34-box.height)/2);
    assert(await hint.isVisible());
    assert((await hint.boundingBox()).y >= box.y+box.height);
    await canvas.evaluate(el => {
        window.touchTrace = []; window.mouseTrace = [];
        for (const type of ['touchstart','touchend']) el.addEventListener(type, e => {
            const rect = el.getBoundingClientRect(), finger=e.changedTouches[0];
            window.touchTrace.push({type,x:(finger.clientX-rect.x)/rect.width,y:(finger.clientY-rect.y)/rect.height,canceled:e.defaultPrevented});
        });
        for (const type of ['mousedown','mouseup']) el.addEventListener(type, e => {
            const rect=el.getBoundingClientRect();
            window.mouseTrace.push({type,button:e.button,x:(e.clientX-rect.x)/rect.width,y:(e.clientY-rect.y)/rect.height});
        });
    });
    await page.touchscreen.tap(Math.round(box.x+box.width*.68),Math.round(box.y+box.height*.31));
    const taps = await page.evaluate(() => window.touchTrace);
    assert.deepEqual(taps.map(e => [e.type,e.canceled]),[['touchstart',true],['touchend',true]]);
    near(taps[0].x,.68,.01); near(taps[0].y,.31,.01);
    assert.deepEqual(await page.evaluate(() => window.mouseTrace),[]);

    await page.setViewportSize({width:844,height:390}); await insets(0,22,21,47);
    box = await canvas.boundingBox();
    near(box.width,369*16/9); near(box.height,369); near(box.x,47+(844-47-22-box.width)/2);
    assert(!await hint.isVisible());
    const panel = page.locator('#menu-panel');
    const edgeBox = await edge.boundingBox();
    near(edgeBox.x,47); near(edgeBox.y,0); near(edgeBox.height,10);
    const from = {x:400,y:4};
    await swipeEdge(page,from,{x:470,y:7});
    assert(!await panel.isVisible());
    await swipeEdge(page,from,{x:401,y:65});
    assert(await panel.isVisible());
    const right = page.locator('#touch-secondary');
    await right.scrollIntoViewIfNeeded(); await right.tap();
    assert(!await panel.isVisible());
    const buttons=await page.evaluate(() => window.mouseTrace);
    assert.deepEqual(buttons.map(e => [e.type,e.button]),[['mousedown',2],['mouseup',2]]);
    near(buttons[0].x,.68,.01); near(buttons[0].y,.31,.01);
    assert.equal(await page.evaluate(() => window.touchTrace.length),2);
    // Common game taps in the upper 44px still reach SDL just beneath the edge.
    assert(await page.evaluate(() => [11,18,28,43].every(y=>document.elementFromPoint(400,y)?.id==='canvas')));
    await page.touchscreen.tap(400,18);
    assert(!await panel.isVisible());
    assert.equal(await page.evaluate(() => window.touchTrace.length),4);

    // The SDL listener receives CSS-only size changes, including insets.
    await page.evaluate(() => { window.cssResizes=0; window.addEventListener('resize',()=>++window.cssResizes); });
    await stage.evaluate(el => el.style.setProperty('--wa2-window-width','320px'));
    await page.waitForFunction(() => window.cssResizes>0);
    box=await canvas.boundingBox(); near(box.width,320); near(box.height,180);
    await stage.evaluate(el => el.style.removeProperty('--wa2-window-width'));

    await page.setViewportSize({width:390,height:844}); await insets(47,0,34,0);
    await page.evaluate(() => {
        const common={style:0,visible:true,enabled:true,check:0,items:[],minimum:0,maximum:1,selection:0};
        window.fixture.wa2Widgets.create(17,{token:17,title:'Mobile fixture',width:335,height:310,visible:true,controls:[
            {...common,id:1,token:171,type:'#129',text:'',bounds:[5,135,94,17]},
            {...common,id:2,token:172,type:'#131',text:'',items:['One','Two'],bounds:[6,160,85,35]},
            {...common,id:3,token:173,type:'#128',text:'确认',bounds:[260,280,50,23]}
        ]});
    });
    const dialog=page.getByRole('dialog',{name:'Mobile fixture'}), field=dialog.locator('input[type=text]');
    await field.fill('手机输入'); await dialog.locator('select').selectOption('Two');
    assert.equal(await field.inputValue(),'手机输入');
    await field.focus();
    // Simulate the smaller visual viewport produced by a software keyboard.
    await page.evaluate(() => {
        Object.defineProperty(visualViewport,'height',{configurable:true,value:320});
        visualViewport.dispatchEvent(new Event('resize'));
    });
    let frame=await dialog.boundingBox();
    assert(frame.y>=47 && frame.y+frame.height<=320-34+1);
    const scroller=dialog.locator('.wa2-dialog-viewport');
    assert(await scroller.evaluate(el=>el.scrollWidth>el.clientWidth && el.scrollHeight>el.clientHeight));
    await scroller.evaluate(el=>el.scrollTo(el.scrollWidth,el.scrollHeight));
    const confirm=dialog.getByRole('button',{name:'确认'});
    const hit=await confirm.evaluate(el=>{
        const b=el.getBoundingClientRect(),at=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
        return el.contains(at);
    });
    assert(hit); await confirm.tap();
    assert.equal(await page.evaluate(() => window.lastCommand),3);
    await page.evaluate(()=>{delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'));});
    await page.setViewportSize({width:844,height:390}); await insets(0,22,21,47);
    await page.waitForFunction(() => parseFloat(document.querySelector('#stage').style.getPropertyValue('--visible-width')) >= 843);
    frame=await dialog.boundingBox(); assert(frame.x>=47 && frame.x+frame.width<=844-22+1 && frame.y+frame.height<=390-21+1, JSON.stringify(frame));
    await page.evaluate(()=> window.fixture.wa2Widgets.destroy(17));
}
