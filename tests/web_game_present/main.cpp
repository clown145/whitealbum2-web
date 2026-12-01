// No game executable, AOT program or resources. Exercise the actual SDL/GL
// backend and the shared frame, movie and pointer coordinate transforms.
#include "../../platform/render/frame_layout.hpp"
#include "../../platform/render/movie_layout.hpp"
#include "../../platform/window/native_widgets.hpp"
#include "../../platform/window/pointer_coordinates.hpp"
#include "../../platform/window/system_metrics.hpp"
#include <SDL.h>
#include <GLES3/gl3.h>
#include <emscripten/em_asm.h>
#include <array>
#include <cmath>
#include <cstdio>
#include <stdexcept>

using namespace wa2::graphics;
class FixtureSurface final : public SurfaceHost {
public:
    std::array<int,2> client{1280,720};
    SDL_Window* acquire(std::uint32_t,std::uint32_t,std::uint32_t,bool) override {return nullptr;}
    bool embedded_gl() const noexcept override {return true;}
    void source_cursor(std::int32_t,std::int32_t) override {}
    int cursor_visible(bool) override {return 0;}
    void frame_submitted() override {}
    std::array<int,2> client_size(std::uint32_t) const override {return client;}
};

static GLuint createPattern() {
    const std::array<unsigned char,16> colors{255,0,0,255, 0,255,0,255, 0,0,255,255, 255,255,0,255};
    GLuint texture{},fbo{};
    glGenTextures(1,&texture); glBindTexture(GL_TEXTURE_2D,texture);
    glTexImage2D(GL_TEXTURE_2D,0,GL_RGBA8,2,2,0,GL_RGBA,GL_UNSIGNED_BYTE,colors.data());
    glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_MIN_FILTER,GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_MAG_FILTER,GL_NEAREST);
    glGenFramebuffers(1,&fbo); glBindFramebuffer(GL_FRAMEBUFFER,fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER,GL_COLOR_ATTACHMENT0,GL_TEXTURE_2D,texture,0);
    if(glCheckFramebufferStatus(GL_FRAMEBUFFER)!=GL_FRAMEBUFFER_COMPLETE)throw std::runtime_error("incomplete pattern framebuffer");
    return fbo;
}
static void draw(SDL_Window* window, GLuint source, const FrameRect& rect,int height) {
    glDisable(GL_SCISSOR_TEST); glBindFramebuffer(GL_DRAW_FRAMEBUFFER,0);
    glClearColor(0,0,0,1); glClear(GL_COLOR_BUFFER_BIT);
    glBindFramebuffer(GL_READ_FRAMEBUFFER,source);
    glBlitFramebuffer(0,0,2,2,rect[0],height-rect[1],rect[2],height-rect[3],GL_COLOR_BUFFER_BIT,GL_NEAREST);
    if(glGetError()!=GL_NO_ERROR)throw std::runtime_error("pattern blit failed");
    SDL_GL_SwapWindow(window);
}
static void drawMovie(SDL_Window* window, GLuint source, const wa2::movie::VideoFrame& frame,
                      const MovieView& view, const ClientViewport& viewport, int height) {
    const auto movie=layout_movie(frame,view,viewport);
    if(!movie)throw std::runtime_error("invalid movie layout");
    const auto& d=movie->destination;
    draw(window,source,{int(std::lround(d[0])),int(std::lround(d[1])),
        int(std::lround(d[0]+d[2])),int(std::lround(d[1]+d[3]))},height);
}
int main() {
    try {
        SDL_SetMainReady();
        if(SDL_Init(SDL_INIT_VIDEO))throw std::runtime_error(SDL_GetError());
        SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK,SDL_GL_CONTEXT_PROFILE_ES);
        SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION,3);
        SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION,0);
        auto* window=SDL_CreateWindow("Synthetic presentation",0,0,1280,720,
            SDL_WINDOW_OPENGL|SDL_WINDOW_RESIZABLE|SDL_WINDOW_ALLOW_HIGHDPI);
        if(!window)throw std::runtime_error(SDL_GetError());
        auto context=SDL_GL_CreateContext(window);
        if(!context)throw std::runtime_error(SDL_GetError());
        SDL_GL_SetSwapInterval(0);
        const auto source=createPattern();
        FixtureSurface host;
        const auto widgets=wa2::window::native_widgets();
        MAIN_THREAD_EM_ASM({window.probe.ready=true;});
        for(;;) {
            SDL_Event event;
            while(SDL_PollEvent(&event))if(event.type==SDL_FINGERDOWN){
                int ww,wh,dw,dh;
                SDL_GetWindowSize(window,&ww,&wh);SDL_GL_GetDrawableSize(window,&dw,&dh);
                host.client={1280,720};
                const auto geometry=wa2::window::PointerCoordinates::from_client(ww,wh,dw,dh,host.client_viewport(1,dw,dh));
                const auto point=geometry.source(event.tfinger.x*ww,event.tfinger.y*wh);
                if(point)MAIN_THREAD_EM_ASM({window.probe.touch.push([$0,$1]);},(*point)[0],(*point)[1]);
            }
            const int command=MAIN_THREAD_EM_ASM_INT({const c=window.probe.command;window.probe.command=0;return c;});
            if(command==4)break;
            if(!command){SDL_Delay(5);continue;}
            if(command==2)SDL_SetWindowSize(window,1280,720);
            if(command==3)SDL_SetWindowSize(window,800,450);
            int ww,wh,dw,dh;
            SDL_GetWindowSize(window,&ww,&wh); SDL_GL_GetDrawableSize(window,&dw,&dh);
            SDL_DisplayMode mode{}; SDL_Rect usable{};
            if(SDL_GetCurrentDisplayMode(0,&mode) || SDL_GetDisplayUsableBounds(0,&usable))throw std::runtime_error(SDL_GetError());
            host.client={1280,720};
            const auto game=layout_frame(1280,720,{0,0,1280,720},{},host.client_viewport(1,dw,dh));
            if(!game)throw std::runtime_error("invalid game frame layout");
            draw(window,source,game->destination,dh);
            // Pair the fullscreen client chosen from Win32 metrics with a
            // movie destination based on the D3D display mode.
            const auto screen_metric=[&](int index){
                return widgets->system_metric(index).value_or(*wa2::window::surface_metric(index,0,0,mode.w,mode.h));
            };
            const std::array screenMetrics{screen_metric(0),screen_metric(1)};
            host.client=screenMetrics;
            wa2::movie::VideoFrame frame; frame.width=1280;frame.height=720;
            MovieView view;view.source={0,0,frame.width,frame.height};
            view.set_window_position({0,0,mode.w,mode.h},host.client);
            drawMovie(window,source,frame,view,host.client_viewport(1,dw,dh),dh);
            if(command==5 || command==6){
                MovieView opening;opening.source=view.source;
                for(const auto client:{std::array{1024,576},std::array{800,450}}){
                    host.client=client;
                    const std::array position{0,0,client[0],client[1]};
                    if(command==6)opening.destination=position; // Previous absolute setter.
                    else opening.set_window_position(position,client);
                    drawMovie(window,source,frame,opening,host.client_viewport(1,dw,dh),dh);
                    // The already configured movie survives the startup window command.
                    host.client={1280,720};
                    drawMovie(window,source,frame,opening,host.client_viewport(1,dw,dh),dh);
                }
                host.client={1024,576};
                opening.set_window_position({320,180,640,360},host.client);
                host.client={1280,720};
                drawMovie(window,source,frame,opening,host.client_viewport(1,dw,dh),dh);
            }
            MAIN_THREAD_EM_ASM({window.probe.complete({logical:[$0,$1],drawable:[$2,$3],desktop:[$4,$5],usable:[$6,$7],screenMetrics:[$8,$9]});},
                ww,wh,dw,dh,mode.w,mode.h,usable.w,usable.h,screenMetrics[0],screenMetrics[1]);
        }
        SDL_GL_DeleteContext(context);SDL_DestroyWindow(window);SDL_Quit();return 0;
    }catch(const std::exception& error){
        std::fprintf(stderr,"Synthetic presentation: %s\n",error.what());return 1;
    }
}
