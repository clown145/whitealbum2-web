// Finite memory-only test driver for web_bgm_timeline.mjs --component.
// Pipe locally decoded stereo signed-16 PCM into the same Mixer used by
// DirectSound and send its output to the browser device FIFO.
#include "../engine/pcm_audio.hpp"
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <span>
#include <vector>

int main(int argc, char** argv) {
    if (argc != 4 && (argc != 5 || std::strcmp(argv[4], "guard"))) return 2;
    const auto rate = std::atoi(argv[1]), half = std::atoi(argv[2]), hold_seconds = std::atoi(argv[3]);
    if (rate < 8000 || rate > 96000 || half < 128 || half > rate * 3 || hold_seconds < 0 || hold_seconds > 12) return 2;
    constexpr int source_rate = 48000, channels = 2, frame_bytes = channels * sizeof(std::int16_t);
    const auto total = rate * (14 + hold_seconds);
    std::vector<std::int16_t> song(channels * (source_rate * (14 + hold_seconds) + 2 * half));
    std::vector<float> output(256);
    if (std::fread(song.data(), sizeof(std::int16_t), song.size(), stdin) != song.size()) return 3;
    wa2::audio::Mixer mixer;
    mixer.guard_streamed_loops(argc == 5);
    const auto half_bytes = static_cast<std::uint32_t>(half * frame_bytes);
    auto sound = mixer.create({source_rate, channels, wa2::audio::Encoding::signed16}, 2 * half_bytes);
    int next = 0;
    auto upload = [&](unsigned slot) {
        sound->edit(slot * half_bytes, half_bytes, [&](std::span<std::uint8_t> target) {
            std::memcpy(target.data(), song.data() + channels * next, target.size());
        });
        next += half;
    };
    // AOT arms two auto-reset events at 0.1 and 1.1 s in the two-second
    // secondary buffer, plus a stop event. Only the first half starts filled.
    std::array<bool, 2> pending{};
    const auto offset = static_cast<unsigned>(half / 10 * frame_bytes);
    if (!sound->notifications({{offset, [&]{pending[0] = true;}},
            {half_bytes + offset, [&]{pending[1] = true;}}, {wa2::audio::Notification::stopped, []{}}}, true)) return 6;
    upload(0);
    sound->play(true);
    for (int frame = 0; frame < total; ) {
        // The render thread keeps advancing while the event consumer waits on
        // a resource. Repeated notifications coalesce on each auto-reset event.
        if (frame < 8 * rate || frame >= (8 + hold_seconds) * rate) {
            for (unsigned event = 0; event < pending.size(); ++event) {
                if (pending[event]) { pending[event] = false; upload(1 - event); }
            }
        }
        const int count = std::min(128, total - frame);
        mixer.render(std::span(output).first(count * 2), rate);
        if (std::fwrite(output.data(), sizeof(float) * 2, count, stdout) != static_cast<unsigned>(count)) return 4;
        frame += count;
    }
}
