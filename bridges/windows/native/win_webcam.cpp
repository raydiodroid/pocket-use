#include "win_webcam.hpp"
#include "win_common.hpp"
#include "win_wic.hpp"

#include <audioclient.h>
#include <cfgmgr32.h>
#include <cfg.h>
#include <dshow.h>
#include <ks.h>
#include <ksmedia.h>

#ifndef _IKsControl_
#define _IKsControl_
MIDL_INTERFACE("28F54685-06FD-11D2-B27A-00A0C9223196")
IKsControl : public IUnknown {
    virtual HRESULT STDMETHODCALLTYPE KsProperty(
        PKSPROPERTY Property,
        ULONG PropertyLength,
        LPVOID PropertyData,
        ULONG DataLength,
        ULONG* BytesReturned) = 0;
    virtual HRESULT STDMETHODCALLTYPE KsMethod(
        PKSMETHOD Method,
        ULONG MethodLength,
        LPVOID MethodData,
        ULONG DataLength,
        ULONG* BytesReturned) = 0;
    virtual HRESULT STDMETHODCALLTYPE KsEvent(
        PKSEVENT Event,
        ULONG EventLength,
        LPVOID EventData,
        ULONG DataLength,
        ULONG* BytesReturned) = 0;
};
#endif
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mmdeviceapi.h>
#include <propsys.h>
#include <initguid.h>
#include <devpkey.h>

#include <array>
#include <atomic>
#include <cstring>
#include <limits>

namespace pocket_use {
namespace {
using webcam::Axis;
using webcam::Profile;
using webcam::Range;

// Each invocation is one operator-selected, pipe-only Webcam session. It has
// no sockets, BLE worker, recording path, default device or persistent ID.
enum class Fault { Unavailable, Ambiguous, Permission, Format, Audio, Disconnected, Protocol };

const char* faultCode(Fault error) {
    switch (error) {
        case Fault::Unavailable: return "unavailable";
        case Fault::Ambiguous: return "ambiguous";
        case Fault::Permission: return "permission";
        case Fault::Format: return "format";
        case Fault::Audio: return "audio";
        case Fault::Disconnected: return "disconnected";
        case Fault::Protocol: return "protocol";
    }
    return "unavailable";
}

void check(HRESULT hr, Fault failure) {
    if (hr == E_ACCESSDENIED) throw Fault::Permission;
    if (FAILED(hr)) throw failure;
}

bool writeLine(const std::string& line) {
    const auto bytes = line + '\n';
    return writeAllHandle(GetStdHandle(STD_OUTPUT_HANDLE), bytes.data(), bytes.size());
}

struct MediaRuntime {
    MediaRuntime() {
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), Fault::Unavailable);
        if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_FULL))) {
            CoUninitialize();
            throw Fault::Unavailable;
        }
    }
    ~MediaRuntime() {
        MFShutdown();
        CoUninitialize();
    }
};

std::uint64_t qpc100ns() {
    return static_cast<std::uint64_t>(nowMs() * 10000.0);
}

struct CameraId {
    std::wstring link;
    GUID container{};
    DEVINST device{};

    bool connected() const {
        ULONG status = 0, problem = 0;
        return CM_Get_DevNode_Status(&status, &problem, device, 0) == CR_SUCCESS &&
               (status & DN_STARTED) != 0 && (status & DN_HAS_PROBLEM) == 0;
    }

    void resolve() {
        DEVPROPTYPE type = 0;
        wchar_t instance[MAX_DEVICE_ID_LEN]{};
        ULONG bytes = static_cast<ULONG>(sizeof(instance));
        if (CM_Get_Device_Interface_PropertyW(link.c_str(), &DEVPKEY_Device_InstanceId, &type,
                reinterpret_cast<PBYTE>(instance), &bytes, 0) != CR_SUCCESS ||
            type != DEVPROP_TYPE_STRING || bytes < sizeof(wchar_t) * 2u ||
            bytes > sizeof(instance) || bytes % sizeof(wchar_t) ||
            instance[bytes / sizeof(wchar_t) - 1u] != L'\0' ||
            !webcam::isPocketVideoInstance({instance, bytes / sizeof(wchar_t) - 1u}) ||
            CM_Locate_DevNodeW(&device, instance, CM_LOCATE_DEVNODE_NORMAL) != CR_SUCCESS ||
            !connected()) throw Fault::Unavailable;
        bytes = static_cast<ULONG>(sizeof(container));
        // The system-wide container groups internal devices. It cannot
        // establish that a particular microphone belongs to this camera.
        constexpr GUID computer{0, 0, 0, {0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}};
        if (CM_Get_DevNode_PropertyW(device, &DEVPKEY_Device_ContainerId, &type,
                reinterpret_cast<PBYTE>(&container), &bytes, 0) != CR_SUCCESS ||
            type != DEVPROP_TYPE_GUID || bytes != sizeof(container) ||
            IsEqualGUID(container, GUID_NULL) || IsEqualGUID(container, computer)) throw Fault::Unavailable;
    }
};

ComPtr<IMFActivate> selectCamera(CameraId& camera, bool resume) {
    struct Activations {
        IMFActivate** records = nullptr;
        UINT32 count = 0;
        ~Activations() {
            if (!records) return;
            for (UINT32 i = 0; i < count; ++i) if (records[i]) records[i]->Release();
            CoTaskMemFree(records);
        }
    } devices;
    ComPtr<IMFAttributes> query;
    check(MFCreateAttributes(query.put(), 1), Fault::Unavailable);
    check(query->SetGUID(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
                         MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID), Fault::Unavailable);
    check(MFEnumDeviceSources(query.get(), &devices.records, &devices.count), Fault::Unavailable);
    ComPtr<IMFActivate> chosen;
    CameraId current;
    for (UINT32 i = 0; i < devices.count; ++i) {
        auto*& record = devices.records[i];
        wchar_t link[2048]{};
        UINT32 length = 0;
        if (!record || FAILED(record->GetString(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK,
                                                link, 2048, &length)) || length >= 2048u ||
            !webcam::isPocketVideoLink({link, length})) continue;
        if (chosen) throw Fault::Ambiguous;
        current.link.assign(link, length);
        *chosen.put() = record;
        record = nullptr;
    }
    if (!chosen) throw resume ? Fault::Disconnected : Fault::Unavailable;
    current.resolve();
    if (resume && (camera.link != current.link || camera.device != current.device ||
                   !IsEqualGUID(camera.container, current.container))) throw Fault::Disconnected;
    camera = std::move(current);
    return chosen;
}

// Match the physical USB composite parent, never a friendly name or the
// system's chosen microphone. Reject missing or ambiguous audio matches.
ComPtr<IMMDevice> cameraMic(const GUID& container) {
    ComPtr<IMMDeviceEnumerator> devices;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
                           __uuidof(IMMDeviceEnumerator), devices.putVoid()), Fault::Audio);
    ComPtr<IMMDeviceCollection> endpoints;
    check(devices->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, endpoints.put()), Fault::Audio);
    UINT count = 0;
    check(endpoints->GetCount(&count), Fault::Audio);
    const PROPERTYKEY key{DEVPKEY_Device_ContainerId.fmtid, DEVPKEY_Device_ContainerId.pid};
    ComPtr<IMMDevice> selected;
    for (UINT i = 0; i < count; ++i) {
        ComPtr<IMMDevice> endpoint;
        ComPtr<IPropertyStore> properties;
        if (FAILED(endpoints->Item(i, endpoint.put())) ||
            FAILED(endpoint->OpenPropertyStore(STGM_READ, properties.put()))) continue;
        PROPVARIANT value{};
        const bool matches = SUCCEEDED(properties->GetValue(key, &value)) &&
                             value.vt == VT_CLSID && value.puuid && IsEqualGUID(container, *value.puuid);
        PropVariantClear(&value);
        if (!matches) continue;
        if (selected) throw Fault::Ambiguous;
        selected = std::move(endpoint);
    }
    if (!selected) throw Fault::Audio;
    return selected;
}

struct CameraAudio {
    ComPtr<IAudioClient> client;
    ComPtr<IAudioCaptureClient> capture;

    void open(const GUID& container) {
        auto endpoint = cameraMic(container);
        check(endpoint->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr,
                                 client.putVoid()), Fault::Audio);
        const WAVEFORMATEX pcm{WAVE_FORMAT_PCM, 1, 48000, 96000, 2, 16, 0};
        constexpr DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        check(client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 1000000, 0, &pcm, nullptr),
              Fault::Audio);
        check(client->GetService(__uuidof(IAudioCaptureClient), capture.putVoid()), Fault::Audio);
        check(client->Start(), Fault::Audio);
    }
    ~CameraAudio() {
        if (client) (void)client->Stop();
    }

    bool pump(WorkerOutput* output, unsigned generation, std::uint64_t fence) {
        if (!capture) return false;
        bool sent = false;
        for (unsigned n = 0; n < 8u; ++n) {
            UINT32 available = 0;
            check(capture->GetNextPacketSize(&available), Fault::Disconnected);
            if (!available) break;
            BYTE* bytes = nullptr;
            DWORD flags = 0;
            UINT32 frames = 0;
            UINT64 stamp = 0;
            const HRESULT hr = capture->GetBuffer(&bytes, &frames, &flags, nullptr, &stamp);
            if (hr == AUDCLNT_S_BUFFER_EMPTY) break;
            check(hr, Fault::Disconnected);
            std::vector<uint8_t> pcm;
            if (frames > 0 && frames <= 96000u && !(flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) &&
                webcam::currentCapture(stamp, fence, qpc100ns())) {
                const auto length = static_cast<size_t>(frames) * 2u;
                if (flags & AUDCLNT_BUFFERFLAGS_SILENT) pcm.resize(length, 0);
                else if (bytes) pcm.assign(bytes, bytes + length);
            }
            check(capture->ReleaseBuffer(frames), Fault::Disconnected);
            if (pcm.empty()) continue;
            if (output && !output->sendCamera("{\"event\":\"camera\",\"generation\":" + std::to_string(generation) +
                    ",\"pcm\":\"" + b64Encode(pcm) + "\",\"sampleRateHz\":48000,\"channels\":1}"))
                throw Fault::Disconnected;
            sent = true;
        }
        return sent;
    }
};

// Drivers may expose IAMCameraControl or the lower-level KS property set.
// Both control paths are pinned to the already-open video source. A failed
// capability query disables only that axis and never causes a test movement.
struct Controls {
    ComPtr<IAMCameraControl> camera;
    ComPtr<IKsControl> ks;

    struct DriverAxis {
        long id;
        Axis axis;
        Range range{0, 0, 0};
        bool useKs = false;

        bool enabled() const {
            return range.scale(axis) != 0;
        }
    };
    DriverAxis pan{CameraControl_Pan, Axis::Pan};
    DriverAxis tilt{CameraControl_Tilt, Axis::Tilt};
    DriverAxis roll{CameraControl_Roll, Axis::Roll};
    DriverAxis zoom{CameraControl_Zoom, Axis::Zoom};

    void discover(IMFMediaSource* source) {
        (void)source->QueryInterface(__uuidof(IAMCameraControl), camera.putVoid());
        (void)source->QueryInterface(__uuidof(IKsControl), ks.putVoid());
        for (auto* driver : {&pan, &tilt, &roll, &zoom}) {
            long low = 0, high = 0, step = 0, initial = 0, caps = 0;
            if (camera && SUCCEEDED(camera->GetRange(driver->id, &low, &high, &step, &initial, &caps)) &&
                (caps & CameraControl_Flags_Manual)) {
                driver->range = {low, high, step};
            } else if (ks) {
                driver->range = ksRange(static_cast<ULONG>(driver->id));
                driver->useKs = true;
            }
        }
    }

    std::optional<LONG> ksCurrent(ULONG property) const {
        if (!ks) return std::nullopt;
        KSPROPERTY_CAMERACONTROL_S query{};
        query.Property.Set = PROPSETID_VIDCAP_CAMERACONTROL;
        query.Property.Id = property;
        query.Property.Flags = KSPROPERTY_TYPE_GET;
        KSPROPERTY_CAMERACONTROL_S data{};
        ULONG written = 0;
        if (ks->KsProperty(&query.Property, sizeof(query), &data, sizeof(data), &written) != S_OK ||
            written != sizeof(data) ||
            !(data.Capabilities & KSPROPERTY_CAMERACONTROL_FLAGS_MANUAL)) return std::nullopt;
        return data.Value;
    }

    Range ksRange(ULONG property) const {
        if (!ksCurrent(property)) return {};
        KSPROPERTY_CAMERACONTROL_S query{};
        query.Property.Set = PROPSETID_VIDCAP_CAMERACONTROL;
        query.Property.Id = property;
        query.Property.Flags = KSPROPERTY_TYPE_BASICSUPPORT;
        std::array<BYTE, 1024> result{};
        ULONG written = 0;
        KSPROPERTY_DESCRIPTION desc{};
        KSPROPERTY_MEMBERSHEADER list{};
        KSPROPERTY_STEPPING_LONG detail{};
        const auto minimum = sizeof(desc) + sizeof(list) + sizeof(detail);
        if (FAILED(ks->KsProperty(&query.Property, sizeof(query.Property), result.data(),
                                  static_cast<ULONG>(result.size()), &written)) ||
            written < minimum || written > result.size()) return {};
        std::memcpy(&desc, result.data(), sizeof(desc));
        if (desc.DescriptionSize < minimum || desc.DescriptionSize > written ||
            !(desc.AccessFlags & KSPROPERTY_TYPE_SET) || !desc.MembersListCount) return {};
        std::memcpy(&list, result.data() + sizeof(desc), sizeof(list));
        if (list.MembersFlags != KSPROPERTY_MEMBER_STEPPEDRANGES ||
            list.MembersCount != 1u || list.MembersSize != sizeof(detail)) return {};
        std::memcpy(&detail, result.data() + sizeof(desc) + sizeof(list), sizeof(detail));
        if (detail.SteppingDelta > static_cast<ULONG>(std::numeric_limits<LONG>::max())) return {};
        return {detail.Bounds.SignedMinimum, detail.Bounds.SignedMaximum,
                static_cast<LONG>(detail.SteppingDelta)};
    }

    std::string names() const {
        std::string result = "[";
        if (pan.enabled() && tilt.enabled()) result += "\"panTilt\"";
        if (roll.enabled()) {
            if (result.size() > 1u) result += ',';
            result += "\"roll\"";
        }
        if (zoom.enabled()) {
            if (result.size() > 1u) result += ',';
            result += "\"zoom\"";
        }
        return result + ']';
    }

    std::optional<LONG> current(const DriverAxis& driver) const {
        if (driver.useKs) return ksCurrent(static_cast<ULONG>(driver.id));
        LONG value = std::numeric_limits<LONG>::min(), flags = 0;
        if (!camera || camera->Get(driver.id, &value, &flags) != S_OK) return std::nullopt;
        return value;
    }

    // Read only advertised controls. Never expose a partial snapshot or
    // substitute a previous setting if the opened driver stops responding.
    template <typename Get>
    std::optional<std::string> readWith(Get get) const {
        std::string fields;
        const auto append = [&](const DriverAxis& driver, const char* field) {
            const auto raw = get(driver);
            if (!raw) return false;
            const auto value = driver.range.readback(driver.axis, *raw);
            if (!value) return false;
            fields += field;
            fields += std::to_string(*value);
            return true;
        };
        if (pan.enabled() && tilt.enabled() &&
            (!append(pan, ",\"panArcsec\":") || !append(tilt, ",\"tiltArcsec\":"))) return std::nullopt;
        if (roll.enabled() && !append(roll, ",\"roll\":")) return std::nullopt;
        if (zoom.enabled() && !append(zoom, ",\"zoom\":")) return std::nullopt;
        if (fields.empty()) return std::nullopt;
        return fields;
    }

    std::optional<std::string> read() const {
        return readWith([this](const DriverAxis& driver) { return current(driver); });
    }

    bool apply(const DriverAxis& driver, LONG raw) const {
        if (!driver.useKs) {
            return camera && SUCCEEDED(camera->Set(driver.id, raw, CameraControl_Flags_Manual));
        }
        if (!ks) return false;
        KSPROPERTY_CAMERACONTROL_S request{};
        request.Property.Set = PROPSETID_VIDCAP_CAMERACONTROL;
        request.Property.Id = static_cast<ULONG>(driver.id);
        request.Property.Flags = KSPROPERTY_TYPE_SET;
        request.Value = raw;
        request.Flags = KSPROPERTY_CAMERACONTROL_FLAGS_MANUAL;
        ULONG written = 0;
        return SUCCEEDED(ks->KsProperty(&request.Property, sizeof(request),
                                        &request, sizeof(request), &written));
    }

    bool set(Axis axis, int64_t first, int64_t second) const {
        if (axis == Axis::Pan) {
            const auto x = pan.range.encode(Axis::Pan, first);
            const auto y = tilt.range.encode(Axis::Tilt, second);
            // Validate BOTH destinations before the first write. If the
            // second write fails the result is unconfirmed, never retried.
            return x && y && apply(pan, *x) && apply(tilt, *y);
        }
        if (axis != Axis::Roll && axis != Axis::Zoom) return false;
        const auto& driver = axis == Axis::Roll ? roll : zoom;
        const auto value = driver.range.encode(axis, first);
        return value && apply(driver, *value);
    }
};

// Exactly one outstanding read. The callback never touches the pipe or
// blocks on control operations. No navigation to a default camera on loss.
class FrameMailbox final : public IMFSourceReaderCallback {
public:
    struct Result {
        ComPtr<IMFSample> sample;
        LONGLONG pts = 0;
        bool changed = false;
        bool failed = false;
    };

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** object) override {
        if (!object) return E_POINTER;
        *object = nullptr;
        if (iid != __uuidof(IUnknown) && iid != __uuidof(IMFSourceReaderCallback)) return E_NOINTERFACE;
        *object = static_cast<IMFSourceReaderCallback*>(this);
        AddRef();
        return S_OK;
    }

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG refs = --refs_;
        if (!refs) delete this;
        return refs;
    }

    HRESULT STDMETHODCALLTYPE OnReadSample(HRESULT status, DWORD, DWORD flags,
                                           LONGLONG pts, IMFSample* sample) override {
        std::lock_guard<std::mutex> guard(lock_);
        if (result_ && result_->failed) return S_OK;
        Result r;
        r.pts = pts;
        r.failed = FAILED(status) || (flags & (MF_SOURCE_READERF_ERROR | MF_SOURCE_READERF_ENDOFSTREAM)) != 0;
        r.changed = (flags & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED |
                              MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED)) != 0;
        if (sample && !r.failed) {
            sample->AddRef();
            *r.sample.put() = sample;
        }
        result_ = std::move(r);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE OnEvent(DWORD, IMFMediaEvent* event) override {
        HRESULT hr = S_OK;
        if (!event || FAILED(event->GetStatus(&hr)) || FAILED(hr)) {
            return OnReadSample(E_FAIL, 0, 0, 0, nullptr);
        }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnFlush(DWORD) override { return S_OK; }

    std::optional<Result> take() {
        std::lock_guard<std::mutex> guard(lock_);
        auto r = std::move(result_);
        result_.reset();
        return r;
    }
private:
    std::atomic<ULONG> refs_{1};
    std::mutex lock_;
    std::optional<Result> result_;
};

bool videoType(IMFMediaType* type, Profile profile, GUID& subtype, UINT32& width, UINT32& height) {
    UINT32 numerator = 0, denominator = 0;
    return type && SUCCEEDED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) &&
           SUCCEEDED(MFGetAttributeSize(type, MF_MT_FRAME_SIZE, &width, &height)) &&
           SUCCEEDED(MFGetAttributeRatio(type, MF_MT_FRAME_RATE, &numerator, &denominator)) &&
           profile.accepts(width, height, numerator, denominator);
}

struct CameraVideo {
    static constexpr DWORD stream = static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM);
    ComPtr<IMFActivate> device;
    ComPtr<IMFMediaSource> source;
    ComPtr<IMFSourceReader> reader;
    ComPtr<FrameMailbox> mailbox;
    Controls controls;
    WicEncoder encoder;
    UINT32 width = 0, height = 0;
    std::vector<uint8_t> packed;
    std::vector<uint8_t> jpeg;
    uint8_t grid[144]{};
    std::optional<LONGLONG> previous;
    std::uint64_t lastStamp = 0;

    ~CameraVideo() {
        if (reader) (void)reader->Flush(stream);
        reader.reset();
        controls.camera.reset();
        controls.ks.reset();
        if (device) (void)device->ShutdownObject();
    }

    void open(Profile profile, CameraId& identity, bool resume) {
        device = selectCamera(identity, resume);
        check(device->ActivateObject(__uuidof(IMFMediaSource), source.putVoid()), Fault::Unavailable);
        *mailbox.put() = new FrameMailbox();
        ComPtr<IMFAttributes> options;
        check(MFCreateAttributes(options.put(), 3), Fault::Unavailable);
        check(options->SetUnknown(MF_SOURCE_READER_ASYNC_CALLBACK, mailbox.get()), Fault::Unavailable);
        check(options->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE), Fault::Format);
        check(options->SetUINT32(MF_LOW_LATENCY, TRUE), Fault::Format);
        check(MFCreateSourceReaderFromMediaSource(source.get(), options.get(), reader.put()),
              Fault::Unavailable);
        check(reader->SetStreamSelection(stream, TRUE), Fault::Unavailable);
        ComPtr<IMFMediaType> native;
        // Prefer independently coded frames. Some drivers expose decoded
        // NV12 directly, others expose the camera's AVC payload.
        int rank = 3;
        for (DWORD i = 0; i < 1024u; ++i) {
            ComPtr<IMFMediaType> type;
            const auto hr = reader->GetNativeMediaType(stream, i, type.put());
            if (hr == MF_E_NO_MORE_TYPES) break;
            check(hr, Fault::Format);
            GUID format{};
            UINT32 w = 0, h = 0;
            if (!videoType(type.get(), profile, format, w, h)) continue;
            const int priority = format == MFVideoFormat_NV12 ? 0 :
                                 format == MFVideoFormat_MJPG ? 1 :
                                 format == MFVideoFormat_H264 ? 2 : 3;
            if (priority >= rank) continue;
            rank = priority;
            native = std::move(type);
            width = w;
            height = h;
        }
        if (!native) throw Fault::Format;
        check(reader->SetCurrentMediaType(stream, nullptr, native.get()), Fault::Format);
        ComPtr<IMFMediaType> target;
        check(MFCreateMediaType(target.put()), Fault::Format);
        check(target->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), Fault::Format);
        check(target->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12), Fault::Format);
        check(MFSetAttributeSize(target.get(), MF_MT_FRAME_SIZE, width, height), Fault::Format);
        UINT64 frameRate = 0;
        check(native->GetUINT64(MF_MT_FRAME_RATE, &frameRate), Fault::Format);
        check(target->SetUINT64(MF_MT_FRAME_RATE, frameRate), Fault::Format);
        check(reader->SetCurrentMediaType(stream, nullptr, target.get()), Fault::Format);
        verifyFormat(profile);
        if (!encoder.init()) throw Fault::Format;
        packed.resize(static_cast<size_t>(width) * height * 3u / 2u);
        controls.discover(source.get());
        request();
    }

    void verifyFormat(Profile profile) const {
        ComPtr<IMFMediaType> actual;
        check(reader->GetCurrentMediaType(stream, actual.put()), Fault::Format);
        GUID format{};
        UINT32 w = 0, h = 0;
        if (!videoType(actual.get(), profile, format, w, h) || format != MFVideoFormat_NV12 ||
            w != width || h != height) throw Fault::Format;
    }

    void request() {
        check(reader->ReadSample(stream, 0, nullptr, nullptr, nullptr, nullptr), Fault::Disconnected);
    }

    void encode(IMFSample* sample) {
        ComPtr<IMFMediaBuffer> data;
        check(sample->ConvertToContiguousBuffer(data.put()), Fault::Format);
        ComPtr<IMF2DBuffer> surface;
        DWORD length = 0;
        // The capture stack may pad hardware lines. Ask the 2D buffer to
        // produce tightly packed planes rather than guessing its pitch.
        if (SUCCEEDED(data.as(surface)) && surface) {
            check(surface->GetContiguousLength(&length), Fault::Format);
            if (length != packed.size()) throw Fault::Format;
            check(surface->ContiguousCopyTo(packed.data(), length), Fault::Format);
        } else {
            BYTE* start = nullptr;
            check(data->Lock(&start, nullptr, &length), Fault::Format);
            const bool valid = start && length == packed.size();
            if (valid) std::memcpy(packed.data(), start, length);
            data->Unlock();
            if (!valid) throw Fault::Format;
        }
        const size_t yLength = static_cast<size_t>(width) * height;
        if (!encoder.encodeNv12(packed.data(), width, packed.data() + yLength, width,
                                 width, height, 0, 0, width, height, 960, 0.80f, jpeg, grid))
            throw Fault::Format;
    }

    bool pump(WorkerOutput* output, unsigned generation, std::uint64_t fence, Profile profile) {
        auto frame = mailbox->take();
        if (!frame) return false;
        if (frame->failed) throw Fault::Disconnected;
        if (frame->changed) verifyFormat(profile);
        request();
        if (!frame->sample || (previous && frame->pts <= *previous)) return false;
        previous = frame->pts;
        UINT64 nativeTime = 0;
        std::optional<std::uint64_t> timestamp;
        if (SUCCEEDED(frame->sample->GetUINT64(MFSampleExtension_DeviceTimestamp, &nativeTime)))
            timestamp = nativeTime;
        const auto stamp = webcam::videoStamp(timestamp, frame->pts, generation, fence, qpc100ns(), lastStamp);
        if (!stamp) return false;
        lastStamp = stamp;
        encode(frame->sample.get());
        if (output && !output->sendFrame("{\"event\":\"frame\",\"generation\":" + std::to_string(generation) +
                ",\"ptsMs\":" + jsonDouble(static_cast<double>(stamp) / 10000.0) +
                ",\"jpeg\":\"" + b64Encode(jpeg) + "\",\"lumaGrid\":\"" +
                b64Encode(grid, sizeof(grid)) + "\"}")) throw Fault::Disconnected;
        return true;
    }
};

struct Command {
    enum class Action { Pause, Resume, Read, Set, Stop, Invalid };
    int64_t id = 0;
    Action op = Action::Invalid;
    Axis axis = Axis::Pan;
    int64_t first = 0;
    int64_t second = 0;
};

Command parseCommand(std::string_view line, int64_t previous) {
    JsonValue message;
    if (!parseJson(line, message, true) || !message.isObject()) throw Fault::Protocol;
    const auto* id = message.get("id");
    const auto* op = message.get("op");
    Command command;
    if (!id || !id->isIntLiteral || id->intVal <= previous || id->intVal > 2147483647 ||
        !op || !op->isString()) throw Fault::Protocol;
    command.id = id->intVal;
    const size_t fields = message.objVal.size();
    if (op->strVal == "set") {
        const auto* axis = message.get("axis");
        if (!axis || !axis->isString()) return command;
        const auto* value = message.get("value");
        const auto* pan = message.get("pan");
        const auto* tilt = message.get("tilt");
        if (axis->strVal == "panTilt" && fields == 5u && pan && pan->isIntLiteral &&
            tilt && tilt->isIntLiteral && webcam::allowed(Axis::Pan, pan->intVal) &&
            webcam::allowed(Axis::Tilt, tilt->intVal)) {
            command.first = pan->intVal;
            command.second = tilt->intVal;
        } else if (fields == 4u && value && value->isIntLiteral &&
                   (axis->strVal == "roll" || axis->strVal == "zoom")) {
            command.axis = axis->strVal == "roll" ? Axis::Roll : Axis::Zoom;
            if (!webcam::allowed(command.axis, value->intVal)) return command;
            command.first = value->intVal;
        } else {
            return command;
        }
        command.op = Command::Action::Set;
    } else if (fields == 2u) {
        if (op->strVal == "pause") command.op = Command::Action::Pause;
        else if (op->strVal == "resume") command.op = Command::Action::Resume;
        else if (op->strVal == "read") command.op = Command::Action::Read;
        else if (op->strVal == "stop") command.op = Command::Action::Stop;
    }
    return command;
}

// A non-blocking pipe reader lets source loss or an audio stall terminate
// the worker even when the client is not currently sending any commands.
enum class Input { Idle, End, Line };
Input nextLine(HANDLE pipe, std::string& buffer, std::string& line) {
    if (buffer.find('\n') == std::string::npos) {
        DWORD available = 0;
        if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) return Input::End;
        if (available == 0u) return Input::Idle;
        char chunk[1024];
        DWORD count = 0;
        if (!ReadFile(pipe, chunk, available < 1024u ? available : 1024u, &count, nullptr) || !count)
            return Input::End;
        buffer.append(chunk, count);
    }
    const size_t end = buffer.find('\n');
    if ((end == std::string::npos ? buffer.size() : end) > 1024u) throw Fault::Protocol;
    if (end == std::string::npos) return Input::Idle;
    line.assign(buffer, 0, end);
    buffer.erase(0, end + 1u);
    return Input::Line;
}

std::string readyPacket(Profile profile, std::uint32_t width, std::uint32_t height,
                        const std::string& controls, bool readback) {
    // Older v1 clients require exactly the seven original fields.
    return "{\"event\":\"ready\",\"protocol\":1,\"width\":" + std::to_string(width) +
           ",\"height\":" + std::to_string(height) + ",\"fps\":" + std::to_string(profile.fps) +
           ",\"audio\":" + (profile.audio ? "true" : "false") +
           ",\"controls\":" + controls + (readback && controls != "[]" ? ",\"readback\":true}" : "}");
}

struct Capture {
    const Profile profile;
    const std::uint64_t fence = qpc100ns();
    CameraVideo video;
    CameraAudio audio;
    WorkerOutput output{GetStdHandle(STD_OUTPUT_HANDLE)};
    double lastVideo = 0, lastAudio = 0;

    Capture(Profile settings, CameraId& camera, unsigned generation) : profile(settings) {
        video.open(profile, camera, generation != 0u);
        if (profile.audio) audio.open(camera.container);
        // ReadSample() is asynchronous. Verify a decodable fresh video
        // sample and (if requested) a timestamped PCM packet before ready
        // or resume. No media is queued until the handshake is on the pipe.
        const double deadline = nowMs() + 4000.0;
        bool videoReady = false, audioReady = !profile.audio;
        while (!videoReady || !audioReady) {
            if (nowMs() >= deadline) throw videoReady ? Fault::Audio : Fault::Disconnected;
            DWORD pending = 0;
            if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &pending, nullptr))
                throw Fault::Disconnected;
            if (audio.pump(nullptr, generation, fence)) audioReady = true;
            if (video.pump(nullptr, generation, fence, profile)) videoReady = true;
            if (!videoReady || !audioReady) Sleep(2u);
        }
        lastVideo = lastAudio = nowMs();
    }

    std::string ready(bool readback) const {
        return readyPacket(profile, video.width, video.height, video.controls.names(), readback);
    }

    void pump(unsigned generation) {
        if (output.hasFailed()) throw Fault::Disconnected;
        if (audio.pump(&output, generation, fence)) lastAudio = nowMs();
        if (video.pump(&output, generation, fence, profile)) lastVideo = nowMs();
        const double now = nowMs();
        if (now - lastVideo > 5000.0) throw Fault::Disconnected;
        if (profile.audio && now - lastAudio > 5000.0) throw Fault::Audio;
    }
};

void session(Profile profile) {
    wchar_t flag[2]{};
    const bool readback = GetEnvironmentVariableW(L"POCKET_USE_WEBCAM_READBACK", flag, 2) == 1u && flag[0] == L'1';
    CameraId camera;
    auto active = std::make_unique<Capture>(profile, camera, 0u);
    const auto ready = active->ready(readback);
    if (!active->output.sendUrgent(ready)) return;
    const auto input = GetStdHandle(STD_INPUT_HANDLE);
    int64_t lastId = 0;
    unsigned generation = 0;
    double checked = nowMs();
    std::string buffer, line;
    for (;;) {
        const auto status = nextLine(input, buffer, line);
        if (status == Input::End) return;
        if (status == Input::Line) {
            const auto request = parseCommand(line, lastId);
            lastId = request.id;
            const auto op = request.op;
            bool ok = false;
            std::string fields;
            if (op == Command::Action::Stop || (op == Command::Action::Pause && active)) {
                // First discard queued media, then join the writer and release
                // the capture devices. No old line can follow the pause ACK.
                if (active) active->output.stopMedia();
                active.reset();
                if (op == Command::Action::Pause) ++generation;
                ok = true;
            } else if (op == Command::Action::Resume && !active) {
                active = std::make_unique<Capture>(profile, camera, generation + 1u);
                if (active->ready(readback) != ready) throw Fault::Format;
                ++generation;
                ok = true;
            } else if (op == Command::Action::Set && active && camera.connected()) {
                ok = active->video.controls.set(request.axis, request.first, request.second);
            } else if (op == Command::Action::Read && readback && active && camera.connected()) {
                const auto snapshot = active->video.controls.read();
                if (snapshot && camera.connected()) {
                    fields = *snapshot;
                    ok = true;
                }
            }
            const auto reply = "{\"id\":" + std::to_string(lastId) + ",\"ok\":" +
                               (ok ? "true" : "false") + ",\"generation\":" +
                               std::to_string(generation) + fields + "}";
            if (!(active ? active->output.sendUrgent(reply) : writeLine(reply)) ||
                op == Command::Action::Stop) return;
            continue;
        }
        if (nowMs() - checked >= 1000.0) {
            if (!camera.connected()) throw Fault::Disconnected;
            checked = nowMs();
        }
        if (active) active->pump(generation);
        Sleep(active ? 2u : 10u);
    }
}

}  // namespace

int runWebcam(const char* resolution, const char* rate, const char* audio) {
    if (!isPipeStdio()) return 2;
    try {
        const auto profile = webcam::parseProfile(resolution, rate, audio);
        if (!profile) throw Fault::Format;
        MediaRuntime runtime;
        session(*profile);
        return 0;
    } catch (Fault code) {
        writeLine(std::string("{\"event\":\"error\",\"code\":\"") + faultCode(code) + "\"}");
    } catch (...) {
        writeLine("{\"event\":\"error\",\"code\":\"unavailable\"}");
    }
    return 1;
}

// Exercise private commands, synthetic driver readings and NV12 -> WIC
// without creating an enumerator, capture source, mic or COM control.
int runWebcamSelfTest() {
    try {
        if (!webcam::policySelfTest()) return 1;
        using Action = Command::Action;
        if (parseCommand(R"({"id":1,"op":"set","axis":"panTilt","pan":215,"tilt":-90})", 0).op != Action::Set ||
            parseCommand(R"({"id":2,"op":"set","axis":"panTilt","pan":216,"tilt":0})", 1).op != Action::Invalid ||
            parseCommand(R"({"id":3,"op":"set","axis":"panTilt","pan":0})", 2).op != Action::Invalid ||
            parseCommand(R"({"id":4,"op":"set","axis":"roll","value":1.25})", 3).op != Action::Invalid ||
            parseCommand(R"({"id":5,"op":"set","axis":"zoom","value":101})", 4).op != Action::Set ||
            parseCommand(R"({"id":6,"op":"pause","extra":0})", 5).op != Action::Invalid ||
            parseCommand(R"({"id":7,"op":"resume"})", 6).op != Action::Resume ||
            parseCommand(R"({"id":8,"op":"read"})", 7).op != Action::Read ||
            parseCommand(R"({"id":9,"op":"read","axis":"roll"})", 8).op != Action::Invalid ||
            parseCommand(R"({"id":10,"op":"read","value":0})", 9).op != Action::Invalid) return 1;
        for (const auto* invalid : {R"({"id":7,"op":"stop"})", R"({"id":8,"id":9,"op":"set"})",
                                    R"({"id":7,"op":"read"})", R"({"id":8,"op":"read","op":"set"})",
                                    R"({"id":2147483648,"op":"pause"})"}) {
            try {
                (void)parseCommand(invalid, 7);
                return 1;
            } catch (Fault error) {
                if (error != Fault::Protocol) return 1;
            }
        }
        Controls controls;
        const Profile profile{720u, 30u, true};
        const std::string prefix = R"({"event":"ready","protocol":1,"width":1280,"height":720,"fps":30,"audio":true,"controls":)";
        if (readyPacket(profile, 1280u, 720u, controls.names(), true) != prefix + "[]}") return 1;
        const auto sample = [](const Controls::DriverAxis& driver) -> std::optional<LONG> {
            switch (driver.axis) {
                case Axis::Pan: return 0;
                case Axis::Tilt: return -31680;
                case Axis::Roll: return -1;
                case Axis::Zoom: return 104;
            }
            return std::nullopt;
        };
        if (controls.readWith(sample)) return 1;
        controls.pan.range = {-35, 215, 1};
        controls.zoom.range = {100, 400, 1};
        if (readyPacket(profile, 1280u, 720u, controls.names(), false) != prefix + R"(["zoom"]})" ||
            readyPacket(profile, 1280u, 720u, controls.names(), true) != prefix + R"(["zoom"],"readback":true})")
            return 1;
        if (controls.readWith(sample) != R"(,"zoom":104)") return 1;
        controls.tilt.range = {-324000, 324000, 3600};
        controls.roll.range = {-30, 30, 1};
        if (controls.readWith(sample) != R"(,"panArcsec":0,"tiltArcsec":-31680,"roll":-1,"zoom":104)" ||
            controls.readWith([&](const Controls::DriverAxis& axis) {
                return axis.axis == Axis::Zoom ? std::optional<LONG>{} : sample(axis);
            }) ||
            controls.readWith([&](const Controls::DriverAxis& axis) {
                return axis.axis == Axis::Zoom ? std::optional<LONG>{401} : sample(axis);
            })) return 1;
        MediaRuntime runtime;
        WicEncoder wic;
        if (!wic.init()) return 1;
        for (const auto width : {1280u, 720u, 1920u, 1080u}) {
            const auto height = width == 1280u ? 720u : width == 720u ? 1280u :
                                width == 1920u ? 1080u : 1920u;
            const auto n = static_cast<size_t>(width) * height;
            std::vector<uint8_t> pixels(n * 3u / 2u, 128);
            std::vector<uint8_t> jpeg;
            uint8_t grid[144]{};
            if (!wic.encodeNv12(pixels.data(), width, pixels.data() + n, width, width, height,
                                0, 0, width, height, 960, 0.8f, jpeg, grid) ||
                jpeg.empty() || jpeg.size() > 1048576u) return 1;
            for (const auto y : grid) if (y != 128u) return 1;
        }
        return writeLine("PASS webcam policy, commands, control readback and synthetic NV12 / WIC frames") ? 0 : 1;
    } catch (...) {
        return 1;
    }
}

}  // namespace pocket_use
