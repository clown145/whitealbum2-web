#pragma once
#include <cstdint>
#include <optional>
#include <string>

namespace wr { class Process; }
namespace wa2::web {
// Observe the running Main AOT script at a presentation safe point on its
// application pthread. The observer owns no guest pointers between samples.
class StoryPosition {
public:
    StoryPosition();
    ~StoryPosition();
    StoryPosition(const StoryPosition&) = delete;
    StoryPosition& operator=(const StoryPosition&) = delete;
    void sample(wr::Process&);
    void invalidate();
private:
    struct Identity {
        std::uint32_t vm, code, length;
        std::string scene, group, directory;
        bool operator==(const Identity&) const = default;
    };
    struct Position {
        Identity identity;
        std::uint32_t offset;
        std::int32_t command, chapter, voice_offset, time, speaker, skin;
        bool operator==(const Position&) const = default;
    };
    std::optional<Position> last_;
    bool enabled_{};
};
}
