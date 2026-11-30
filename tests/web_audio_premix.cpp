// Finite PCM-only check; no physical audio backend or game inputs.
#include "../platform/web/audio-premix.hpp"
#include <cstring>
#include <iostream>

namespace {
using namespace std::chrono_literals;

void require(bool result, const char* reason) {
    if (!result) throw std::runtime_error(reason);
}

void checkFifo() {
    wa2::web::StereoFifo queue(4);
    const std::array<float, 12> samples{1,-1,2,-2,3,-3,4,-4,5,-5,6,-6};
    std::array<float, 12> output;
    require(queue.write(samples) == 4 && queue.write(samples) == 0, "writer overwrote unread frames");
    require(queue.read(std::span(output).first(6)) == 3, "first FIFO read");
    require(std::equal(output.begin(), output.begin() + 6, samples.begin()), "stereo channels changed");
    require(queue.write(std::span(samples).last(4)) == 2, "wrapped FIFO write");
    output.fill(10);
    require(queue.read(output) == 3, "wrapped FIFO read");
    require(std::equal(output.begin(), output.begin() + 6, samples.begin() + 6), "FIFO order changed");
    require(std::all_of(output.begin() + 6, output.end(), [](float x){ return x == 0; }), "underrun tail not silent");
}

void checkProducer() {
    wa2::audio::Mixer mixer;
    auto buffer = mixer.create({48000,2,wa2::audio::Encoding::float32}, 64 * 2 * sizeof(float));
    std::array<float, 128> pcm;
    for (unsigned i = 0; i < pcm.size() / 2; ++i) {
        pcm[i * 2] = float(i + 1) / 64.f;
        pcm[i * 2 + 1] = -pcm[i * 2];
    }
    buffer->edit(0, sizeof(pcm), [&](auto bytes){ std::memcpy(bytes.data(), pcm.data(), bytes.size()); });
    buffer->play(true);
    std::atomic<std::uint64_t> errors{0};
    std::array<float, 16> output;
    for (unsigned open = 0; open < 2; ++open) {
        const unsigned start = open * sizeof(output);
        require(buffer->seek(start), "source seek");
        wa2::web::AudioPremix producer(mixer, 48000, 8, errors);
        output.fill(10);
        require(producer.read(output) == 0 && std::all_of(output.begin(), output.end(), [](float x){ return x == 0; }),
                "new device replayed stale PCM");
        // Hold a real sample upload lock across a callback. A mixer render
        // on the consumer thread would block recursively here.
        buffer->edit(0, sizeof(float), [&](auto) {
            producer.pause(false);
            std::this_thread::sleep_for(3ms);
            require(producer.read(output) == 0, "consumer touched PCM locked by the producer");
        });
        auto deadline = std::chrono::steady_clock::now() + 2s;
        while (buffer->position().play == start && std::chrono::steady_clock::now() < deadline)
            std::this_thread::sleep_for(1ms);
        producer.pause(true);
        const auto paused = buffer->position().play;
        require(paused == start + sizeof(output), "producer read beyond the bounded queue");
        require(producer.read(output) == 8, "producer failed to publish audio");
        require(std::equal(output.begin(), output.end(), pcm.begin() + start / sizeof(float)), "rendered PCM mismatch");
        std::this_thread::sleep_for(10ms);
        require(producer.read(output) == 0 && buffer->position().play == paused, "mixer advanced while paused");
        producer.pause(false);
    }
    require(errors.load() == 0, "mixer threw an exception");
}
}

int main() {
    try {
        checkFifo();
        checkProducer();
        std::cout << "PASS stereo FIFO, underrun, bounded mixer pthread, pause and reopen\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
