#include "win_audio.hpp"
#include "win_ble.hpp"
#include "win_common.hpp"
#include "win_mf_decoder.hpp"
#include "win_rtmp.hpp"
#include "win_saved_wifi.hpp"
#include "win_wic.hpp"
#include "win_webcam.hpp"
#include "win_wifi.hpp"

#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <deque>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace pocket_use {
namespace {

constexpr const char* kVersion = "0.1.0";

struct LaneTask {
    int64_t id = 0;
    std::function<bool()> fn;
};

class SerialLane {
public:
    explicit SerialLane(std::function<void(int64_t, bool)> reply) : reply_(std::move(reply)) {
        thread_ = std::thread(&SerialLane::loop, this);
    }
    ~SerialLane() { stop(); }

    bool enqueue(int64_t id, std::function<bool()> fn) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (done_ || queue_.size() >= 24u) return false;
        queue_.push_back(LaneTask{id, std::move(fn)});
        cv_.notify_one();
        return true;
    }

    std::vector<int64_t> drainPendingIds() {
        std::lock_guard<std::mutex> lk(mutex_);
        std::vector<int64_t> ids;
        ids.reserve(queue_.size());
        while (!queue_.empty()) {
            ids.push_back(queue_.front().id);
            queue_.pop_front();
        }
        return ids;
    }

    void stop() {
        {
            std::lock_guard<std::mutex> lk(mutex_);
            if (done_) return;
            done_ = true;
            queue_.clear();
            cv_.notify_all();
        }
        if (thread_.joinable()) thread_.join();
    }

private:
    void loop() {
        for (;;) {
            LaneTask task;
            {
                std::unique_lock<std::mutex> lk(mutex_);
                cv_.wait(lk, [this] { return done_ || !queue_.empty(); });
                if (done_) return;
                task = std::move(queue_.front());
                queue_.pop_front();
            }
            bool ok = false;
            try {
                ok = task.fn();
            } catch (...) {
                ok = false;
            }
            bool stillRunning = false;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                stillRunning = !done_;
            }
            if (stillRunning) reply_(task.id, ok);
        }
    }

    std::function<void(int64_t, bool)> reply_;
    std::mutex mutex_;
    std::condition_variable cv_;
    std::deque<LaneTask> queue_;
    bool done_ = false;
    std::thread thread_;
};

int runPrivateMediaV2(const std::string& local, const std::string& peerArg, const std::string& delayArg) {
    if (!isPipeStdio()) return 2;

    if (!parsePrivateIPv4(local)) return 2;
    const bool usb = peerArg == "usb_rndis";
    if (usb && (!allowedDirectPeer(local, "192.168.42.2", true) || delayArg != "-")) return 2;
    std::optional<std::string> expectedPeer;
    if (!usb && peerArg != "-") {
        if (!parsePrivateIPv4(peerArg) || peerArg == local) return 2;
        expectedPeer = peerArg;
    }
    std::optional<double> maxDelayMs;
    if (delayArg != "-") {
        char* end = nullptr;
        double d = std::strtod(delayArg.c_str(), &end);
        if (!end || *end != '\0' || !std::isfinite(d) || d <= 0.0 || d > 60000.0) return 2;
        maxDelayMs = d;
    }

    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 2;

    HANDLE hStdin = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE hStdout = GetStdHandle(STD_OUTPUT_HANDLE);

    try {
        WorkerOutput output(hStdout);

        auto sendReply = [&output](int64_t id, bool ok) {
            output.sendUrgent("{\"id\":" + std::to_string(id) + ",\"ok\":" + (ok ? "true}" : "false}"));
        };
        auto sendReplyValue = [&output](int64_t id, const std::string& jsonValue) {
            output.sendUrgent("{\"id\":" + std::to_string(id) + ",\"ok\":true,\"value\":" + jsonValue + "}");
        };
        auto emitUrgentEvent = [&output](const std::string& eventName, const std::string& jsonFields) {
            std::string line = "{\"event\":" + jsonQuote(eventName) + ",\"atMs\":" + jsonDouble(nowMs());
            if (!jsonFields.empty()) {
                line.push_back(',');
                line += jsonFields;
            }
            line.push_back('}');
            output.sendUrgent(line);
        };

        WindowsMedia media(
            local,
            expectedPeer,
            maxDelayMs,
            emitUrgentEvent,
            [&output](std::string line) { output.sendFrame(std::move(line)); },
            [&output](std::string line) { output.sendCamera(std::move(line)); },
            [&output]() { output.stopMedia(); });
        WindowsAudio audio(emitUrgentEvent);

        SerialLane mediaLane(sendReply);
        SerialLane audioLane(sendReply);
        SerialLane micLane(sendReply);

        int64_t latestId = 0;
        std::string lineBuf;
        std::string line;
        while (readStdinLineBounded(hStdin, lineBuf, line, 131072u)) {
            JsonValue msg;
            if (!parseJson(line, msg) || !msg.isObject()) break;
            const auto* idVal = msg.get("id");
            const auto* opVal = msg.get("op");
            int64_t id = 0;
            if (!idVal || !idVal->isExactInt(id) || id <= latestId || !opVal || !opVal->isString()) {
                break;
            }
            latestId = id;
            const std::string& op = opVal->strVal;

            const JsonValue emptyObj = []() {
                JsonValue v;
                v.type = JsonValue::Type::Object;
                return v;
            }();
            const JsonValue* args = msg.get("args");
            if (!args) args = &emptyObj;
            if (!args->isObject()) break;

            if (op == "clock") {
                sendReplyValue(id, jsonDouble(nowMs()));
                continue;
            }
            if (usb && (op.rfind("rtmp.", 0) == 0 || op == "sta.open" || op == "sta.close")) break;
            if (op == "ap.open") {
                const auto* value = args->get("peer");
                const bool legacyAp = !usb && args->objVal.empty();
                if (!legacyAp && (args->objVal.size() != 1u || !value || !value->isString())) break;
                const std::string peer = legacyAp ? "192.168.2.1" : value->strVal;
                if (!allowedDirectPeer(local, peer, usb) || expectedPeer.has_value()) break;
                if (!mediaLane.enqueue(id, [&media, peer, usb]() { return media.openDirect(peer, usb); })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "ap.close") {
                if (!args->objVal.empty()) break;
                if (!mediaLane.enqueue(id, [&media]() { media.closeSta(); return true; })) sendReply(id, false);
                continue;
            }
            if (op == "rtmp.peer" && args->objVal.empty()) {
                auto peer = media.publishedPeer();
                if (peer.has_value()) {
                    sendReplyValue(id, jsonQuote(*peer));
                } else {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "audio.stop") {
                for (int64_t staleId : audioLane.drainPendingIds()) {
                    sendReply(staleId, false);
                }
                audio.stop(false);
                sendReply(id, true);
                continue;
            }
            if (op == "audio.begin") {
                const auto* uid = args->get("id");
                const auto* rateVal = args->get("rate");
                int64_t rate = 0;
                bool ok = uid && uid->isString() && rateVal && rateVal->isExactInt(rate) &&
                          audio.begin(uid->strVal, rate);
                sendReply(id, ok);
                continue;
            }
            if (op == "audio.chunk") {
                const auto* uid = args->get("id");
                const auto* bytesVal = args->get("bytes");
                if (!uid || !uid->isString() || !bytesVal || !bytesVal->isString()) {
                    sendReply(id, false);
                    continue;
                }
                std::string utteranceId = uid->strVal;
                std::string b64 = bytesVal->strVal;
                if (!audioLane.enqueue(id, [&audio, utteranceId = std::move(utteranceId), b64 = std::move(b64)]() {
                    std::vector<uint8_t> pcm;
                    if (!b64Decode(b64, pcm, 65536u)) return false;
                    return audio.chunk(utteranceId, pcm);
                })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "audio.end") {
                const auto* uid = args->get("id");
                if (!uid || !uid->isString()) {
                    sendReply(id, false);
                    continue;
                }
                std::string utteranceId = uid->strVal;
                if (!audioLane.enqueue(id, [&audio, utteranceId = std::move(utteranceId)]() {
                    return audio.end(utteranceId);
                })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "mic.open") {
                if (!micLane.enqueue(id, [&audio]() { return audio.openMic(); })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "mic.close") {
                if (!micLane.enqueue(id, [&audio]() { audio.stop(true); return true; })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "rtmp.listen") {
                const auto* addrVal = args->get("localAddress");
                const auto* portVal = args->get("port");
                const auto* appVal = args->get("app");
                const auto* keyVal = args->get("streamKey");
                int64_t port = 0;
                if (args->objVal.size() != 4u ||
                    !addrVal || !addrVal->isString() || addrVal->strVal != media.localAddress() ||
                    !portVal || !portVal->isExactInt(port) || port != 1935 ||
                    !appVal || !appVal->isString() || appVal->strVal != "live" ||
                    !keyVal || !keyVal->isString() || keyVal->strVal != "pocket") {
                    break;
                }
                if (!mediaLane.enqueue(id, [&media]() { return media.listen(); })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "rtmp.stop") {
                if (!mediaLane.enqueue(id, [&media]() { media.close(); return true; })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "sta.open") {
                std::optional<std::string> confirmed;
                if (!args->objVal.empty()) {
                    const auto* peerVal = args->get("peer");
                    if (args->objVal.size() != 1u || !peerVal || !peerVal->isString()) break;
                    confirmed = peerVal->strVal;
                }
                if (!mediaLane.enqueue(id, [&media, confirmed = std::move(confirmed)]() {
                    return media.openSta(confirmed);
                })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "sta.close") {
                if (!mediaLane.enqueue(id, [&media]() { media.closeSta(); return true; })) {
                    sendReply(id, false);
                }
                continue;
            }
            if (op == "sta.send") {
                const auto* bytesVal = args->get("bytes");
                if (args->objVal.size() != 1u || !bytesVal || !bytesVal->isString()) {
                    sendReply(id, false);
                    continue;
                }
                std::string b64 = bytesVal->strVal;
                if (!mediaLane.enqueue(id, [&media, b64 = std::move(b64)]() {
                    std::vector<uint8_t> dgram;
                    if (!b64Decode(b64, dgram, 16383u)) return false;
                    return media.sendSta(dgram);
                })) {
                    sendReply(id, false);
                }
                continue;
            }

            // Unknown command terminates the lease cleanly.
            break;
        }

        mediaLane.stop();
        audioLane.stop();
        micLane.stop();
        media.close();
        audio.close();
        output.stopMedia();
    } catch (...) {
        WSACleanup();
        return 2;
    }

    WSACleanup();
    return 0;
}

int runSelfTestFlv() {
    if (!isPipeStdio()) return 2;
    std::vector<uint8_t> flv;
    if (!readStdinAllBounded(flv, 16u * 1024u * 1024u)) return 2;
    if (flv.size() < 13u || flv[0] != 'F' || flv[1] != 'L' || flv[2] != 'V') return 2;

    const uint32_t dataOffset = (static_cast<uint32_t>(flv[5]) << 24) |
                                (static_cast<uint32_t>(flv[6]) << 16) |
                                (static_cast<uint32_t>(flv[7]) << 8) |
                                static_cast<uint32_t>(flv[8]);
    size_t off = static_cast<size_t>(dataOffset) + 4u;
    if (off > flv.size()) return 2;

    HANDLE hStdout = GetStdHandle(STD_OUTPUT_HANDLE);
    std::mutex outMu;
    auto emitLine = [&](const std::string& line) {
        std::lock_guard<std::mutex> lk(outMu);
        std::string buf = line;
        buf.push_back('\n');
        writeAllHandle(hStdout, buf.data(), buf.size());
    };

    NativeMediaDecoder decoder(
        200.0,
        [&](std::string line) { emitLine(line); },
        [&](std::string line) { emitLine(line); },
        [&](std::string fields) {
            emitLine("{\"event\":\"lifecycle\",\"atMs\":" + jsonDouble(nowMs()) + "," + fields + "}");
        });

    while (off + 11u <= flv.size()) {
        const uint8_t kind = flv[off];
        const size_t bodySize = (static_cast<size_t>(flv[off + 1u]) << 16) |
                                (static_cast<size_t>(flv[off + 2u]) << 8) |
                                static_cast<size_t>(flv[off + 3u]);
        const uint32_t stamp = (static_cast<uint32_t>(flv[off + 4u]) << 16) |
                               (static_cast<uint32_t>(flv[off + 5u]) << 8) |
                               static_cast<uint32_t>(flv[off + 6u]) |
                               (static_cast<uint32_t>(flv[off + 7u]) << 24);
        const size_t bodyStart = off + 11u;
        if (bodyStart + bodySize + 4u > flv.size()) break;
        if (kind == 8u || kind == 9u) {
            std::vector<uint8_t> body(flv.begin() + static_cast<ptrdiff_t>(bodyStart),
                                      flv.begin() + static_cast<ptrdiff_t>(bodyStart + bodySize));
            if (!decoder.feed(kind, stamp, std::move(body), nowMs())) {
                decoder.close();
                return 1;
            }
        }
        off = bodyStart + bodySize + 4u;
    }

    decoder.drain();
    return decoder.hasFailed() ? 1 : 0;
}

}  // namespace
}  // namespace pocket_use

int main(int argc, char** argv) {
    if (argc < 2) return 2;
    const std::string mode = argv[1];

    if (mode == "--version" && argc == 2) {
        const std::string line = std::string("pocket-use-win ") + pocket_use::kVersion + "\n";
        pocket_use::writeAllHandle(GetStdHandle(STD_OUTPUT_HANDLE), line.data(), line.size());
        return 0;
    }
    if (mode == "--select-camera" && argc == 2) {
        return pocket_use::runSelectCamera();
    }
    if (mode == "--private-ble" && argc == 3) {
        return pocket_use::runPrivateBle(argv[2]);
    }
    if (mode == "--wifi-networks" && argc == 2) {
        return pocket_use::runWifiNetworks();
    }
    if (mode == "--private-saved-wifi" && argc == 2) {
        return pocket_use::runPrivateSavedWifi();
    }
    if (mode == "--pocket-use-photo" && argc == 2) {
        return pocket_use::runCropCli("0", "0", "1", "1", true);
    }
    if (mode == "--pocket-use-webcam-v1" && argc == 5) {
        return pocket_use::runWebcam(argv[2], argv[3], argv[4]);
    }
    if (mode == "--crop" && argc == 6) {
        return pocket_use::runCropCli(argv[2], argv[3], argv[4], argv[5]);
    }
    if (mode == "--private-media-v2" && argc == 5) {
        return pocket_use::runPrivateMediaV2(argv[2], argv[3], argv[4]);
    }
    if (mode == "--self-test-flv" && argc == 2) {
        return pocket_use::runSelfTestFlv();
    }
    if (mode == "--self-test-webcam" && argc == 2) {
        return pocket_use::runWebcamSelfTest();
    }
    return 2;
}
