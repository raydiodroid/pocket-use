#pragma once

#include "win_common.hpp"
#include "win_wic.hpp"

#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace openpocket {

// Native Windows Media Foundation H.264 + AAC decoder + WIC JPEG/luma pipeline.
// Runs decoding on a dedicated thread backed by a bounded 32-item inbox queue so
// TCP RTMP ingestion never blocks and earliest-TCP-read privacy timestamps stay exact.
class NativeMediaDecoder {
public:
    using EmitFrameFn = std::function<void(std::string jsonLine)>;
    using EmitCameraFn = std::function<void(std::string jsonLine)>;
    using EmitLifecycleFn = std::function<void(std::string jsonFields)>;

    NativeMediaDecoder(std::optional<double> maxDelayMs,
                       EmitFrameFn emitFrame,
                       EmitCameraFn emitCamera,
                       EmitLifecycleFn emitLifecycle);
    ~NativeMediaDecoder();

    NativeMediaDecoder(const NativeMediaDecoder&) = delete;
    NativeMediaDecoder& operator=(const NativeMediaDecoder&) = delete;

    // Feed an FLV audio (kind=8) or video (kind=9) tag body along with its 32-bit FLV timestamp
    // and the QPC timestamp of the first TCP read that carried the tag.
    bool feed(uint8_t kind, uint32_t stampMs, std::vector<uint8_t> body, double sourceAtMs);

    // Wait for all queued tags to be decoded, then stop the worker cleanly.
    void drain();
    void close();
    bool hasFailed() const { return failed_.load(); }

private:
    struct MediaTag {
        uint8_t kind = 0;
        uint32_t stampMs = 0;
        std::vector<uint8_t> body;
        double sourceAtMs = 0.0;
    };

    struct ArrivalHistory {
        std::deque<uint32_t> order;
        std::unordered_map<uint32_t, double> map;

        void record(uint32_t key, double atMs);
        std::optional<double> lookupEarliest(int64_t ptsMs, bool fuzzyAudio) const;
        void clear();
    };

    void workerLoop();
    bool processVideoTag(const MediaTag& tag);
    bool processAudioTag(const MediaTag& tag);

    bool initVideoMft();
    bool configureVideoOutputType();
    bool drainVideoMft();
    void handleDecodedVideoSample(IMFSample* sample);

    bool initAudioMft(const std::vector<uint8_t>& asc, uint32_t channels);
    bool configureAudioOutputType(uint32_t expectedChannels);
    bool drainAudioMft();
    void handleDecodedAudioSample(IMFSample* sample);

    std::optional<double> maxDelayMs_;
    EmitFrameFn emitFrame_;
    EmitCameraFn emitCamera_;
    EmitLifecycleFn emitLifecycle_;

    std::mutex inboxMutex_;
    std::condition_variable inboxCv_;
    std::deque<MediaTag> inbox_;
    bool stopping_ = false;
    std::atomic<bool> failed_{false};
    std::thread worker_;

    // Decoder-thread-only state:
    WicEncoder wic_;

    // Video H.264 MFT state
    ComPtr<IMFTransform> videoMft_;
    std::vector<uint8_t> spsPpsAnnexB_;
    uint32_t nalLengthSize_ = 4;
    bool videoConfigured_ = false;
    bool needPrependSpsPps_ = false;
    uint32_t vidWidth_ = 0;
    uint32_t vidHeight_ = 0;
    uint32_t vidStride_ = 0;
    uint32_t cropX_ = 0;
    uint32_t cropY_ = 0;
    uint32_t cropW_ = 0;
    uint32_t cropH_ = 0;
    bool hasStartPts_ = false;
    int64_t startPtsMs_ = 0;
    int64_t prevSlot_ = -1;
    ArrivalHistory videoArrivals_;
    std::vector<uint8_t> jpegScratch_;

    // Audio AAC MFT state
    ComPtr<IMFTransform> audioMft_;
    bool audioConfigured_ = false;
    bool audioOutputFloat_ = false;
    uint32_t audioOutChannels_ = 2;
    uint32_t audioOutSampleRate_ = 48000;
    int64_t fallbackAudioPtsMs_ = 0;
    ArrivalHistory audioArrivals_;
    std::vector<uint8_t> pcmScratch_;
};

}  // namespace openpocket
