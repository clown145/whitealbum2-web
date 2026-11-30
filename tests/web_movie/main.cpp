#include "../../engine/movie_player.hpp"
#include "../../platform/file_io.hpp"
#include "../../platform/web/game-files.hpp"
#include <emscripten/em_asm.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <thread>

namespace {
using namespace std::chrono_literals;

bool has_picture(const wa2::movie::VideoFrame& frame) {
    const auto& luma = frame.planes[0];
    if (!luma.pixels || luma.width != frame.width || luma.height != frame.height ||
        luma.pitch < frame.width || !frame.planes[1].pixels || !frame.planes[2].pixels)
        throw std::runtime_error("Invalid decoded movie picture");
    int low = 255, high = 0;
    for (int y = 0; y < luma.height; y += 4) {
        for (int x = 0; x < luma.width; x += 4) {
            const int sample = luma.pixels[y * luma.pitch + x];
            low = std::min(low, sample);
            high = std::max(high, sample);
        }
        if (high - low > 8) return true;
    }
    return false;
}

void check(const char* name) {
    auto source = wa2::platform::open_resource_file(std::filesystem::path("/wa2") / name);
    auto mixer = std::make_shared<wa2::audio::Mixer>();
    wa2::movie::Player player(source, mixer);
    player.gain(1);
    std::array<float, 1600> stereo{};
    unsigned different = 0;
    int width = 0, height = 0;
    std::int64_t previous = -1, clock = 0;
    bool picture = false, sound = false;
    const auto deadline = std::chrono::steady_clock::now() + 45s;
    while (std::chrono::steady_clock::now() < deadline) {
        player.update(clock);
        if (auto error = player.failure(); !error.empty()) throw std::runtime_error(error);
        mixer->render(stereo, 48000);
        sound |= std::any_of(stereo.begin(), stereo.end(), [](float v) { return std::abs(v) > 1.f / 32768; });
        if (const auto frame = player.frame(); frame && frame->time_us != previous) {
            previous = frame->time_us;
            width = frame->width;
            height = frame->height;
            ++different;
            if (!picture) picture = has_picture(*frame);
        }
        const auto stats = player.statistics();
        if (picture && sound && different >= 3 && stats.reader.video_frames >= 3 && stats.reader.audio_frames >= 2) {
            MAIN_THREAD_EM_ASM({
                Module['wa2ClipResult'](UTF8ToString($0), $1, $2, $3, $4, $5, $6);
            }, name, width, height, different, double(stats.reader.video_frames),
               double(stats.reader.audio_frames), double(previous));
            return;
        }
        if (player.finished()) break;
        clock += 16667;
        std::this_thread::sleep_for(2ms);
    }
    throw std::runtime_error(std::string("No moving non-uniform video and non-silent PCM from ") + name);
}
}

int main(int argc, char** argv) {
    try {
        if (argc < 2) throw std::runtime_error("Supply movie paths relative to the mounted resource folder");
        wa2::web::mount_game_files();
        for (int i = 1; i < argc; ++i) check(argv[i]);
        return 0;
    } catch (const std::exception& error) {
        MAIN_THREAD_EM_ASM({ Module['wa2ClipError'](UTF8ToString($0)); }, error.what());
        return 1;
    }
}
