#define SDL_MAIN_HANDLED
#include "../shared/startup.hpp"
#include "../../platform/compat/resource_mount.hpp"
#include "../../platform/compat/save_files.hpp"
#include "../../platform/web/game-files.hpp"
#include "../../platform/web/story-position.hpp"
#include "../../platform/window/native_widgets.hpp"
#include "../../platform/window/sdl_host.hpp"
#include <SDL.h>
#include <emscripten/em_asm.h>
#include <emscripten/threading.h>
#include <winrecomp/win32_state.hpp>
#include <cstdio>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace {
void report(const char* event, const char* detail = "") {
    MAIN_THREAD_EM_ASM({
        Module['wa2HostEvent'](UTF8ToString($0), UTF8ToString($1));
    }, event, detail);
}
}

int main(int argc, char** argv) {
    try {
        if (emscripten_is_main_browser_thread())
            throw std::runtime_error("The shared game must execute on its application pthread");
        SDL_SetMainReady();
        SDL_SetHint(SDL_HINT_EMSCRIPTEN_KEYBOARD_ELEMENT, "#canvas");
        wa2::host::Startup startup;
        std::vector<std::string_view> arguments;
        for (int i = 1; i < argc; ++i) arguments.emplace_back(argv[i]);
        for (std::size_t i = 0; i < arguments.size(); ++i) {
            if (!wa2::resource::language_launch_option(arguments, i, startup.language))
                throw std::runtime_error("Unknown browser launch argument: " + std::string(arguments[i]));
        }

        wa2::web::mount_game_files();
        startup.options.data_root = "/saves/wa2-main";
        std::filesystem::create_directories(startup.options.data_root);
        startup.options.allow_file_write = true;
        startup.files = wa2::platform::compat::local_files(startup.options.data_root);
        wa2::web::StoryPosition story;
        wr::Process* live_process = nullptr;
        const bool observe_saves = wa2::web::observes_game_saves();
        startup.mount_resources = [&live_process, &story, observe_saves](wr::Process& process) {
            auto mount = wa2::platform::compat::local_resource_mount("/wa2");
            wa2::platform::compat::install_resource_mount(process, std::move(mount));
            if (observe_saves) process.state().prepare_mutable_file_close = [root = process.options.data_root](const auto& path) {
                return wa2::web::capture_game_save(root, path);
            };
            // Shutdown hooks run in reverse order. Disarm these diagnostics
            // before the media graph restores a frame while releasing its GL view.
            process.state().shutdown.push_back([&live_process, &story] { live_process = nullptr; story.invalidate(); });
            live_process = &process;
        };
        wa2::window::SdlHostOptions window;
        window.embedded_gl = true;
        window.resize_full_client_movies = true;
        window.menu_overlay = [](bool shown) { report("menu-bar", shown ? "show" : "hide"); };
        window.widgets = wa2::window::native_widgets();
        window.frame_submitted = [&live_process, &story, frames = std::uint64_t{}, last_graph = std::string{}]() mutable {
            ++frames;
            if (live_process) story.sample(*live_process);
            if (frames == 1 || frames == 120 || frames == 600 || frames == 1800) report("frame", std::to_string(frames).c_str());
            if ((frames == 120 || frames % 600 == 0) && live_process) {
                const auto graph = live_process->state().reports.at("directshow")();
                if (graph != last_graph) {
                    report("movie-graph", graph.c_str());
                    last_graph = graph;
                }
            }
        };
        window.movie_frame_submitted = [name = std::string{}, previous_us = std::int64_t{-1},
                                        frames = std::uint64_t{}](std::string_view file, std::int64_t pts_us,
                                                                  int width, int height) mutable {
            if (name != file || pts_us < previous_us) {
                name = file;
                frames = 0;
            }
            previous_us = pts_us;
            ++frames;
            if (frames == 1 || frames % 120 == 0) {
                const auto detail = name + " frame=" + std::to_string(frames) + " pts_us=" +
                    std::to_string(pts_us) + " " + std::to_string(width) + "x" + std::to_string(height);
                report("movie-frame", detail.c_str());
            }
        };
        startup.window = wa2::window::sdl_host(std::move(window));
        report("enter");
        return static_cast<int>(wa2::host::run(std::move(startup)));
    } catch (const std::exception& error) {
        std::fprintf(stderr, "WA2 browser host: %s\n", error.what());
        report("error", error.what());
        return 1;
    }
}
