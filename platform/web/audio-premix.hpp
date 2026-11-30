#pragma once
#include "../../engine/pcm_audio.hpp"
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

namespace wa2::web {

// One producer and one consumer. Unsigned frame indices can wrap after
// 2^32 frames; the power-of-two backing keeps their slot mapping continuous.
class StereoFifo {
    static_assert(std::atomic<std::uint32_t>::is_always_lock_free);
    const std::uint32_t capacity_;
    std::vector<float> samples_;
    alignas(64) std::atomic<std::uint32_t> read_{0};
    alignas(64) std::atomic<std::uint32_t> written_{0};

    std::uint32_t slot(std::uint32_t frame) const { return frame & (capacity_ - 1); }

public:
    explicit StereoFifo(unsigned capacity)
        : capacity_(capacity) {
        if (!std::has_single_bit(capacity) || capacity >= (1u << 31))
            throw std::invalid_argument("Stereo FIFO needs a power-of-two frame capacity");
        samples_.resize(std::size_t(capacity) * 2);
    }

    unsigned capacity() const noexcept { return capacity_; }
    const float* samples() const noexcept { return samples_.data(); }
    const auto* writtenCounter() const noexcept { return &written_; }
    auto* readCounter() noexcept { return &read_; }

    unsigned writable() const noexcept {
        const auto written = written_.load(std::memory_order_relaxed);
        return capacity_ - (written - read_.load(std::memory_order_acquire));
    }

    unsigned write(std::span<const float> source) noexcept {
        const auto count = static_cast<unsigned>(std::min<std::size_t>(source.size() / 2, writable()));
        const auto written = written_.load(std::memory_order_relaxed);
        const auto start = slot(written);
        const auto first = std::min(count, capacity_ - start);
        std::copy_n(source.begin(), first * 2, samples_.data() + start * 2);
        std::copy_n(source.begin() + first * 2, (count - first) * 2, samples_.data());
        written_.store(written + count, std::memory_order_release);
        return count;
    }

    unsigned read(std::span<float> output) noexcept {
        const auto read = read_.load(std::memory_order_relaxed);
        const auto available = written_.load(std::memory_order_acquire) - read;
        const auto count = static_cast<unsigned>(std::min<std::size_t>(output.size() / 2, available));
        const auto start = slot(read);
        const auto first = std::min(count, capacity_ - start);
        std::copy_n(samples_.data() + start * 2, first * 2, output.begin());
        std::copy_n(samples_.data(), (count - first) * 2, output.begin() + first * 2);
        read_.store(read + count, std::memory_order_release);
        std::fill(output.begin() + count * 2, output.end(), 0.f);
        return count;
    }
};

// Only the producer enters Mixer, which takes locks also used by the game
// and decoders. The browser's AudioWorklet consumes the published ring.
class AudioPremix {
    audio::Mixer& mixer_;
    std::atomic<std::uint64_t>& errors_;
    const unsigned rate_;
    StereoFifo fifo_;
    std::mutex mutex_;
    std::condition_variable changed_;
    bool paused_{true}, stopping_{}, rendering_{};
    std::thread producer_;

    void produce() {
        std::array<float, 1024> block;
        std::unique_lock lock(mutex_);
        while (!stopping_) {
            if (paused_) {
                changed_.wait(lock, [&]{ return stopping_ || !paused_; });
                continue;
            }
            const auto frames = std::min(fifo_.writable(), unsigned(block.size() / 2));
            if (!frames) {
                // The callback never waits on or notifies a condition variable.
                changed_.wait_for(lock, std::chrono::milliseconds(2));
                continue;
            }
            auto output = std::span(block).first(frames * 2);
            rendering_ = true;
            lock.unlock();
            try { mixer_.render(output, rate_); }
            catch (...) {
                std::fill(output.begin(), output.end(), 0.f);
                errors_.fetch_add(1, std::memory_order_relaxed);
            }
            fifo_.write(output);
            lock.lock();
            rendering_ = false;
            if (paused_) changed_.notify_all();
        }
    }

public:
    AudioPremix(audio::Mixer& mixer, unsigned rate, unsigned capacityFrames,
                std::atomic<std::uint64_t>& errors)
        : mixer_(mixer), errors_(errors), rate_(rate),
          fifo_(capacityFrames),
          producer_(&AudioPremix::produce, this) {}

    ~AudioPremix() {
        { std::lock_guard lock(mutex_); stopping_ = true; }
        changed_.notify_one();
        producer_.join();
    }

    void pause(bool value) {
        // Returning from pause(true) guarantees no more mixer cursor advances.
        // Retain the already rendered frames at their original playback position.
        std::unique_lock lock(mutex_);
        paused_ = value;
        if (value) changed_.wait(lock, [&]{ return !rendering_; });
        lock.unlock();
        changed_.notify_one();
    }

    StereoFifo& fifo() noexcept { return fifo_; }
    unsigned read(std::span<float> output) noexcept { return fifo_.read(output); }
};

} // namespace wa2::web
