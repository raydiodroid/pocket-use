#include "win_audio.hpp"

#include <chrono>
#include <cstring>
#include <thread>

namespace openpocket {

namespace {
// Retains endpoints whose driver failed to release prepared buffers so memory stays pinned.
std::mutex gQuarantineMutex;
std::vector<std::shared_ptr<void>> gQuarantine;
}  // namespace

struct WindowsAudio::WinMmApi {
    HMODULE dll = nullptr;

    using FnWaveOutOpen = MMRESULT(WINAPI*)(LPHWAVEOUT, UINT, LPCWAVEFORMATEX, DWORD_PTR, DWORD_PTR, DWORD);
    using FnWaveOutOp = MMRESULT(WINAPI*)(HWAVEOUT);
    using FnWaveOutHdr = MMRESULT(WINAPI*)(HWAVEOUT, LPWAVEHDR, UINT);
    using FnWaveInOpen = MMRESULT(WINAPI*)(LPHWAVEIN, UINT, LPCWAVEFORMATEX, DWORD_PTR, DWORD_PTR, DWORD);
    using FnWaveInOp = MMRESULT(WINAPI*)(HWAVEIN);
    using FnWaveInHdr = MMRESULT(WINAPI*)(HWAVEIN, LPWAVEHDR, UINT);

    FnWaveOutOpen outOpen = nullptr;
    FnWaveOutOp outReset = nullptr;
    FnWaveOutOp outClose = nullptr;
    FnWaveOutHdr outPrepare = nullptr;
    FnWaveOutHdr outUnprepare = nullptr;
    FnWaveOutHdr outWrite = nullptr;

    FnWaveInOpen inOpen = nullptr;
    FnWaveInOp inReset = nullptr;
    FnWaveInOp inClose = nullptr;
    FnWaveInOp inStart = nullptr;
    FnWaveInHdr inPrepare = nullptr;
    FnWaveInHdr inUnprepare = nullptr;
    FnWaveInHdr inAddBuffer = nullptr;

    bool load() {
        dll = LoadLibraryExW(L"winmm.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!dll) return false;
        outOpen = reinterpret_cast<FnWaveOutOpen>(GetProcAddress(dll, "waveOutOpen"));
        outReset = reinterpret_cast<FnWaveOutOp>(GetProcAddress(dll, "waveOutReset"));
        outClose = reinterpret_cast<FnWaveOutOp>(GetProcAddress(dll, "waveOutClose"));
        outPrepare = reinterpret_cast<FnWaveOutHdr>(GetProcAddress(dll, "waveOutPrepareHeader"));
        outUnprepare = reinterpret_cast<FnWaveOutHdr>(GetProcAddress(dll, "waveOutUnprepareHeader"));
        outWrite = reinterpret_cast<FnWaveOutHdr>(GetProcAddress(dll, "waveOutWrite"));

        inOpen = reinterpret_cast<FnWaveInOpen>(GetProcAddress(dll, "waveInOpen"));
        inReset = reinterpret_cast<FnWaveInOp>(GetProcAddress(dll, "waveInReset"));
        inClose = reinterpret_cast<FnWaveInOp>(GetProcAddress(dll, "waveInClose"));
        inStart = reinterpret_cast<FnWaveInOp>(GetProcAddress(dll, "waveInStart"));
        inPrepare = reinterpret_cast<FnWaveInHdr>(GetProcAddress(dll, "waveInPrepareHeader"));
        inUnprepare = reinterpret_cast<FnWaveInHdr>(GetProcAddress(dll, "waveInUnprepareHeader"));
        inAddBuffer = reinterpret_cast<FnWaveInHdr>(GetProcAddress(dll, "waveInAddBuffer"));

        return outOpen && outReset && outClose && outPrepare && outUnprepare && outWrite &&
               inOpen && inReset && inClose && inStart && inPrepare && inUnprepare && inAddBuffer;
    }

    ~WinMmApi() {
        if (dll) FreeLibrary(dll);
    }
};

struct WindowsAudio::BufferNode {
    std::vector<uint8_t> data;
    WAVEHDR hdr{};
    bool marker = false;
};

struct WindowsAudio::Endpoint : std::enable_shared_from_this<Endpoint> {
    WinMmApi* api = nullptr;
    bool isOutput = true;
    HWAVEOUT hOut = nullptr;
    HWAVEIN hIn = nullptr;
    std::string id;
    bool first = true;
    bool stopped = false;
    bool ending = false;
    bool started = false;
    bool closing = false;
    bool done = false;
    bool error = false;
    std::deque<std::unique_ptr<BufferNode>> queue;

    bool enqueue(const uint8_t* bytes, size_t len, bool isMarker = false) {
        auto node = std::make_unique<BufferNode>();
        node->data.resize(len);
        if (bytes && len > 0) std::memcpy(node->data.data(), bytes, len);
        node->hdr.lpData = reinterpret_cast<LPSTR>(node->data.data());
        node->hdr.dwBufferLength = static_cast<DWORD>(len);
        node->marker = isMarker;

        MMRESULT rc = isOutput
            ? api->outPrepare(hOut, &node->hdr, sizeof(WAVEHDR))
            : api->inPrepare(hIn, &node->hdr, sizeof(WAVEHDR));
        if (rc != MMSYSERR_NOERROR) return false;

        WAVEHDR* hdrPtr = &node->hdr;
        queue.push_back(std::move(node));

        rc = isOutput
            ? api->outWrite(hOut, hdrPtr, sizeof(WAVEHDR))
            : api->inAddBuffer(hIn, hdrPtr, sizeof(WAVEHDR));
        return rc == MMSYSERR_NOERROR;
    }

    bool unprepareFront() {
        if (queue.empty()) return true;
        WAVEHDR* hdrPtr = &queue.front()->hdr;
        MMRESULT rc = isOutput
            ? api->outUnprepare(hOut, hdrPtr, sizeof(WAVEHDR))
            : api->inUnprepare(hIn, hdrPtr, sizeof(WAVEHDR));
        if (rc != MMSYSERR_NOERROR) return false;
        queue.pop_front();
        return true;
    }

    bool releaseAll() {
        bool ok = true;
        MMRESULT rc = isOutput ? api->outReset(hOut) : api->inReset(hIn);
        if (rc != MMSYSERR_NOERROR) ok = false;
        while (ok && !queue.empty()) {
            if (!unprepareFront()) ok = false;
        }
        if (ok) {
            rc = isOutput ? api->outClose(hOut) : api->inClose(hIn);
            if (rc != MMSYSERR_NOERROR) ok = false;
        }
        if (!ok) {
            error = true;
            std::lock_guard<std::mutex> qlk(gQuarantineMutex);
            gQuarantine.push_back(shared_from_this());
        } else {
            hOut = nullptr;
            hIn = nullptr;
        }
        done = true;
        return ok;
    }
};

WindowsAudio::WindowsAudio(EmitFn emit) : emit_(std::move(emit)) {}

WindowsAudio::~WindowsAudio() {
    close();
}

bool WindowsAudio::ensureDriverLocked() {
    if (closed_) return false;
    if (!driver_) {
        auto api = std::make_unique<WinMmApi>();
        if (!api->load()) return false;
        driver_ = std::move(api);
    }
    return true;
}

std::shared_ptr<WindowsAudio::Endpoint> WindowsAudio::openEndpointLocked(bool isOutput, uint32_t rate) {
    if (!ensureDriverLocked()) return nullptr;
    auto ep = std::make_shared<Endpoint>();
    ep->api = driver_.get();
    ep->isOutput = isOutput;

    WAVEFORMATEX fmt{};
    fmt.wFormatTag = WAVE_FORMAT_PCM;
    fmt.nChannels = 1;
    fmt.nSamplesPerSec = rate;
    fmt.nAvgBytesPerSec = 2u * rate;
    fmt.nBlockAlign = 2;
    fmt.wBitsPerSample = 16;
    fmt.cbSize = 0;

    MMRESULT rc = isOutput
        ? driver_->outOpen(&ep->hOut, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL)
        : driver_->inOpen(&ep->hIn, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL);
    if (rc != MMSYSERR_NOERROR) return nullptr;
    return ep;
}

bool WindowsAudio::begin(const std::string& utteranceId, int64_t rate) {
    {
        std::lock_guard<std::mutex> lk(mutex_);
        if (closed_ || output_ || utteranceId.empty() || utteranceId.size() > 256u ||
            rate < 8000 || rate > 192000) {
            return false;
        }
        auto ep = openEndpointLocked(true, static_cast<uint32_t>(rate));
        if (!ep) return false;
        ep->id = utteranceId;
        ep->first = true;
        output_ = ep;
        std::thread(&WindowsAudio::playThread, this, ep).detach();
    }
    emit_("lifecycle", "\"type\":\"audioRoute\",\"output\":\"speaker\",\"userMic\":\"unavailable\"");
    return true;
}

bool WindowsAudio::chunk(const std::string& utteranceId, const std::vector<uint8_t>& pcm) {
    if (pcm.empty() || pcm.size() > 65536u || (pcm.size() % 2u) != 0) return false;
    std::unique_lock<std::mutex> lk(mutex_);
    auto ep = output_;
    if (!ep || ep->id != utteranceId) return false;

    cv_.wait(lk, [&] {
        return ep->stopped || ep->ending || ep->closing || ep->done || ep->queue.size() < 3u;
    });
    if (ep->stopped || ep->ending || ep->closing || ep->done) return false;

    bool ok = true;
    const uint8_t* ptr = pcm.data();
    size_t len = pcm.size();
    if (ep->first) {
        ok = ep->enqueue(ptr, 2u, true);
        ptr += 2u;
        len -= 2u;
        ep->first = false;
    }
    if (ok && len > 0) {
        ok = ep->enqueue(ptr, len, false);
    }
    if (!ok) {
        ep->stopped = true;
        ep->error = true;
    }
    cv_.notify_all();
    return ok;
}

bool WindowsAudio::end(const std::string& utteranceId) {
    std::unique_lock<std::mutex> lk(mutex_);
    auto ep = output_;
    if (!ep || ep->id != utteranceId || ep->ending) return false;
    ep->ending = true;
    cv_.notify_all();
    cv_.wait(lk, [&] { return ep->done; });
    return !ep->stopped && !ep->error;
}

void WindowsAudio::stop(bool stopMic) {
    std::unique_lock<std::mutex> lk(mutex_);
    auto ep = stopMic ? mic_ : output_;
    if (!ep) return;
    ep->stopped = true;
    cv_.notify_all();
    cv_.wait(lk, [&] { return (stopMic ? mic_ : output_) != ep; });
}

void WindowsAudio::playThread(std::shared_ptr<Endpoint> ep) {
    auto report = [&](const char* phase) {
        emit_("playback",
              "\"utteranceId\":" + jsonQuote(ep->id) + ",\"phase\":\"" + phase + "\",\"route\":\"speaker\"");
    };

    for (;;) {
        bool emitStart = false;
        {
            std::unique_lock<std::mutex> lk(mutex_);
            if (ep->stopped) break;
            while (!ep->queue.empty() && (ep->queue.front()->hdr.dwFlags & WHDR_DONE)) {
                const bool marker = ep->queue.front()->marker;
                if (!ep->unprepareFront()) {
                    ep->error = true;
                    break;
                }
                if (marker) {
                    ep->started = true;
                    emitStart = true;
                }
                cv_.notify_all();
            }
            if (ep->error) break;
            if (!emitStart) {
                if (ep->ending && ep->queue.empty()) break;
                if (ep->queue.empty()) {
                    cv_.wait(lk);
                } else {
                    cv_.wait_for(lk, std::chrono::milliseconds(4));
                }
            }
        }
        if (emitStart) report("start");
    }

    {
        std::lock_guard<std::mutex> lk(mutex_);
        ep->closing = true;
        cv_.notify_all();
    }
    ep->releaseAll();

    bool wasStarted = false;
    {
        std::lock_guard<std::mutex> lk(mutex_);
        if (output_ == ep) output_.reset();
        wasStarted = ep->started;
        cv_.notify_all();
    }
    if (wasStarted) report("end");
}

bool WindowsAudio::openMic() {
    std::lock_guard<std::mutex> lk(mutex_);
    if (closed_ || mic_) return false;
    auto ep = openEndpointLocked(false, 16000u);
    if (!ep) return false;
    bool ok = true;
    for (int i = 0; i < 6; ++i) {
        if (!ep->enqueue(nullptr, 640u, false)) {
            ok = false;
            break;
        }
    }
    if (ok && ep->api->inStart(ep->hIn) != MMSYSERR_NOERROR) {
        ok = false;
    }
    if (!ok) {
        ep->releaseAll();
        return false;
    }
    mic_ = ep;
    std::thread(&WindowsAudio::captureThread, this, ep).detach();
    return true;
}

void WindowsAudio::captureThread(std::shared_ptr<Endpoint> ep) {
    for (;;) {
        bool gap = false;
        std::vector<std::string> frames;
        {
            std::unique_lock<std::mutex> lk(mutex_);
            if (ep->stopped) break;
            bool allDone = !ep->queue.empty();
            for (const auto& node : ep->queue) {
                if (!(node->hdr.dwFlags & WHDR_DONE)) {
                    allDone = false;
                    break;
                }
            }
            if (allDone) gap = true;

            const size_t qSize = ep->queue.size();
            for (size_t i = 0; i < qSize; ++i) {
                auto& front = ep->queue.front();
                if (!(front->hdr.dwFlags & WHDR_DONE)) break;
                const DWORD n = front->hdr.dwBytesRecorded;
                if (n > front->hdr.dwBufferLength || (n % 2u) != 0) {
                    ep->error = true;
                    break;
                }
                if (n > 0) {
                    frames.push_back(b64Encode(front->data.data(), n));
                }
                front->hdr.dwBytesRecorded = 0;
                if (ep->api->inAddBuffer(ep->hIn, &front->hdr, sizeof(WAVEHDR)) != MMSYSERR_NOERROR) {
                    ep->error = true;
                    break;
                }
                auto moved = std::move(front);
                ep->queue.pop_front();
                ep->queue.push_back(std::move(moved));
            }
            if (ep->error) break;
            if (!gap && frames.empty()) {
                cv_.wait_for(lk, std::chrono::milliseconds(4));
            }
        }
        if (gap) {
            emit_("lifecycle", "\"type\":\"mediaGap\",\"stream\":\"user_mic\",\"dropped\":1");
        }
        for (const auto& b64 : frames) {
            emit_("mic", "\"sampleRateHz\":16000,\"channels\":1,\"pcm\":\"" + b64 + "\"");
        }
    }

    {
        std::lock_guard<std::mutex> lk(mutex_);
        ep->closing = true;
        cv_.notify_all();
    }
    ep->releaseAll();

    if (ep->error && !ep->stopped) {
        emit_("lifecycle", "\"type\":\"mediaGap\",\"stream\":\"user_mic\",\"dropped\":1");
        emit_("lifecycle", "\"type\":\"micInvalidated\"");
    }

    std::lock_guard<std::mutex> lk(mutex_);
    if (mic_ == ep) mic_.reset();
    cv_.notify_all();
}

void WindowsAudio::close() {
    std::unique_lock<std::mutex> lk(mutex_);
    closed_ = true;
    if (output_) output_->stopped = true;
    if (mic_) mic_->stopped = true;
    cv_.notify_all();
    cv_.wait(lk, [this] { return !output_ && !mic_; });
}

}  // namespace openpocket
