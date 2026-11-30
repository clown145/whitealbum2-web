#pragma once
#include <algorithm>
#include <cstdint>
#include <initializer_list>
#include <span>
#include <string>

namespace wa2::movie {
// Some game PAKs are ordinary media files. This is only a container signature
// check. It does not open a decoder or promise support for the encoded tracks.
inline std::string movie_extension(std::span<const std::uint8_t> h) {
    const auto starts = [&](std::initializer_list<unsigned> bytes) {
        return h.size() >= bytes.size() && std::equal(bytes.begin(), bytes.end(), h.begin());
    };
    if(starts({0x30,0x26,0xb2,0x75,0x8e,0x66,0xcf,0x11,0xa6,0xd9,0x00,0xaa,0x00,0x62,0xce,0x6c})) return ".wmv";
    if(h.size() >= 12 && std::equal(h.begin()+4, h.begin()+8, "ftyp")) return ".mp4";
    if(h.size() >= 12 && std::equal(h.begin(), h.begin()+4, "RIFF") && std::equal(h.begin()+8, h.begin()+12, "AVI ")) return ".avi";
    if(starts({0x1a,0x45,0xdf,0xa3})) return ".mkv";
    if(starts({'F','L','V'})) return ".flv";
    if(starts({0,0,1,0xba}) || starts({0,0,1,0xb3})) return ".mpg";
    if(h.size() > 376 && h[0] == 0x47 && h[188] == 0x47 && h[376] == 0x47) return ".ts";
    if(starts({'O','g','g','S'})) return ".ogg";
    return {};
}
}
