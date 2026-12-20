#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <winsock2.h>
#include <ws2tcpip.h>
#include <mswsock.h>
#include <windows.h>
#include <unknwn.h>

#include <condition_variable>
#include <cstdint>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace openpocket {

// Minimal COM smart pointer with zero WRL header overhead.
template <typename T>
class ComPtr {
public:
    ComPtr() noexcept = default;
    ComPtr(std::nullptr_t) noexcept {}
    ~ComPtr() { reset(); }

    ComPtr(const ComPtr& other) noexcept : ptr_(other.ptr_) {
        if (ptr_) ptr_->AddRef();
    }
    ComPtr& operator=(const ComPtr& other) noexcept {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            if (ptr_) ptr_->AddRef();
        }
        return *this;
    }
    ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) {
        other.ptr_ = nullptr;
    }
    ComPtr& operator=(ComPtr&& other) noexcept {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            other.ptr_ = nullptr;
        }
        return *this;
    }

    void reset() noexcept {
        if (ptr_) {
            ptr_->Release();
            ptr_ = nullptr;
        }
    }

    T* get() const noexcept { return ptr_; }
    T* operator->() const noexcept { return ptr_; }
    explicit operator bool() const noexcept { return ptr_ != nullptr; }

    T** put() noexcept {
        reset();
        return &ptr_;
    }
    void** putVoid() noexcept {
        reset();
        return reinterpret_cast<void**>(&ptr_);
    }

    template <typename U>
    HRESULT as(ComPtr<U>& out) const noexcept {
        if (!ptr_) return E_POINTER;
        return ptr_->QueryInterface(__uuidof(U), out.putVoid());
    }

private:
    T* ptr_ = nullptr;
};

// Monotonic QPC milliseconds sharing the exact unshifted origin across BLE & media workers.
double nowMs();

// Verify both stdin and stdout are inherited pipes.
bool isPipeStdio();

// Binary pipe I/O helpers on Win32 handles (never perform CR/LF translation).
bool writeAllHandle(HANDLE h, const void* data, size_t len);
bool readStdinAllBounded(std::vector<uint8_t>& out, size_t maxBytes);
bool readStdinLineBounded(HANDLE hStdin, std::string& buffer, std::string& outLine, size_t maxBytes);

// Strict canonical RFC 1918 IPv4 validator (10/8, 172.16/12, 192.168/16).
bool parsePrivateIPv4(std::string_view text, uint32_t* outAddrNetOrder = nullptr);

// Strict RFC 4648 Base64 codec.
std::string b64Encode(const uint8_t* data, size_t len);
inline std::string b64Encode(const std::vector<uint8_t>& data) {
    return b64Encode(data.data(), data.size());
}
bool b64Decode(std::string_view text, std::vector<uint8_t>& out, size_t maxDecodedBytes);

// UTF-8 / UTF-16 helpers and SSID validation matching win_wifi.py & wifi-networks.ts.
bool isValidUtf8(std::string_view s);
std::string wideToUtf8(std::wstring_view ws);
bool utf8ToWide(std::string_view s, std::wstring& out);
bool isValidWifiSsid(std::string_view ssid);

// ASCII-safe JSON string literal escaping (matches Python ensure_ascii=True).
std::string jsonQuote(std::string_view utf8);
std::string jsonDouble(double value);

// Minimal strict JSON DOM & parser (supports duplicate-key rejection).
struct JsonValue {
    enum class Type { Null, Bool, Number, String, Array, Object };

    Type type = Type::Null;
    bool boolVal = false;
    double numVal = 0.0;
    bool isIntLiteral = false;
    int64_t intVal = 0;
    std::string strVal;
    std::vector<JsonValue> arrVal;
    std::map<std::string, JsonValue> objVal;

    bool isNull() const { return type == Type::Null; }
    bool isBool() const { return type == Type::Bool; }
    bool isNumber() const { return type == Type::Number; }
    bool isString() const { return type == Type::String; }
    bool isArray() const { return type == Type::Array; }
    bool isObject() const { return type == Type::Object; }

    bool isExactInt(int64_t& out) const;
    const JsonValue* get(const std::string& key) const;
};

bool parseJson(std::string_view input, JsonValue& out, bool rejectDuplicateKeys = false);

// Priority output pipe matching bridges/windows/worker.py WorkerOutput.
// Urgent messages (RPC replies, datagrams, mic, lifecycle, playback) bypass queued
// preview frames synchronously; camera PCM is bounded (max 8); only latest JPEG frame is kept.
class WorkerOutput {
public:
    explicit WorkerOutput(HANDLE hStdout);
    ~WorkerOutput();

    WorkerOutput(const WorkerOutput&) = delete;
    WorkerOutput& operator=(const WorkerOutput&) = delete;

    // Send an urgent line synchronously (blocks until written).
    bool sendUrgent(const std::string& jsonLine);

    // Enqueue a camera PCM event (blocks up to backpressure limit of 8).
    bool sendCamera(std::string jsonLine);

    // Replace the single pending preview JPEG frame slot (never blocks).
    bool sendFrame(std::string jsonLine);

    // Immediately drop queued media and stop the drain thread (called on lease close).
    void stopMedia();

    bool hasFailed() const;

private:
    bool writeLineLocked(const std::string& line);
    void drainLoop();

    HANDLE hStdout_;
    std::mutex serialMutex_;
    mutable std::mutex cvMutex_;
    std::condition_variable cv_;
    int urgent_ = 0;
    std::deque<std::string> camera_;
    std::optional<std::string> frame_;
    bool stopped_ = false;
    bool failed_ = false;
    std::thread writer_;
};

}  // namespace openpocket
