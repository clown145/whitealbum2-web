#include "resource_archive.hpp"
#include "resource_fd.hpp"
#include "movie_signature.hpp"
#include <emscripten/emscripten.h>
#include <array>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <memory>
#include <optional>
#include <string_view>
#include <unistd.h>

namespace {
std::optional<wa2::resource::Archive> archive;
std::shared_ptr<wa2::resource::Source> media;
std::vector<std::uint8_t> output;
std::string error;

// Sniff only the signature through an ordinary descriptor. Some mv*.pak files
// contain raw video and have no member directory. The shared descriptor source
// subsequently reads the directory and selected payloads with positional I/O.
bool directory_signature(int descriptor) {
    std::array<char, 4> magic{};
    std::size_t used = 0;
    while (used < magic.size()) {
        const auto count = ::read(descriptor, magic.data() + used, magic.size() - used);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) throw wa2::resource::Error("Cannot read the archive signature");
        if (count == 0) throw wa2::resource::Error("Truncated archive signature");
        used += static_cast<std::size_t>(count);
    }
    const std::string_view signature(magic.data(), magic.size());
    return signature == "KCAP" || signature == std::string_view("LAC\0", 4);
}
}

extern "C" {
EMSCRIPTEN_KEEPALIVE const char* pak_open(const char* path) {
    try {
        using File = std::unique_ptr<std::FILE, decltype(&std::fclose)>;
        File file(std::fopen(path, "rb"), &std::fclose);
        if (!file) throw wa2::resource::Error("Cannot open the mounted archive");
        const auto fd = fileno(file.get());
        const bool directory = directory_signature(fd);
        const auto owned = dup(fd);
        if (owned < 0) throw wa2::resource::Error("Cannot duplicate the archive descriptor");
        auto source = wa2::platform::adopt_resource_fd(owned);
        if (directory) {
            archive = wa2::resource::Archive::open(std::move(source));
            media.reset();
        } else {
            std::array<std::uint8_t, 377> header{};
            const auto probe = std::span(header).first(std::min<std::uint64_t>(source->size(), header.size()));
            source->read_at(0, probe);
            if (wa2::movie::movie_extension(probe).empty())
                throw wa2::resource::Error("Unsupported file: expected KCAP, LAC or a known direct media signature");
            media = std::move(source);
            archive.reset();
        }
        return nullptr;
    } catch (const std::exception& e) {
        error = e.what();
        return error.c_str();
    }
}

// The worker validates indices against this count before calling the accessors.
EMSCRIPTEN_KEEPALIVE unsigned pak_count() { return archive ? archive->members().size() : 0; }
EMSCRIPTEN_KEEPALIVE double pak_media_size() { return media ? double(media->size()) : -1.0; }
EMSCRIPTEN_KEEPALIVE const char* pak_name(unsigned i) { return archive->members()[i].name.data(); }
EMSCRIPTEN_KEEPALIVE unsigned pak_name_size(unsigned i) { return archive->members()[i].name.size(); }
EMSCRIPTEN_KEEPALIVE unsigned pak_stored_size(unsigned i) {
    const auto& member = archive->members()[i];
    // Archive normalizes away the KCAP packed-length prefix.
    return member.stored_size + (archive->is_kcap() && member.compressed ? 4u : 0u);
}
EMSCRIPTEN_KEEPALIVE int pak_compressed(unsigned i) { return archive->members()[i].compressed; }

EMSCRIPTEN_KEEPALIVE const char* pak_read(unsigned index) {
    try {
        output = archive->load(index);
        return nullptr;
    } catch (const std::exception& e) {
        error = e.what();
        return error.c_str();
    }
}
EMSCRIPTEN_KEEPALIVE const std::uint8_t* pak_bytes() { return output.data(); }
EMSCRIPTEN_KEEPALIVE const char* pak_media_read(double offset, unsigned length) {
    try {
        if (!media || !std::isfinite(offset) || std::trunc(offset) != offset ||
            offset < 0 || offset > double(media->size()) ||
            length > 256u * 1024 || length > media->size() - std::uint64_t(offset))
            throw wa2::resource::Error("Invalid media byte range (maximum 256 KiB)");
        output.resize(length);
        media->read_at(std::uint64_t(offset), output);
        return nullptr;
    } catch (const std::exception& e) {
        error = e.what();
        return error.c_str();
    }
}
EMSCRIPTEN_KEEPALIVE unsigned pak_size() { return output.size(); }
EMSCRIPTEN_KEEPALIVE void pak_release() { std::vector<std::uint8_t>().swap(output); }
EMSCRIPTEN_KEEPALIVE void pak_close() { pak_release(); archive.reset(); media.reset(); }
}
