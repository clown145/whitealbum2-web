#pragma once

#include <filesystem>
#include <functional>

namespace wa2::web {
// Called by the application pthread before constructing the shared host.
void mount_game_files();
bool observes_game_saves();
std::function<void()> capture_game_save(const std::filesystem::path& root, const std::filesystem::path& path);
}
