/*
  Simple DirectMedia Layer
  Copyright (C) 1997-2025 Sam Lantinga <slouken@libsdl.org>

  This software is provided 'as-is', without any express or implied
  warranty.  In no event will the authors be held liable for any damages
  arising from the use of this software.

  Permission is granted to anyone to use this software for any purpose,
  including commercial applications, and to alter it and redistribute it
  freely, subject to the following restrictions:

  1. The origin of this software must not be misrepresented; you must not
     claim that you wrote the original software. If you use this software
     in a product, an acknowledgment in the product documentation would be
     appreciated but is not required.
  2. Altered source versions must be plainly marked as such, and must not be
     misrepresented as being the original software.
  3. This notice may not be removed or altered from any source distribution.
*/
#include "../../SDL_internal.h"

#if defined(SDL_VIDEO_DRIVER_EMSCRIPTEN) && defined(SDL_VIDEO_OPENGL_EGL)

#include <emscripten/emscripten.h>
#include <GLES2/gl2.h>

#include "SDL_emscriptenvideo.h"
#include "SDL_emscriptenopengles.h"
#include "SDL_hints.h"

#ifdef WA2_BROWSER_WEBGL
/* WA2 browser host adaptation. The application pthread runs a synchronous
   game loop. Emscripten's threaded GL entry points proxy to the DOM owner.
   An offscreen framebuffer is explicitly blitted at each SDL swap. */
#include <emscripten/atomic.h>
#include <emscripten/html5_webgl.h>
#include <emscripten/threading.h>

typedef struct
{
    EMSCRIPTEN_WEBGL_CONTEXT_HANDLE handle;
    int interval;
} WA2WebGLContext;

int Emscripten_GLES_LoadLibrary(_THIS, const char *path)
{
    if (path && *path) {
        return SDL_SetError("WebGL uses the linked Emscripten GL library");
    }
    return 0;
}

void Emscripten_GLES_UnloadLibrary(_THIS)
{
}

void *Emscripten_GLES_GetProcAddress(_THIS, const char *name)
{
    return emscripten_webgl_get_proc_address(name);
}

int Emscripten_GLES_MakeCurrent(_THIS, SDL_Window *window, SDL_GLContext raw)
{
    const WA2WebGLContext *context = (const WA2WebGLContext *)raw;
    if (emscripten_webgl_make_context_current(context ? context->handle : 0) != EMSCRIPTEN_RESULT_SUCCESS) {
        return SDL_SetError("Cannot make browser WebGL context current");
    }
    return 0;
}

SDL_GLContext Emscripten_GLES_CreateContext(_THIS, SDL_Window *window)
{
    SDL_WindowData *data = (SDL_WindowData *)window->driverdata;
    EmscriptenWebGLContextAttributes attrs;
    WA2WebGLContext *context = (WA2WebGLContext *)SDL_calloc(1, sizeof(*context));
    if (!context) {
        SDL_OutOfMemory();
        return NULL;
    }
    emscripten_webgl_init_context_attributes(&attrs);
    attrs.majorVersion = 2;
    attrs.minorVersion = 0;
    attrs.alpha = _this->gl_config.alpha_size > 0;
    attrs.depth = _this->gl_config.depth_size > 0;
    attrs.stencil = _this->gl_config.stencil_size > 0;
    attrs.antialias = _this->gl_config.multisamplebuffers > 0;
    attrs.explicitSwapControl = true;
    attrs.renderViaOffscreenBackBuffer = true;
    attrs.proxyContextToMainThread = EMSCRIPTEN_WEBGL_CONTEXT_PROXY_ALWAYS;
    context->handle = emscripten_webgl_create_context(data->canvas_id, &attrs);
    if (!context->handle) {
        SDL_free(context);
        SDL_SetError("Cannot create the proxied WebGL 2 context for the DOM canvas");
        return NULL;
    }
    if (Emscripten_GLES_MakeCurrent(_this, window, context) < 0) {
        emscripten_webgl_destroy_context(context->handle);
        SDL_free(context);
        return NULL;
    }
    Emscripten_UpdateDrawableSize(data, context->handle);
    return context;
}

void Emscripten_GLES_DeleteContext(_THIS, SDL_GLContext raw)
{
    WA2WebGLContext *context = (WA2WebGLContext *)raw;
    if (context) {
        emscripten_webgl_destroy_context(context->handle);
        SDL_free(context);
    }
}

int Emscripten_GLES_SetSwapInterval(_THIS, int interval)
{
    WA2WebGLContext *context = (WA2WebGLContext *)SDL_GL_GetCurrentContext();
    if (!context || (interval != 0 && interval != 1)) {
        return SDL_SetError("WebGL swap interval must be 0 or 1 with a current context");
    }
    context->interval = interval;
    return 0;
}

int Emscripten_GLES_GetSwapInterval(_THIS)
{
    const WA2WebGLContext *context = (const WA2WebGLContext *)SDL_GL_GetCurrentContext();
    return context ? context->interval : 0;
}

int Emscripten_GLES_SwapWindow(_THIS, SDL_Window *window)
{
    if (emscripten_webgl_commit_frame() != EMSCRIPTEN_RESULT_SUCCESS) {
        return SDL_SetError("Cannot present the WebGL framebuffer");
    }
    if (Emscripten_GLES_GetSwapInterval(_this) && !emscripten_is_main_browser_thread()) {
        Uint32 ready = 0;
        MAIN_THREAD_EM_ASM({
            const index = $0 >>> 2;
            let completed = false;
            const wake = () => {
                if (completed) return;
                completed = true;
                clearTimeout(timer);
                cancelAnimationFrame(frame);
                Atomics.store(HEAP32, index, 1);
                Atomics.notify(HEAP32, index);
            };
            const frame = requestAnimationFrame(wake);
            const timer = setTimeout(wake, 100);
        }, &ready);
        while (!emscripten_atomic_load_u32(&ready)) {
            emscripten_futex_wait(&ready, 0, 1000);
        }
    }
    return 0;
}

#else
#define LOAD_FUNC(NAME) _this->egl_data->NAME = NAME;

/* EGL implementation of SDL OpenGL support */

int Emscripten_GLES_LoadLibrary(_THIS, const char *path)
{
    /*we can't load EGL dynamically*/
    _this->egl_data = (struct SDL_EGL_VideoData *) SDL_calloc(1, sizeof(SDL_EGL_VideoData));
    if (!_this->egl_data) {
        return SDL_OutOfMemory();
    }

    /* Emscripten forces you to manually cast eglGetProcAddress to the real
       function type; grep for "__eglMustCastToProperFunctionPointerType" in
       Emscripten's egl.h for details. */
    _this->egl_data->eglGetProcAddress = (void *(EGLAPIENTRY *)(const char *)) eglGetProcAddress;

    LOAD_FUNC(eglGetDisplay);
    LOAD_FUNC(eglInitialize);
    LOAD_FUNC(eglTerminate);
    LOAD_FUNC(eglChooseConfig);
    LOAD_FUNC(eglGetConfigAttrib);
    LOAD_FUNC(eglCreateContext);
    LOAD_FUNC(eglDestroyContext);
    LOAD_FUNC(eglCreateWindowSurface);
    LOAD_FUNC(eglDestroySurface);
    LOAD_FUNC(eglMakeCurrent);
    LOAD_FUNC(eglSwapBuffers);
    LOAD_FUNC(eglSwapInterval);
    LOAD_FUNC(eglWaitNative);
    LOAD_FUNC(eglWaitGL);
    LOAD_FUNC(eglBindAPI);
    LOAD_FUNC(eglQueryString);
    LOAD_FUNC(eglGetError);

    _this->egl_data->egl_display = _this->egl_data->eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (!_this->egl_data->egl_display) {
        return SDL_SetError("Could not get EGL display");
    }

    if (_this->egl_data->eglInitialize(_this->egl_data->egl_display, NULL, NULL) != EGL_TRUE) {
        return SDL_SetError("Could not initialize EGL");
    }

    if (path) {
        SDL_strlcpy(_this->gl_config.driver_path, path, sizeof(_this->gl_config.driver_path) - 1);
    } else {
        *_this->gl_config.driver_path = '\0';
    }

    return 0;
}

SDL_EGL_CreateContext_impl(Emscripten)
SDL_EGL_MakeCurrent_impl(Emscripten)

int Emscripten_GLES_SwapWindow(_THIS, SDL_Window *window)
{
    EGLBoolean ret = SDL_EGL_SwapBuffers(_this, ((SDL_WindowData *) window->driverdata)->egl_surface);
    if (emscripten_has_asyncify() && SDL_GetHintBoolean(SDL_HINT_EMSCRIPTEN_ASYNCIFY, SDL_TRUE)) {
        /* give back control to browser for screen refresh */
        emscripten_sleep(0);
    }
    return ret;
}

#endif /* WA2_BROWSER_WEBGL */
#endif /* SDL_VIDEO_DRIVER_EMSCRIPTEN && SDL_VIDEO_OPENGL_EGL */

/* vi: set ts=4 sw=4 expandtab: */
