#include "../sdl_audio.hpp"
#include "audio-premix.hpp"
#include <emscripten/atomic.h>
#include <emscripten/em_asm.h>
#include <bit>
#include <cmath>

namespace wa2::platform {
namespace {
constexpr char defaultDevice[] = "System audio output device";
static_assert(sizeof(std::atomic<std::uint32_t>) == 4 && std::atomic<std::uint32_t>::is_always_lock_free);
}

struct SdlAudio::Impl {
    audio::Mixer& mixer;
    std::unique_ptr<web::AudioPremix> producer;
    std::atomic<std::uint64_t> errors{0};
    std::atomic<std::uint32_t> detached{0};
    unsigned device{}, rate{}, lastQuantum{};
    std::uint64_t closedCallbacks{}, closedFrames{};
    std::string error;

    explicit Impl(audio::Mixer& value) : mixer(value) { mixer.guard_streamed_loops(true); }

    AudioStatus status(bool finalize = false) const {
        double values[3]{};
        if (device) MAIN_THREAD_EM_ASM({
            const output = Module['wa2Audio'];
            const stats = output.deviceStats($0);
            const values = new Float64Array(wasmMemory.buffer, $1, 3);
            values[0] = stats.callbacks;
            values[1] = stats.renderedFrames;
            values[2] = stats.quantumFrames;
            if ($2) output.finishClose($0);
        }, device, values, int(finalize));
        return {rate, device ? unsigned(values[2]) : lastQuantum,
                closedCallbacks + std::uint64_t(values[0]), closedFrames + std::uint64_t(values[1]),
                errors.load(std::memory_order_relaxed), "AudioWorklet", error};
    }
};

SdlAudio::SdlAudio(audio::Mixer& mixer) : impl_(std::make_unique<Impl>(mixer)) {}
SdlAudio::~SdlAudio() { close(); }
std::vector<std::string> SdlAudio::devices() { return {defaultDevice}; }

bool SdlAudio::open(const std::string& name) {
    auto& s = *impl_;
    if (s.device) return true;
    if (!name.empty() && name != defaultDevice) {
        s.error = "Unknown browser audio output device";
        return false;
    }
    try {
        const auto rate = MAIN_THREAD_EM_ASM_INT({ return Module['wa2Audio']?.context.sampleRate || 0; });
        if (rate < 1000 || rate > 384000) throw std::runtime_error("Invalid Web Audio sample rate");
        s.rate = unsigned(rate);
        // 64–128 ms at the actual device rate. Only the first 20 ms need to
        // be primed before playback, with capacity for longer producer stalls.
        const auto capacity = std::bit_ceil((s.rate * 64 + 999) / 1000);
        s.producer = std::make_unique<web::AudioPremix>(s.mixer, s.rate, capacity, s.errors);
        auto& fifo = s.producer->fifo();
        s.detached.store(0, std::memory_order_relaxed);
        s.device = MAIN_THREAD_EM_ASM_INT({
            return Module['wa2Audio'].open(wasmMemory.buffer, $0 >>> 0, $1 >>> 0, $2 >>> 0, $3 >>> 0, $4);
        }, fifo.samples(), fifo.readCounter(), fifo.writtenCounter(), &s.detached, capacity);
        if (!s.device) throw std::runtime_error("Could not open Web Audio worklet");
        pause(false);
        s.error.clear();
        return true;
    } catch (const std::exception& e) {
        close();
        s.error = e.what();
        return false;
    }
}

void SdlAudio::pause(bool paused) {
    auto& s = *impl_;
    if (!s.device) return;
    if (!paused) s.producer->pause(false);
    MAIN_THREAD_EM_ASM({ Module['wa2Audio'].pause($0, !!$1); }, s.device, int(paused));
    if (paused) s.producer->pause(true);
}

void SdlAudio::close() {
    auto& s = *impl_;
    if (s.device) {
        const auto idle = MAIN_THREAD_EM_ASM_INT({ return +Module['wa2Audio'].beginClose($0); }, s.device);
        // A worklet can finish its current quantum independently of a busy
        // DOM thread. Never recycle its Wasm addresses while that read is live.
        if (!idle) while (!s.detached.load(std::memory_order_acquire))
            emscripten_atomic_wait_u32(&s.detached, 0, 1000000);
        const auto final = s.status(true);
        s.closedCallbacks = final.callbacks;
        s.closedFrames = final.rendered_frames;
        s.lastQuantum = final.frames;
        s.device = 0;
    }
    s.producer.reset();
}

AudioStatus SdlAudio::status() const { return impl_->status(); }
}
