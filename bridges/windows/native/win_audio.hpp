#pragma once

#include "win_common.hpp"

#include <mmsystem.h>

#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace pocket_use {

// Private Windows default-endpoint S16LE audio backed by dynamically loaded winmm.dll.
// Matches bridges/windows/win_audio.py semantics and wire events.
class WindowsAudio {
public:
    using EmitFn = std::function<void(const std::string& eventName, const std::string& jsonFields)>;

    explicit WindowsAudio(EmitFn emit);
    ~WindowsAudio();

    WindowsAudio(const WindowsAudio&) = delete;
    WindowsAudio& operator=(const WindowsAudio&) = delete;

    bool begin(const std::string& utteranceId, int64_t rate);
    bool chunk(const std::string& utteranceId, const std::vector<uint8_t>& pcm);
    bool end(const std::string& utteranceId);
    void stop(bool stopMic = false);
    bool openMic();
    void close();

private:
    struct WinMmApi;
    struct BufferNode;
    struct Endpoint;

    bool ensureDriverLocked();
    std::shared_ptr<Endpoint> openEndpointLocked(bool isOutput, uint32_t rate);
    void playThread(std::shared_ptr<Endpoint> ep);
    void captureThread(std::shared_ptr<Endpoint> ep);

    EmitFn emit_;
    std::unique_ptr<WinMmApi> driver_;
    std::mutex mutex_;
    std::condition_variable cv_;
    std::shared_ptr<Endpoint> output_;
    std::shared_ptr<Endpoint> mic_;
    bool closed_ = false;
};

}  // namespace pocket_use
