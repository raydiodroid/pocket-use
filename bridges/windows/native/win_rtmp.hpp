#pragma once

#include "win_common.hpp"
#include "win_mf_decoder.hpp"

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace openpocket {

// Bounded single-publisher RTMP v3 TCP receiver + verified STA UDP:9004 datalink
// matching bridges/windows/win_media.py and bridges/windows/rtmp_receiver.py.
class WindowsMedia {
public:
    using EmitUrgentEventFn = std::function<void(const std::string& eventName, const std::string& jsonFields)>;
    using EmitFrameFn = std::function<void(std::string jsonLine)>;
    using EmitCameraFn = std::function<void(std::string jsonLine)>;
    using StopOutputFn = std::function<void()>;

    WindowsMedia(std::string localAddress,
                 std::optional<std::string> expectedPeer,
                 std::optional<double> maxDelayMs,
                 EmitUrgentEventFn emitEvent,
                 EmitFrameFn emitFrame,
                 EmitCameraFn emitCamera,
                 StopOutputFn stopOutput);
    ~WindowsMedia();

    WindowsMedia(const WindowsMedia&) = delete;
    WindowsMedia& operator=(const WindowsMedia&) = delete;

    const std::string& localAddress() const { return local_; }

    bool listen();
    std::optional<std::string> publishedPeer();
    bool openSta(const std::optional<std::string>& confirmedPeer);
    bool sendSta(const std::vector<uint8_t>& datagram);
    void closeSta();
    void close();

private:
    class BufferedPeer;
    class RtmpPublisher;

    void receiveThread(SOCKET listenSock);
    void datagramThread(SOCKET udpSock);

    std::string local_;
    uint32_t localNet_ = 0;
    std::optional<std::string> expected_;
    std::optional<double> maxDelayMs_;
    EmitUrgentEventFn emitEvent_;
    EmitFrameFn emitFrame_;
    EmitCameraFn emitCamera_;
    StopOutputFn stopOutput_;

    std::recursive_mutex lock_;
    SOCKET serverSock_ = INVALID_SOCKET;
    SOCKET clientSock_ = INVALID_SOCKET;
    SOCKET udpSock_ = INVALID_SOCKET;
    std::string peer_;
    std::shared_ptr<BufferedPeer> reader_;
    std::shared_ptr<RtmpPublisher> publisher_;
    std::thread rxThread_;
    std::thread udpThread_;
    bool used_ = false;
    bool closed_ = false;
};

}  // namespace openpocket
