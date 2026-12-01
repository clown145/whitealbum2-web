// Loaded only by the synthetic test page. Read the actual display framebuffer
// inside the final swap, before the browser may discard its contents.
import { installGameViewport } from './game-viewport.mjs';
import create from './web-present-check.mjs';

const canvas = document.querySelector('#canvas');
installGameViewport(document.querySelector('#stage'),canvas);
const probe=window.probe={command:0,frames:[],touch:[],ready:false,error:'',result:null};
function inspect(gl) {
    const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
    const previous=gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);
    let left=w,low=h,right=-1,high=-1;
    function stripe(x,y,width,height) {
        const bytes=new Uint8Array(width*height*4);
        gl.readPixels(x,y,width,height,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
        for(let i=0;i<bytes.length/4;i++){
            if(Math.max(bytes[i*4],bytes[i*4+1],bytes[i*4+2])<150)continue;
            const px=x+i%width,py=y+Math.floor(i/width);
            left=Math.min(left,px);right=Math.max(right,px);low=Math.min(low,py);high=Math.max(high,py);
        }
    }
    try {
        // A center cross measures the bounds of a centered image even when
        // incorrect desktop dimensions confine it to a tiny rectangle.
        for(const f of [.01,.5,.99]){stripe(0,Math.floor(h*f),w,1);stripe(Math.floor(w*f),0,1,h);}
        const colors=[];
        for(const [x,y] of [[.12,.88],[.88,.88],[.12,.12],[.88,.12]]){
            const b=new Uint8Array(4);
            gl.readPixels(Math.floor(x*w),Math.floor(y*h),1,1,gl.RGBA,gl.UNSIGNED_BYTE,b);
            colors.push((b[0]>150?1:0)|(b[1]>150?2:0)|(b[2]>150?4:0));
        }
        return {buffer:[w,h],painted:[left,low,right-left+1,high-low+1],colors};
    }finally{gl.bindFramebuffer(gl.READ_FRAMEBUFFER,previous);}
}
for(const name of ['blitFramebuffer','drawArrays']){
    const original=WebGL2RenderingContext.prototype[name];
    WebGL2RenderingContext.prototype[name]=function(...args){
        const result=original.apply(this,args);
        if(this.canvas===canvas && this.getParameter(this.DRAW_FRAMEBUFFER_BINDING)===null)
            probe.frames.push(inspect(this));
        return result;
    };
}
probe.complete=data=>{
    const box=canvas.getBoundingClientRect();
    const stage=getComputedStyle(document.querySelector('#stage'));
    probe.result={...data,frames:probe.frames.splice(0),css:[box.x,box.y,box.width,box.height],
        viewport:[innerWidth,innerHeight],insets:[stage.paddingTop,stage.paddingRight,stage.paddingBottom,stage.paddingLeft].map(parseFloat),
        screen:[screen.width,screen.height],backing:[canvas.width,canvas.height],dpr:devicePixelRatio};
};
create({canvas,wa2Widgets:{connect(){},disconnect(){}},
    onAbort:reason=>{probe.error=String(reason);},onExit:code=>{probe.exit=code;},
    printErr:line=>console.error(line)}).catch(e=>{probe.error=String(e);});
