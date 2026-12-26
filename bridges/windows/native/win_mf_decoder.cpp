#include "win_mf_decoder.hpp"

#include <mferror.h>
#include <wmcodecdsp.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>

namespace pocket_use {
namespace {

constexpr size_t kMaxInbox = 32u;
constexpr size_t kMaxArrivalHistory = 512u;
constexpr uint64_t kMaxVideoPixels = 2359296ULL;
constexpr int64_t kPtsShiftMs = 60000LL;  // Keep MF 100-ns LONGLONG timestamps non-negative even with negative CTS.

// CODECAPI_AVLowLatencyMode / MF_LOW_LATENCY GUID (defined explicitly to avoid extra codecapi lib links).
constexpr GUID kGuidLowLatency = {
    0x9c27891a, 0xed7a, 0x40e1, {0x88, 0xe8, 0xb2, 0x27, 0x27, 0xa0, 0x24, 0xee}
};

uint32_t readBigEndian(const uint8_t* p, size_t n) {
    uint32_t v = 0;
    for (size_t i = 0; i < n; ++i) v = (v << 8) | p[i];
    return v;
}

ComPtr<IMFSample> createInputSample(const uint8_t* data, size_t len, int64_t ptsMs) {
    ComPtr<IMFSample> sample;
    if (FAILED(MFCreateSample(sample.put()))) return {};
    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(len), buf.put()))) return {};
    BYTE* dst = nullptr;
    if (FAILED(buf->Lock(&dst, nullptr, nullptr))) return {};
    std::memcpy(dst, data, len);
    buf->Unlock();
    if (FAILED(buf->SetCurrentLength(static_cast<DWORD>(len)))) return {};
    if (FAILED(sample->AddBuffer(buf.get()))) return {};
    const LONGLONG time100ns = (ptsMs + kPtsShiftMs) * 10000LL;
    if (time100ns >= 0) {
        (void)sample->SetSampleTime(time100ns);
    }
    return sample;
}

ComPtr<IMFSample> createOutputSample(const MFT_OUTPUT_STREAM_INFO& info) {
    ComPtr<IMFSample> sample;
    if (FAILED(MFCreateSample(sample.put()))) return {};
    ComPtr<IMFMediaBuffer> buf;
    const DWORD size = std::max<DWORD>(info.cbSize, 4096u);
    HRESULT hr = info.cbAlignment > 1u
        ? MFCreateAlignedMemoryBuffer(size, info.cbAlignment - 1u, buf.put())
        : MFCreateMemoryBuffer(size, buf.put());
    if (FAILED(hr)) return {};
    if (FAILED(sample->AddBuffer(buf.get()))) return {};
    return sample;
}

}  // namespace

void NativeMediaDecoder::ArrivalHistory::record(uint32_t key, double atMs) {
    if (map.find(key) != map.end()) return;
    map.emplace(key, atMs);
    order.push_back(key);
    while (order.size() > kMaxArrivalHistory) {
        uint32_t old = order.front();
        order.pop_front();
        map.erase(old);
    }
}

std::optional<double> NativeMediaDecoder::ArrivalHistory::lookupEarliest(int64_t ptsMs, bool fuzzyAudio) const {
    auto check = [&](int64_t candidate, std::optional<double>& best) {
        uint32_t key = static_cast<uint32_t>(candidate);
        auto it = map.find(key);
        if (it != map.end()) {
            if (!best.has_value() || it->second < *best) best = it->second;
        }
    };
    std::optional<double> best;
    if (fuzzyAudio) {
        check(ptsMs - 1, best);
        check(ptsMs, best);
        check(ptsMs + 1, best);
    } else {
        check(ptsMs, best);
    }
    return best;
}

void NativeMediaDecoder::ArrivalHistory::clear() {
    order.clear();
    map.clear();
}

NativeMediaDecoder::NativeMediaDecoder(std::optional<double> maxDelayMs,
                                       EmitFrameFn emitFrame,
                                       EmitCameraFn emitCamera,
                                       EmitLifecycleFn emitLifecycle)
    : maxDelayMs_(maxDelayMs),
      emitFrame_(std::move(emitFrame)),
      emitCamera_(std::move(emitCamera)),
      emitLifecycle_(std::move(emitLifecycle)) {
    worker_ = std::thread(&NativeMediaDecoder::workerLoop, this);
}

NativeMediaDecoder::~NativeMediaDecoder() {
    close();
}

bool NativeMediaDecoder::feed(uint8_t kind, uint32_t stampMs, std::vector<uint8_t> body, double sourceAtMs) {
    if (kind == 8u && body.size() >= 2u && body[1] == 0u) {
        // Validate AAC-LC 48 kHz mono/stereo upfront matching win_media.py.
        if (body.size() < 4u) return false;
        const uint8_t objType = static_cast<uint8_t>(body[2] >> 3);
        const uint8_t freqIdx = static_cast<uint8_t>(((body[2] & 7u) << 1) | (body[3] >> 7));
        const uint8_t channels = static_cast<uint8_t>((body[3] >> 3) & 15u);
        if (objType != 2u || freqIdx != 3u || (channels != 1u && channels != 2u)) {
            return false;
        }
    }
    if (failed_.load()) return false;

    std::unique_lock<std::mutex> lk(inboxMutex_);
    bool space = inboxCv_.wait_for(lk, std::chrono::seconds(1), [this] {
        return stopping_ || failed_.load() || inbox_.size() < kMaxInbox;
    });
    if (!space || stopping_ || failed_.load()) return false;
    inbox_.push_back(MediaTag{kind, stampMs, std::move(body), sourceAtMs});
    inboxCv_.notify_all();
    return true;
}

void NativeMediaDecoder::drain() {
    {
        std::unique_lock<std::mutex> lk(inboxMutex_);
        inboxCv_.wait(lk, [this] { return stopping_ || failed_.load() || inbox_.empty(); });
        stopping_ = true;
        inboxCv_.notify_all();
    }
    if (worker_.joinable()) {
        worker_.join();
    }
}

void NativeMediaDecoder::close() {
    {
        std::lock_guard<std::mutex> lk(inboxMutex_);
        stopping_ = true;
        inbox_.clear();
        inboxCv_.notify_all();
    }
    if (worker_.joinable()) {
        worker_.join();
    }
}

void NativeMediaDecoder::workerLoop() {
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);
    const HRESULT mfHr = MFStartup(MF_VERSION, MFSTARTUP_LITE);
    const bool mfInit = SUCCEEDED(mfHr);

    if (!mfInit || !wic_.init()) {
        failed_.store(true);
        inboxCv_.notify_all();
    } else {
        for (;;) {
            MediaTag tag;
            {
                std::unique_lock<std::mutex> lk(inboxMutex_);
                const auto ready = [this] { return stopping_ || !inbox_.empty(); };
                if (videoEvents_) {
                    if (!inboxCv_.wait_for(lk, std::chrono::milliseconds(8), ready)) {
                        lk.unlock();
                        if (pumpVideoEvents(false)) continue;
                        failed_.store(true);
                        inboxCv_.notify_all();
                        break;
                    }
                } else {
                    inboxCv_.wait(lk, ready);
                }
                if (stopping_) break;
                tag = std::move(inbox_.front());
                inbox_.pop_front();
                inboxCv_.notify_all();
            }

            bool ok = (tag.kind == 9u) ? processVideoTag(tag) : processAudioTag(tag);
            if (!ok) {
                failed_.store(true);
                inboxCv_.notify_all();
                break;
            }
        }
    }

    // Release all COM / MFT resources BEFORE MFShutdown / CoUninitialize!
    releaseVideoMft();
    if (audioMft_) {
        (void)audioMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        audioMft_.reset();
    }
    wic_.reset();
    if (mfInit) MFShutdown();
    if (comInit) CoUninitialize();
}

void NativeMediaDecoder::releaseVideoMft() {
    if (videoMft_) {
        (void)videoMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        (void)videoMft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    }
    videoEvents_.reset();
    videoMft_.reset();
    if (videoActivation_) {
        (void)videoActivation_->ShutdownObject();
        videoActivation_.reset();
    }
    videoConfigured_ = false;
    inputCredits_ = 0;
    videoArrivals_.clear();
    vidWidth_ = vidHeight_ = vidStride_ = 0;
    hasStartPts_ = false;
    prevSlot_ = -1;
}

bool NativeMediaDecoder::initVideoMft(bool hevc) {
    releaseVideoMft();
    if (!hevc) {
        ComPtr<IMFTransform> mft;
        if (FAILED(CoCreateInstance(CLSID_CMSH264DecoderMFT, nullptr, CLSCTX_INPROC_SERVER,
                                    __uuidof(IMFTransform), mft.putVoid()))) return false;
        return configureVideoMft(std::move(mft), false);
    }

    // Release every enumerated activation, including untried transforms. Keep the
    // selected activation until its event source and decoder are shut down.
    struct Activations {
        IMFActivate** items = nullptr;
        UINT32 count = 0;
        ~Activations() {
            if (!items) return;
            for (UINT32 i = 0; i < count; ++i) {
                if (items[i]) items[i]->Release();
            }
            CoTaskMemFree(items);
        }
    } available;
    const MFT_REGISTER_TYPE_INFO input{MFMediaType_Video, MFVideoFormat_HEVC};
    constexpr UINT32 flags = MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT |
                             MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, flags, &input, nullptr,
                         &available.items, &available.count)) || !available.items) return false;
    for (UINT32 i = 0; i < available.count; ++i) {
        IMFActivate* item = available.items[i];
        ComPtr<IMFTransform> candidate;
        if (!item || FAILED(item->ActivateObject(__uuidof(IMFTransform), candidate.putVoid())) || !candidate) continue;
        *videoActivation_.put() = item;
        available.items[i] = nullptr;
        if (configureVideoMft(std::move(candidate), true)) return true;
        releaseVideoMft();
    }
    return false;
}

bool NativeMediaDecoder::configureVideoMft(ComPtr<IMFTransform> mft, bool hevc) {
    ComPtr<IMFAttributes> attrs;
    if (SUCCEEDED(mft->GetAttributes(attrs.put())) && attrs) {
        UINT32 asynchronous = 0;
        if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asynchronous)) && asynchronous != 0u) {
            if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE)) ||
                FAILED(mft.as(videoEvents_))) return false;
        }
        (void)attrs->SetUINT32(kGuidLowLatency, 1u);
    }
    ComPtr<IMFMediaType> inType;
    if (FAILED(MFCreateMediaType(inType.put()))) return false;
    if (FAILED(inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video))) return false;
    if (FAILED(inType->SetGUID(MF_MT_SUBTYPE, hevc ? MFVideoFormat_HEVC : MFVideoFormat_H264))) return false;
    (void)inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    if (FAILED(mft->SetInputType(0, inType.get(), 0))) return false;
    videoMft_ = std::move(mft);
    if (!configureVideoOutputType()) return false;
    const HRESULT begin = videoMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    const HRESULT start = videoMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    if (videoEvents_ && (FAILED(begin) || FAILED(start) || !pumpVideoEvents(true))) return false;
    hevc_ = hevc;
    return true;
}

// Asynchronous hardware MFTs cannot be driven with the synchronous output loop.
// Do not wait on a driver indefinitely or hold the worker queue lock while decoding.
bool NativeMediaDecoder::pumpVideoEvents(bool needInput) {
    if (!videoEvents_) return true;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
    do {
        ComPtr<IMFMediaEvent> event;
        const HRESULT hr = videoEvents_->GetEvent(MF_EVENT_FLAG_NO_WAIT, event.put());
        if (hr == MF_E_NO_EVENTS_AVAILABLE) {
            if (!needInput || inputCredits_ > 0u) return true;
            std::unique_lock<std::mutex> lock(inboxMutex_);
            if (inboxCv_.wait_for(lock, std::chrono::milliseconds(2), [this]{ return stopping_; })) return false;
            continue;
        }
        if (FAILED(hr) || !event) return false;
        MediaEventType type = MEUnknown;
        HRESULT status = S_OK;
        if (FAILED(event->GetType(&type)) || FAILED(event->GetStatus(&status)) ||
            FAILED(status) || type == MEError) return false;
        if (type == METransformNeedInput) {
            if (inputCredits_ >= 128u) return false;
            ++inputCredits_;
        } else if (type == METransformHaveOutput && !drainVideoMft(true)) {
            return false;
        }
    } while (std::chrono::steady_clock::now() < deadline);
    return false;
}

bool NativeMediaDecoder::configureVideoOutputType() {
    if (!videoMft_) return false;
    ComPtr<IMFMediaType> selected;
    for (DWORD idx = 0;; ++idx) {
        ComPtr<IMFMediaType> cand;
        HRESULT hr = videoMft_->GetOutputAvailableType(0, idx, cand.put());
        if (hr == MF_E_NO_MORE_TYPES) break;
        if (FAILED(hr)) return false;
        GUID subtype{};
        if (SUCCEEDED(cand->GetGUID(MF_MT_SUBTYPE, &subtype)) && IsEqualGUID(subtype, MFVideoFormat_NV12)) {
            selected = std::move(cand);
            break;
        }
    }
    if (!selected) return false;
    if (FAILED(videoMft_->SetOutputType(0, selected.get(), 0))) return false;

    ComPtr<IMFMediaType> current;
    if (FAILED(videoMft_->GetOutputCurrentType(0, current.put())) || !current) {
        current = selected;
    }

    UINT32 w = 0, h = 0;
    if (SUCCEEDED(MFGetAttributeSize(current.get(), MF_MT_FRAME_SIZE, &w, &h)) && w > 0 && h > 0) {
        if (static_cast<uint64_t>(w) * h > kMaxVideoPixels) return false;
        vidWidth_ = w;
        vidHeight_ = h;
    }

    UINT32 rawStride = 0;
    if (SUCCEEDED(current->GetUINT32(MF_MT_DEFAULT_STRIDE, &rawStride))) {
        INT32 signedStride = static_cast<INT32>(rawStride);
        vidStride_ = static_cast<uint32_t>(signedStride < 0 ? -signedStride : signedStride);
    } else {
        vidStride_ = vidWidth_;
    }

    cropX_ = 0;
    cropY_ = 0;
    cropW_ = vidWidth_;
    cropH_ = vidHeight_;

    MFVideoArea area{};
    UINT32 blobSize = 0;
    if (SUCCEEDED(current->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, reinterpret_cast<UINT8*>(&area),
                                   sizeof(area), &blobSize)) && blobSize == sizeof(area)) {
        if (area.Area.cx >= 16 && area.Area.cy >= 16 &&
            area.OffsetX.value >= 0 && area.OffsetY.value >= 0) {
            cropX_ = static_cast<uint32_t>(area.OffsetX.value);
            cropY_ = static_cast<uint32_t>(area.OffsetY.value);
            cropW_ = static_cast<uint32_t>(area.Area.cx);
            cropH_ = static_cast<uint32_t>(area.Area.cy);
        }
    }
    return true;
}

bool NativeMediaDecoder::processVideoTag(const MediaTag& tag) {
    const auto& body = tag.body;
    const auto parsed = flv::parseVideoTag(body);
    if (!parsed) return false;
    const uint8_t pktType = parsed->packet;
    const uint8_t* payload = body.data() + parsed->offset;
    const size_t payloadLen = body.size() - parsed->offset;

    if (pktType == 0u && parsed->hevc) {
        auto config = flv::parseHvcc(payload, payloadLen);
        if (!config) return false;
        if ((!videoMft_ || !hevc_) && !initVideoMft(true)) {
            emitLifecycle_("\"type\":\"rtmpPhase\",\"phase\":\"failed\",\"code\":\"RTMP_HEVC_UNAVAILABLE\"");
            return false;
        }
        nalLengthSize_ = config->nalLength;
        parametersAnnexB_ = std::move(config->annexB);
        prependParameters_ = true;
        videoConfigured_ = true;
        return true;
    }

    if (pktType == 0u) {
        // Parse AVCDecoderConfigurationRecord into Annex-B SPS/PPS.
        if (payloadLen < 7u || payload[0] != 1u) return false;
        const uint32_t nalLen = (payload[4] & 3u) + 1u;
        if (nalLen != 1u && nalLen != 2u && nalLen != 4u) return false;

        std::vector<uint8_t> annexB;
        size_t off = 6u;
        const size_t spsCount = payload[5] & 0x1Fu;
        if (spsCount == 0u) return false;
        for (size_t i = 0; i < spsCount; ++i) {
            if (off + 2u > payloadLen) return false;
            const size_t sz = readBigEndian(payload + off, 2u);
            off += 2u;
            if (sz == 0u || off + sz > payloadLen || (payload[off] & 0x1Fu) != 7u) return false;
            static constexpr uint8_t kStart[4] = {0, 0, 0, 1};
            annexB.insert(annexB.end(), kStart, kStart + 4);
            annexB.insert(annexB.end(), payload + off, payload + off + sz);
            off += sz;
        }
        if (off >= payloadLen) return false;
        const size_t ppsCount = payload[off++];
        if (ppsCount == 0u) return false;
        for (size_t i = 0; i < ppsCount; ++i) {
            if (off + 2u > payloadLen) return false;
            const size_t sz = readBigEndian(payload + off, 2u);
            off += 2u;
            if (sz == 0u || off + sz > payloadLen || (payload[off] & 0x1Fu) != 8u) return false;
            static constexpr uint8_t kStart[4] = {0, 0, 0, 1};
            annexB.insert(annexB.end(), kStart, kStart + 4);
            annexB.insert(annexB.end(), payload + off, payload + off + sz);
            off += sz;
        }

        nalLengthSize_ = nalLen;
        parametersAnnexB_ = std::move(annexB);
        prependParameters_ = true;
        if ((!videoMft_ || hevc_) && !initVideoMft(false)) return false;
        videoConfigured_ = true;
        return true;
    }

    if (parsed->hevc != hevc_) return false;
    if (pktType == 2u) {
        if (payloadLen != 0u) return false;
        if (videoMft_) {
            (void)videoMft_->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
            if (videoEvents_) (void)pumpVideoEvents(false);
            else (void)drainVideoMft();
            releaseVideoMft();
        }
        videoConfigured_ = false;
        prependParameters_ = false;
        return true;
    }

    if (pktType != 1u || !videoConfigured_ || !videoMft_ || payloadLen == 0u) return false;

    const int32_t cts = parsed->compositionMs;
    const int64_t ptsMs = static_cast<int64_t>(tag.stampMs) + static_cast<int64_t>(cts);
    videoArrivals_.record(static_cast<uint32_t>(ptsMs), tag.sourceAtMs);

    // Validate length-prefixed NALUs and convert to Annex-B byte stream.
    bool hasIdr = !hevc_ && parsed->keyframe;
    bool hasSps = false;
    std::vector<uint8_t> annexB;
    annexB.reserve(payloadLen + parametersAnnexB_.size() + 32u);

    size_t scan = 0u;
    size_t nalCount = 0u;
    while (scan < payloadLen) {
        if (++nalCount > 65536u) return false;
        if (scan + nalLengthSize_ > payloadLen) return false;
        const size_t naluSize = readBigEndian(payload + scan, nalLengthSize_);
        scan += nalLengthSize_;
        if (naluSize == 0u || scan + naluSize > payloadLen) return false;
        if (hevc_) {
            const int type = flv::hevcNalType(payload + scan, naluSize);
            if (type < 0) return false;
            if (flv::hevcKeyframe(type)) hasIdr = true;
        } else {
            const unsigned type = payload[scan] & 0x1Fu;
            if (type == 5u) hasIdr = true;
            if (type == 7u) hasSps = true;
        }
        scan += naluSize;
    }

    if ((prependParameters_ || (!hevc_ && hasIdr)) && !hasSps && !parametersAnnexB_.empty()) {
        annexB.insert(annexB.end(), parametersAnnexB_.begin(), parametersAnnexB_.end());
        prependParameters_ = false;
    }

    size_t off = 0u;
    static constexpr uint8_t kStart[4] = {0, 0, 0, 1};
    while (off < payloadLen) {
        const size_t naluSize = readBigEndian(payload + off, nalLengthSize_);
        off += nalLengthSize_;
        annexB.insert(annexB.end(), kStart, kStart + 4);
        annexB.insert(annexB.end(), payload + off, payload + off + naluSize);
        off += naluSize;
    }

    auto inSample = createInputSample(annexB.data(), annexB.size(), ptsMs);
    if (!inSample) return false;

    if (hevc_ && hasIdr) (void)inSample->SetUINT32(MFSampleExtension_CleanPoint, 1u);
    if (videoEvents_) {
        if (!pumpVideoEvents(true) || inputCredits_ == 0u) return false;
        --inputCredits_;
        if (FAILED(videoMft_->ProcessInput(0, inSample.get(), 0))) return false;
        return pumpVideoEvents(false);
    }
    HRESULT hr = videoMft_->ProcessInput(0, inSample.get(), 0);
    if (hr == MF_E_NOTACCEPTING) {
        if (!drainVideoMft()) return false;
        hr = videoMft_->ProcessInput(0, inSample.get(), 0);
    }
    if (FAILED(hr)) return false;

    return drainVideoMft();
}

bool NativeMediaDecoder::drainVideoMft(bool singleOutput) {
    if (!videoMft_) return false;
    for (;;) {
        MFT_OUTPUT_STREAM_INFO streamInfo{};
        if (FAILED(videoMft_->GetOutputStreamInfo(0, &streamInfo))) return false;

        const bool mftProvides = (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES |
                                                        MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
        ComPtr<IMFSample> localSample;
        MFT_OUTPUT_DATA_BUFFER outBuf{};
        outBuf.dwStreamID = 0;
        if (!mftProvides) {
            localSample = createOutputSample(streamInfo);
            if (!localSample) return false;
            outBuf.pSample = localSample.get();
        }

        DWORD status = 0;
        HRESULT hr = videoMft_->ProcessOutput(0, 1, &outBuf, &status);
        if (outBuf.pEvents) {
            outBuf.pEvents->Release();
            outBuf.pEvents = nullptr;
        }

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            return true;
        }
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            if (mftProvides && outBuf.pSample) outBuf.pSample->Release();
            if (!configureVideoOutputType()) return false;
            continue;
        }
        if (FAILED(hr)) {
            if (mftProvides && outBuf.pSample) outBuf.pSample->Release();
            return false;
        }

        IMFSample* produced = mftProvides ? outBuf.pSample : localSample.get();
        if (produced) {
            handleDecodedVideoSample(produced);
            if (mftProvides) produced->Release();
        }
        if (singleOutput) return true;
    }
}

void NativeMediaDecoder::handleDecodedVideoSample(IMFSample* sample) {
    if (!sample || vidWidth_ < 16u || vidHeight_ < 16u) return;

    LONGLONG rawTime = 0;
    if (FAILED(sample->GetSampleTime(&rawTime))) return;
    const int64_t ptsMs = static_cast<int64_t>(std::llround(static_cast<double>(rawTime) / 10000.0)) - kPtsShiftMs;

    // 30 Hz slot cap matching win_media.py (tolerates 1/4 slot jitter while capping 60 fps to 30 fps).
    if (!hasStartPts_) {
        hasStartPts_ = true;
        startPtsMs_ = ptsMs;
        prevSlot_ = 0;
    } else {
        const int64_t slot = static_cast<int64_t>(
            std::floor((static_cast<double>(ptsMs - startPtsMs_) * 30.0) / 1000.0 + 0.25));
        if (slot <= prevSlot_) return;
        prevSlot_ = slot;
    }

    auto sourceAt = videoArrivals_.lookupEarliest(ptsMs, false);
    if (!sourceAt.has_value()) return;

    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(sample->ConvertToContiguousBuffer(buf.put())) || !buf) return;

    const uint8_t* yPlane = nullptr;
    size_t yStride = vidStride_ >= vidWidth_ ? vidStride_ : vidWidth_;
    DWORD totalLen = 0;

    ComPtr<IMF2DBuffer> buf2d;
    bool locked2d = false;
    bool locked1d = false;
    if (SUCCEEDED(buf.as(buf2d)) && buf2d) {
        BYTE* scan0 = nullptr;
        LONG pitch = 0;
        if (SUCCEEDED(buf2d->Lock2D(&scan0, &pitch)) && scan0 && pitch > 0) {
            yPlane = scan0;
            yStride = static_cast<size_t>(pitch);
            (void)buf2d->GetContiguousLength(&totalLen);
            locked2d = true;
        }
    }
    if (!locked2d) {
        BYTE* data = nullptr;
        if (FAILED(buf->Lock(&data, nullptr, &totalLen)) || !data) return;
        yPlane = data;
        locked1d = true;
    }

    const size_t minNeeded = yStride * (static_cast<size_t>(vidHeight_) + static_cast<size_t>(vidHeight_) / 2u);
    bool encoded = false;
    uint8_t lumaGrid[144]{};
    if (totalLen == 0 || totalLen >= minNeeded) {
        const uint8_t* uvPlane = yPlane + yStride * static_cast<size_t>(vidHeight_);
        encoded = wic_.encodeNv12(yPlane, yStride, uvPlane, yStride,
                                  vidWidth_, vidHeight_, cropX_, cropY_, cropW_, cropH_,
                                  960u, 0.80f, jpegScratch_, lumaGrid);
    }

    if (locked2d) buf2d->Unlock2D();
    else if (locked1d) buf->Unlock();

    if (!encoded) return;

    const double atMs = nowMs();
    std::string line;
    line.reserve(jpegScratch_.size() * 4u / 3u + 512u);
    line += "{\"event\":\"frame\",\"atMs\":";
    line += jsonDouble(atMs);
    line += ",\"ptsMs\":";
    line += std::to_string(ptsMs);
    line += ",\"sourceAtMs\":";
    line += jsonDouble(*sourceAt);
    line += ",\"captureEarliestMs\":";
    if (maxDelayMs_.has_value()) {
        line += jsonDouble(*sourceAt - *maxDelayMs_);
    } else {
        line += "null";
    }
    line += ",\"jpeg\":\"";
    line += b64Encode(jpegScratch_);
    line += "\",\"lumaGrid\":\"";
    line += b64Encode(lumaGrid, sizeof(lumaGrid));
    line += "\"}";
    emitFrame_(std::move(line));
}

bool NativeMediaDecoder::initAudioMft(const std::vector<uint8_t>& asc, uint32_t channels) {
    audioMft_.reset();
    ComPtr<IMFTransform> mft;
    if (FAILED(CoCreateInstance(CLSID_CMSAACDecMFT, nullptr, CLSCTX_INPROC_SERVER,
                                __uuidof(IMFTransform), mft.putVoid()))) {
        return false;
    }

    // HEAACWAVEINFO trailing user data: 12-byte header (wPayloadType=0 raw AAC, profileLevel=0xFE) + ASC.
    std::vector<uint8_t> userData(12u + asc.size(), 0);
    userData[0] = 0x00u;
    userData[1] = 0x00u;
    userData[2] = 0xFEu;
    userData[3] = 0x00u;
    std::memcpy(userData.data() + 12u, asc.data(), asc.size());

    ComPtr<IMFMediaType> inType;
    if (FAILED(MFCreateMediaType(inType.put()))) return false;
    if (FAILED(inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio))) return false;
    if (FAILED(inType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC))) return false;
    if (FAILED(inType->SetUINT32(MF_MT_AAC_PAYLOAD_TYPE, 0u))) return false;
    if (FAILED(inType->SetUINT32(MF_MT_AAC_AUDIO_PROFILE_LEVEL_INDICATION, 0xFEu))) return false;
    if (FAILED(inType->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000u))) return false;
    if (FAILED(inType->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, channels))) return false;
    if (FAILED(inType->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16u))) return false;
    if (FAILED(inType->SetBlob(MF_MT_USER_DATA, userData.data(), static_cast<UINT32>(userData.size())))) {
        return false;
    }

    if (FAILED(mft->SetInputType(0, inType.get(), 0))) return false;

    audioMft_ = std::move(mft);
    if (!configureAudioOutputType(channels)) {
        audioMft_.reset();
        return false;
    }

    (void)audioMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    (void)audioMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    return true;
}

bool NativeMediaDecoder::configureAudioOutputType(uint32_t expectedChannels) {
    if (!audioMft_) return false;
    ComPtr<IMFMediaType> pcmBest;
    ComPtr<IMFMediaType> floatBest;

    for (DWORD idx = 0;; ++idx) {
        ComPtr<IMFMediaType> cand;
        HRESULT hr = audioMft_->GetOutputAvailableType(0, idx, cand.put());
        if (hr == MF_E_NO_MORE_TYPES) break;
        if (FAILED(hr)) return false;

        GUID subtype{};
        UINT32 rate = 0, ch = 0, bits = 0;
        if (FAILED(cand->GetGUID(MF_MT_SUBTYPE, &subtype))) continue;
        (void)cand->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &rate);
        (void)cand->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
        (void)cand->GetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, &bits);
        if (rate != 48000u || (ch != 1u && ch != 2u)) continue;

        if (IsEqualGUID(subtype, MFAudioFormat_PCM) && bits == 16u) {
            if (!pcmBest || ch == 2u || ch == expectedChannels) pcmBest = cand;
        } else if (IsEqualGUID(subtype, MFAudioFormat_Float) && bits == 32u) {
            if (!floatBest || ch == 2u || ch == expectedChannels) floatBest = cand;
        }
    }

    ComPtr<IMFMediaType> chosen = pcmBest ? pcmBest : floatBest;
    if (!chosen) return false;
    if (FAILED(audioMft_->SetOutputType(0, chosen.get(), 0))) return false;

    GUID sub{};
    (void)chosen->GetGUID(MF_MT_SUBTYPE, &sub);
    audioOutputFloat_ = IsEqualGUID(sub, MFAudioFormat_Float);
    UINT32 ch = 2u, rate = 48000u;
    (void)chosen->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
    (void)chosen->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &rate);
    audioOutChannels_ = (ch == 1u) ? 1u : 2u;
    audioOutSampleRate_ = rate;
    return audioOutSampleRate_ == 48000u;
}

bool NativeMediaDecoder::processAudioTag(const MediaTag& tag) {
    const auto& body = tag.body;
    if (body.size() < 2u || (body[0] >> 4) != 10u) return false;
    const uint8_t pktType = body[1];
    const uint8_t* payload = body.data() + 2u;
    const size_t payloadLen = body.size() - 2u;

    if (pktType == 0u) {
        if (payloadLen < 2u || payloadLen > 128u) return false;
        const uint8_t objType = static_cast<uint8_t>(payload[0] >> 3);
        const uint8_t freqIdx = static_cast<uint8_t>(((payload[0] & 7u) << 1) | (payload[1] >> 7));
        const uint32_t channels = static_cast<uint32_t>((payload[1] >> 3) & 15u);
        if (objType != 2u || freqIdx != 3u || (channels != 1u && channels != 2u)) return false;

        std::vector<uint8_t> asc(payload, payload + payloadLen);
        if (!initAudioMft(asc, channels)) return false;
        audioConfigured_ = true;
        return true;
    }

    if (pktType != 1u || !audioConfigured_ || !audioMft_ || payloadLen == 0u || payloadLen > 8192u) {
        return false;
    }

    const int64_t ptsMs = static_cast<int64_t>(tag.stampMs);
    audioArrivals_.record(static_cast<uint32_t>(ptsMs), tag.sourceAtMs);
    fallbackAudioPtsMs_ = ptsMs;

    auto inSample = createInputSample(payload, payloadLen, ptsMs);
    if (!inSample) return false;

    HRESULT hr = audioMft_->ProcessInput(0, inSample.get(), 0);
    if (hr == MF_E_NOTACCEPTING) {
        if (!drainAudioMft()) return false;
        hr = audioMft_->ProcessInput(0, inSample.get(), 0);
    }
    if (FAILED(hr)) return false;

    return drainAudioMft();
}

bool NativeMediaDecoder::drainAudioMft() {
    if (!audioMft_) return false;
    for (;;) {
        MFT_OUTPUT_STREAM_INFO streamInfo{};
        if (FAILED(audioMft_->GetOutputStreamInfo(0, &streamInfo))) return false;

        const bool mftProvides = (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES |
                                                        MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
        ComPtr<IMFSample> localSample;
        MFT_OUTPUT_DATA_BUFFER outBuf{};
        outBuf.dwStreamID = 0;
        if (!mftProvides) {
            localSample = createOutputSample(streamInfo);
            if (!localSample) return false;
            outBuf.pSample = localSample.get();
        }

        DWORD status = 0;
        HRESULT hr = audioMft_->ProcessOutput(0, 1, &outBuf, &status);
        if (outBuf.pEvents) {
            outBuf.pEvents->Release();
            outBuf.pEvents = nullptr;
        }

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            return true;
        }
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            if (mftProvides && outBuf.pSample) outBuf.pSample->Release();
            if (!configureAudioOutputType(audioOutChannels_)) return false;
            continue;
        }
        if (FAILED(hr)) {
            if (mftProvides && outBuf.pSample) outBuf.pSample->Release();
            return false;
        }

        IMFSample* produced = mftProvides ? outBuf.pSample : localSample.get();
        if (produced) {
            handleDecodedAudioSample(produced);
            if (mftProvides) produced->Release();
        }
    }
}

void NativeMediaDecoder::handleDecodedAudioSample(IMFSample* sample) {
    if (!sample) return;

    int64_t ptsMs = fallbackAudioPtsMs_;
    LONGLONG rawTime = 0;
    if (SUCCEEDED(sample->GetSampleTime(&rawTime))) {
        ptsMs = static_cast<int64_t>(std::llround(static_cast<double>(rawTime) / 10000.0)) - kPtsShiftMs;
    }

    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(sample->ConvertToContiguousBuffer(buf.put())) || !buf) return;

    BYTE* data = nullptr;
    DWORD curLen = 0;
    if (FAILED(buf->Lock(&data, nullptr, &curLen)) || !data || curLen == 0) return;

    pcmScratch_.clear();
    if (audioOutputFloat_) {
        const size_t sampleBytes = audioOutChannels_ * sizeof(float);
        if (curLen % sampleBytes == 0) {
            const size_t frames = curLen / sampleBytes;
            const auto* f = reinterpret_cast<const float*>(data);
            pcmScratch_.resize(frames * 4u);  // stereo S16LE
            auto* dst = reinterpret_cast<int16_t*>(pcmScratch_.data());
            for (size_t i = 0; i < frames; ++i) {
                auto toI16 = [](float v) -> int16_t {
                    float c = std::clamp(v, -1.0f, 1.0f);
                    return static_cast<int16_t>(std::lrintf(c * 32767.0f));
                };
                if (audioOutChannels_ == 1u) {
                    int16_t s = toI16(f[i]);
                    dst[i * 2u] = s;
                    dst[i * 2u + 1u] = s;
                } else {
                    dst[i * 2u] = toI16(f[i * 2u]);
                    dst[i * 2u + 1u] = toI16(f[i * 2u + 1u]);
                }
            }
        }
    } else {
        const size_t sampleBytes = audioOutChannels_ * sizeof(int16_t);
        if (curLen % sampleBytes == 0) {
            const size_t frames = curLen / sampleBytes;
            if (audioOutChannels_ == 2u) {
                pcmScratch_.assign(data, data + curLen);
            } else {
                const auto* src = reinterpret_cast<const int16_t*>(data);
                pcmScratch_.resize(frames * 4u);
                auto* dst = reinterpret_cast<int16_t*>(pcmScratch_.data());
                for (size_t i = 0; i < frames; ++i) {
                    dst[i * 2u] = src[i];
                    dst[i * 2u + 1u] = src[i];
                }
            }
        }
    }
    buf->Unlock();

    if (pcmScratch_.empty() || (pcmScratch_.size() % 4u) != 0 || pcmScratch_.size() > 192000u) {
        return;
    }

    auto sourceAt = audioArrivals_.lookupEarliest(ptsMs, true);
    if (!sourceAt.has_value()) {
        emitLifecycle_("\"type\":\"mediaGap\",\"stream\":\"camera_mic\",\"dropped\":1");
        return;
    }

    const double atMs = nowMs();
    std::string line;
    line.reserve(pcmScratch_.size() * 4u / 3u + 192u);
    line += "{\"event\":\"camera\",\"atMs\":";
    line += jsonDouble(atMs);
    line += ",\"ptsMs\":";
    line += std::to_string(ptsMs);
    line += ",\"sourceAtMs\":";
    line += jsonDouble(*sourceAt);
    line += ",\"pcm\":\"";
    line += b64Encode(pcmScratch_);
    line += "\",\"sampleRateHz\":48000,\"channels\":2}";
    emitCamera_(std::move(line));
}

}  // namespace pocket_use
