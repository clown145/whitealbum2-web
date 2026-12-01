#pragma once
#include "widgets.hpp"
namespace wa2::window {
struct SdlHostOptions {
    bool embedded_gl{},mobile{};
    std::shared_ptr<Widgets> widgets;
    std::function<void()> frame_submitted;
    bool limit_60_fps{};
    std::function<void(std::string_view, std::int64_t, int, int)> movie_frame_submitted;
    std::function<void(bool)> menu_overlay;
    bool resize_full_client_movies{};
};
// The SDL main window, input mapping and frame submission hook are shared on
// desktop and mobile. Only native widget/device details differ.
std::shared_ptr<Host> sdl_host(SdlHostOptions);
}
