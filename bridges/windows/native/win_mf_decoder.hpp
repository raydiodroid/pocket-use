#pragma once

// The demux is portable so the same code can be exercised without COM or a decoder.
#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <vector>

namespace openpocket::flv {

struct VideoTag {
    bool hevc = false;
    bool keyframe = false;
    uint8_t packet = 0;
    size_t offset = 5u;
    int32_t compositionMs = 0;
};

inline std::optional<VideoTag> parseVideoTag(const std::vector<uint8_t>& body) {
    if (body.size() < 5u) return std::nullopt;
    VideoTag tag;
    tag.keyframe = ((body[0] >> 4) & 7u) == 1u;
    size_t cts = 0;
    if ((body[0] & 0x80u) != 0u) {
        // Enhanced RTMP FourCC hvc1: SequenceStart, CodedFrames, SequenceEnd, CodedFramesX.
        if (body[1] != 'h' || body[2] != 'v' || body[3] != 'c' || body[4] != '1') return std::nullopt;
        tag.hevc = true;
        tag.packet = static_cast<uint8_t>(body[0] & 15u);
        if (tag.packet > 3u) return std::nullopt;
        if (tag.packet == 1u) { tag.offset = 8u; cts = 5u; }
        if (tag.packet == 3u) tag.packet = 1u;
    } else {
        const unsigned codec = body[0] & 15u;
        if ((codec != 7u && codec != 12u) || body[1] > 2u) return std::nullopt;
        tag.hevc = codec == 12u;
        tag.packet = body[1];
        if (tag.packet == 1u) cts = 2u;
    }
    if (tag.packet == 2u ? body.size() != tag.offset : body.size() <= tag.offset) return std::nullopt;
    if (cts != 0u) {
        const int32_t raw = (static_cast<int32_t>(body[cts]) << 16) |
                            (static_cast<int32_t>(body[cts + 1u]) << 8) | body[cts + 2u];
        tag.compositionMs = raw >= 0x800000 ? raw - 0x1000000 : raw;
    }
    return tag;
}

struct Parameters {
    uint32_t nalLength = 0;
    std::vector<uint8_t> annexB;
};

inline int hevcNalType(const uint8_t* data, size_t length) {
    if (length < 2u || (data[0] & 0x80u) != 0u || (data[1] & 7u) == 0u) return -1;
    return (data[0] >> 1) & 63;
}

inline bool hevcKeyframe(int type) { return type == 19 || type == 20 || type == 21; }

inline std::optional<Parameters> parseHvcc(const uint8_t* data, size_t length) {
    if (!data || length < 23u || length > 262144u || data[0] != 1u || data[22] > 64u) return std::nullopt;
    Parameters result;
    result.nalLength = (data[21] & 3u) + 1u;
    if (result.nalLength == 3u) return std::nullopt;
    std::array<std::vector<uint8_t>, 3> groups;
    size_t off = 23u, total = 0u;
    for (unsigned i = 0; i < data[22]; ++i) {
        if (length - off < 3u || (data[off] & 0x40u) != 0u) return std::nullopt;
        const int type = data[off] & 63;
        const size_t count = (static_cast<size_t>(data[off + 1u]) << 8) | data[off + 2u];
        off += 3u;
        total += count;
        if (total > 128u) return std::nullopt;
        for (size_t j = 0; j < count; ++j) {
            if (length - off < 2u) return std::nullopt;
            const size_t size = (static_cast<size_t>(data[off]) << 8) | data[off + 1u];
            off += 2u;
            if (size <= 2u || size > length - off || hevcNalType(data + off, size) != type) return std::nullopt;
            if (type >= 32 && type <= 34) {
                auto& group = groups[static_cast<size_t>(type - 32)];
                group.insert(group.end(), {0, 0, 0, 1});
                group.insert(group.end(), data + off, data + off + size);
            }
            off += size;
        }
    }
    if (off != length) return std::nullopt;
    for (const auto& group : groups) {
        if (group.empty()) return std::nullopt;
        result.annexB.insert(result.annexB.end(), group.begin(), group.end());
    }
    return result;
}

}  // namespace openpocket::flv

#ifdef _WIN32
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

// Native Windows Media Foundation AVC/HEVC + AAC decoder + WIC JPEG/luma pipeline.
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

    bool initVideoMft(bool hevc);
    bool configureVideoMft(ComPtr<IMFTransform> mft, bool hevc);
    void releaseVideoMft();
    bool pumpVideoEvents(bool needInput);
    bool configureVideoOutputType();
    bool drainVideoMft(bool singleOutput = false);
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

    // Video MFT state. Asynchronous transforms issue one credit per NeedInput.
    ComPtr<IMFActivate> videoActivation_;
    ComPtr<IMFMediaEventGenerator> videoEvents_;
    unsigned inputCredits_ = 0;
    bool hevc_ = false;
    ComPtr<IMFTransform> videoMft_;
    std::vector<uint8_t> parametersAnnexB_;
    uint32_t nalLengthSize_ = 4;
    bool videoConfigured_ = false;
    bool prependParameters_ = false;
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
#endif  // _WIN32
