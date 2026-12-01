// node tests/web_game_present/browser.mjs <fixture build dir> [--baseline|--resize-baseline] [report.json]
import assert from 'node:assert/strict';
import { readFile,writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../..');
const {chromium,webkit}=createRequire(resolve(root,'build/web-test-deps/package.json'))('playwright-core');
const args=process.argv.slice(2),baseline=args.includes('--baseline'),resizeBaseline=args.includes('--resize-baseline');
if(baseline && resizeBaseline)throw Error('Select one baseline');
const [build,report]=args.filter(arg=>arg!=='--baseline' && arg!=='--resize-baseline');
if(!build)throw Error('Pass the directory containing web-present-check.mjs and .wasm');
const assets=new Map([
    ['/probe.mjs',resolve(here,'probe.mjs')],['/game.css',resolve(root,'hosts/web-game/game.css')],
    ['/game-viewport.mjs',resolve(root,'platform/web/game-viewport.mjs')],
    ...['web-present-check.mjs','web-present-check.wasm'].map(f=>['/'+f,resolve(build,f)])
]);
const server=createServer(async(req,res)=>{
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    if(req.url==='/'){
        res.setHeader('Content-Type','text/html; charset=utf-8');
        return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="stylesheet" href="/game.css"><section id="stage"><canvas id="canvas" width="1280" height="720" tabindex="0"></canvas></section><script type="module" src="/probe.mjs"></script>');
    }
    const file=assets.get(req.url);
    if(!file)return res.writeHead(404).end();
    res.setHeader('Content-Type',file.endsWith('.wasm')?'application/wasm':file.endsWith('.css')?'text/css':'text/javascript');
    try{res.end(await readFile(file));}catch{res.writeHead(404).end();}
});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
let browser;const rows=[],failures=[];
try{
    browser=process.env.WEBKIT==='1'?await webkit.launch():await chromium.launch({
        executablePath:process.env.CHROME_BIN||undefined,args:['--enable-unsafe-swiftshader']});
    const portrait={width:390,height:844},landscape={width:844,height:390};
    const widthLimited={width:844,height:475};
    const devices=[[2.75,false],[3,false],[4,false],[3,true]];
    const resizeFrames=[
        {name:'1024×576 movie before resize'},
        {name:'1024×576 movie after resize',legacyPortion:.8},
        {name:'800×450 movie before resize'},
        {name:'800×450 movie after resize',legacyPortion:.625},
        {name:'intentional partial movie',partial:true},
    ];
    for(const [dpr,landscapeStart] of devices){
        const context=await browser.newContext({viewport:landscapeStart?widthLimited:portrait,deviceScaleFactor:dpr,isMobile:true,hasTouch:true});
        try{
            const page=await context.newPage();let pageError;
            page.on('pageerror',e=>{pageError=e;});
            await page.goto('http://127.0.0.1:'+server.address().port);
            await page.waitForFunction(()=>window.probe?.ready||window.probe?.error,undefined,{timeout:20000}).catch(e=>{throw pageError||e;});
            async function capture(step,command){
                await page.evaluate(c=>{window.probe.result=null;window.probe.command=c;},command);
                await page.waitForFunction(()=>window.probe.result||window.probe.error,undefined,{timeout:10000});
                const row=await page.evaluate(()=>{if(window.probe.error)throw Error(window.probe.error);return window.probe.result;});
                row.step=step;rows.push(row);
                const frameCases=[{name:'windowed game coverage'},{name:'saved-fullscreen movie coverage'}];
                if(command===5 || command===6)frameCases.push(...resizeFrames);
                assert.equal(row.dpr,dpr);assert.equal(row.frames.length,frameCases.length,'Capture every real SDL swap');
                const [x,y,w,h]=row.css;
                await page.evaluate(()=>window.probe.touch.length=0);
                await page.touchscreen.tap(Math.round(x+w*.73),Math.round(y+h*.24));
                await page.waitForFunction(()=>window.probe.touch.length>0,undefined,{timeout:5000});
                row.touch=await page.evaluate(()=>window.probe.touch[0]);
                function check(ok,what){if(!ok)failures.push({dpr,step,what});}
                const [safeTop,safeRight,safeBottom,safeLeft]=row.insets;
                const availableWidth=row.viewport[0]-safeLeft-safeRight,availableHeight=row.viewport[1]-safeTop-safeBottom;
                const fittedWidth=Math.min(availableWidth,availableHeight*16/9),fittedHeight=fittedWidth*9/16;
                check(Math.abs(w-fittedWidth)<1 && Math.abs(h-fittedHeight)<1 &&
                    Math.abs(x-safeLeft-(availableWidth-w)/2)<1 && Math.abs(y-safeTop-(availableHeight-h)/2)<1,'fitted 16:9 screen rectangle');
                check(Math.abs(row.logical[0]-w)<1.01 && Math.abs(row.logical[1]-h)<1.01,'SDL logical size vs CSS');
                check(row.backing.every((n,i)=>Math.abs(n-[w,h][i]*dpr)<=1),'backing store vs CSS × DPR');
                check(row.desktop.join() === '1280,720' && row.usable.join() === '1280,720','guest display and usable bounds');
                check(row.screenMetrics.join() === row.desktop.join(),'guest screen metrics vs display mode');
                check(Math.abs(row.touch[0]-1280*.73)<8 && Math.abs(row.touch[1]-720*.24)<8,'SDL touch vs source coordinates');
                for(const [i,frame] of row.frames.entries()){
                    const [width,height]=frame.buffer,[left,low,paintWidth,paintHeight]=frame.painted;
                    const edge=2; // The CSS-to-physical and aspect fits round independently.
                    const near=(a,b)=>Math.abs(a-b)<=edge;
                    const {name,legacyPortion,partial}=frameCases[i];
                    frame.name=name;
                    check(row.drawable.join()===frame.buffer.join(),'SDL drawable vs GL buffer');
                    if(partial){
                        check(near(left,width/4) && near(low,height/4) && near(paintWidth,width/2) && near(paintHeight,height/2)
                            && frame.colors.join()==='0,0,0,0',name);
                        continue;
                    }
                    if(resizeBaseline && legacyPortion){
                        check(near(left,0) && near(low,height*(1-legacyPortion)) && near(paintWidth,width*legacyPortion)
                            && near(paintHeight,height*legacyPortion) && frame.colors.join()==='1,0,0,0',name+' baseline shape');
                    }
                    check(near(left,0) && near(low,0) && near(left+paintWidth,width) && near(low+paintHeight,height)
                        && frame.colors.join()==='1,2,4,3',name);
                }
                return row;
            }
            const start=landscapeStart?'landscape':'portrait',end=landscapeStart?'portrait':'landscape';
            await capture(start+'/open',1);await capture(start+'/guest-1280',2);
            await page.setViewportSize(widthLimited);
            await page.waitForFunction(() => {
                const canvas=document.querySelector('#canvas'),box=canvas.getBoundingClientRect();
                return Math.abs(canvas.width-box.width*devicePixelRatio)<=1 &&
                    Math.abs(canvas.height-box.height*devicePixelRatio)<=1;
            });
            await capture('landscape/full-width',baseline?1:resizeBaseline?6:5);
            await page.setViewportSize(landscapeStart?portrait:landscape);
            await page.locator('#stage').evaluate((stage,portraitNow)=>{
                // Synthetic notch and home indicator belong outside the picture.
                stage.style.setProperty('--safe-left',portraitNow?'0px':'42px');
                stage.style.setProperty('--safe-right',portraitNow?'0px':'19px');
                stage.style.setProperty('--safe-top',portraitNow?'41px':'0px');
                stage.style.setProperty('--safe-bottom',portraitNow?'32px':'15px');
            },landscapeStart);
            await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
            await capture(end+'/rotate',1);await capture(end+'/guest-800',3);
            await page.evaluate(()=>{window.probe.command=4;});
            await page.waitForFunction(()=>window.probe.exit===0,undefined,{timeout:5000});
        }finally{await context.close();}
    }
    if(report)await writeFile(report,JSON.stringify({baseline,resizeBaseline,rows,failures},null,2)+'\n');
    const labels=[...new Set(failures.map(f=>f.what))];
    console.log(rows.length+' measured phases; '+failures.length+' failing checks'+(labels.length?' ('+labels.join(', ')+')':''));
    if(baseline)assert(failures.some(f=>f.what==='saved-fullscreen movie coverage'),'Expected the old fullscreen presentation defect');
    else if(resizeBaseline)assert.deepEqual(failures,devices.flatMap(([dpr])=>resizeFrames.filter(f=>f.legacyPortion)
        .map(f=>({dpr,step:'landscape/full-width',what:f.name}))));
    else assert.deepEqual(failures,[]);
}finally{await browser?.close();await new Promise(ok=>server.close(ok));}
