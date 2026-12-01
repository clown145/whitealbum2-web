#include "../window/native_widgets.hpp"
#include "../window/widget_json.hpp"
#include "../compat/shell.hpp"
#include <emscripten.h>
#include <emscripten/threading.h>
#include <array>
#include <condition_variable>
#include <mutex>
#include <stdexcept>

namespace {
using wa2::window::Event;
struct Inbox {
    std::mutex mutex;
    std::vector<Event> pending;
    // Main-thread JS writes here and immediately passes it back for copying.
    std::array<char16_t, 32768> text_buffer{};
    std::condition_variable answered;
    int answer{};
    bool failed{};
};
}

extern "C" EMSCRIPTEN_KEEPALIVE void wa2_browser_widget_answer(Inbox* inbox, int result) {
    std::lock_guard lock(inbox->mutex);
    inbox->answer = result;
    inbox->answered.notify_one();
}

// Only enqueue owned values here. The guest procedure runs on the game thread
// when it drains the queue, never reentrantly in a browser input handler.
extern "C" EMSCRIPTEN_KEEPALIVE void wa2_browser_widget_push(Inbox* inbox, int kind,
    std::uint32_t owner, std::uint32_t msg, std::uint32_t wp, std::uint32_t lp,
    std::uint32_t control, std::int32_t value, const char16_t* text, unsigned length) {
    std::lock_guard lock(inbox->mutex);
    if (kind < 0 || kind > 4 || length > 32768 || (length && !text) || inbox->pending.size() >= 8192) {
        inbox->failed = true;
        return;
    }
    try {
        Event event{static_cast<Event::Kind>(kind), owner, msg, wp, lp, control, value, {}};
        if (length) event.text.assign(text, length);
        inbox->pending.push_back(std::move(event));
    } catch (...) {
        inbox->failed = true;
    }
}

namespace wa2::window {
namespace {
class BrowserWidgets final : public Widgets {
    Inbox inbox;

    void invoke(const char* method, std::uint32_t token = 0, const std::string& json = {}) {
        if (json.size() > 2 * 1024 * 1024) throw std::runtime_error("Browser widget model exceeds size limit");
        std::array<char, 512> error{};
        // Emscripten proxies this call to the DOM main thread for pthreads.
        const int ok = MAIN_THREAD_EM_ASM_INT({
            try {
                const ui = Module['wa2Widgets'];
                if (!ui) throw new Error('Browser widget DOM adapter is unavailable');
                const method = UTF8ToString($0);
                if (method === 'connect') {
                    const inbox = $3;
                    const buffer = $6;
                    ui.connect((kind, owner, msg, wp, lp, control, value, text) => {
                        const length = text ? text.length : 0;
                        if (length <= 32768) {
                            for (let i = 0; i < length; ++i) HEAPU16[(buffer >>> 1) + i] = text.charCodeAt(i);
                        }
                        _wa2_browser_widget_push(inbox, kind, owner, msg, wp, lp, control, value, buffer, length);
                    }, answer => _wa2_browser_widget_answer(inbox, answer));
                } else {
                    const payload = UTF8ToString($2);
                    ui[method]($1 >>> 0, payload ? JSON.parse(payload) : undefined);
                }
                return 1;
            } catch (failure) {
                stringToUTF8(String(failure.message || failure), $4, $5);
                return 0;
            }
        }, method, token, json.c_str(), &inbox, error.data(), error.size(), inbox.text_buffer.data());
        if (!ok) throw std::runtime_error(error.data());
    }
public:
    BrowserWidgets() { invoke("connect"); }
    ~BrowserWidgets() override { try { invoke("disconnect"); } catch (...) {} }
    void parent(SDL_Window*, std::uint32_t owner) override { invoke("parent", owner); }
    std::optional<std::int32_t> system_metric(std::int32_t index) const override {
        constexpr std::int32_t screen_width = 0; // SM_CXSCREEN
        constexpr std::int32_t screen_height = 1; // SM_CYSCREEN
        // The next 16:9 desktop size above 1280×720 leaves room around that
        // window on both axes. SDL keeps its original display mode for D3D.
        if (index == screen_width) return 1296;
        if (index == screen_height) return 729;
        return std::nullopt;
    }
    bool presentation_mode(bool windowed) override { invoke("presentationMode", windowed); return true; }
    void menu_command(std::uint32_t owner, std::uint32_t command) override {
        invoke("nativeCommand", owner, std::to_string(command));
    }
    void create(const DialogState& value) override { invoke("create", value.token, json::dialog(value)); }
    void update(const DialogState& value) override { invoke("update", value.token, json::dialog(value)); }
    void destroy(std::uint32_t token) override {
        invoke("destroy", token);
        std::lock_guard lock(inbox.mutex);
        std::erase_if(inbox.pending, [token](const Event& event) { return event.window == token; });
    }
    void show(std::uint32_t token, bool visible) override { invoke("show", token, visible ? "true" : "false"); }
    void title(std::uint32_t token, std::u16string_view text) override { invoke("title", token, json::text(text)); }
    void focus(std::uint32_t token) override { invoke("focus", token); }
    void menu(std::uint32_t token, const MenuTemplate& model) override { invoke("menu", token, json::menu(model.items)); }
    std::optional<std::uint32_t> message_box(std::u16string_view text, std::u16string_view title,
                                             std::uint32_t flags) override {
        if (emscripten_is_main_browser_thread()) throw std::runtime_error("Cannot wait for a dialog on the browser UI thread");
        {
            std::lock_guard lock(inbox.mutex);
            inbox.answer = 0;
        }
        invoke("messageBox", flags, "{\"title\":" + json::text(title) + ",\"text\":" + json::text(text) + "}");
        std::unique_lock lock(inbox.mutex);
        inbox.answered.wait(lock, [&] { return inbox.answer != 0; });
        if (inbox.answer < 0) throw std::runtime_error("Browser message box was detached");
        return static_cast<std::uint32_t>(inbox.answer);
    }
    std::vector<Event> events() override {
        std::lock_guard lock(inbox.mutex);
        if (inbox.failed) throw std::runtime_error("Browser widget event queue or input limit exceeded");
        std::vector<Event> result;
        result.swap(inbox.pending);
        return result;
    }
};
}
std::shared_ptr<Widgets> native_widgets() { return std::make_shared<BrowserWidgets>(); }
}

namespace wa2::platform::compat {
ShellServices native_shell_services(const std::filesystem::path&) {
    return {
        [](const FileRequest&) -> std::optional<std::filesystem::path> {
            throw std::runtime_error("Browser host cannot return a native file or folder path");
        },
        [](std::u16string_view target, std::u16string_view verb) -> bool {
            // Main's Help menu calls ShellExecuteA for this fixed homepage.
            if (verb != u"open" || target != u"http://leaf.aquaplus.jp/") return false;
            return MAIN_THREAD_EM_ASM_INT({
                return Module['wa2Widgets']?.offerLeafHomepage() ? 1 : 0;
            });
        }
    };
}
}
