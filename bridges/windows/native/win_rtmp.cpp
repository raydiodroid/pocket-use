#include "win_rtmp.hpp"

#include <bcrypt.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <map>
#include <stdexcept>
#include <unordered_map>

namespace openpocket {
namespace {

constexpr size_t kMaxMessage = 4u * 1024u * 1024u;
constexpr size_t kMaxBuffered = 8u * 1024u * 1024u;
constexpr size_t kMaxChannels = 32u;
constexpr uint32_t kMaxChunk = 64u * 1024u;
constexpr uint32_t kAckWindow = 256u * 1024u;
constexpr double kIdleTimeoutMs = 12000.0;
constexpr double kNegotiateTimeoutMs = 15000.0;

struct ProtocolError : std::runtime_error {
    explicit ProtocolError(const char* msg) : std::runtime_error(msg) {}
};

struct PeerEof : std::runtime_error {
    PeerEof() : std::runtime_error("EOF") {}
};

void appendU16BE(std::vector<uint8_t>& out, uint16_t v) {
    out.push_back(static_cast<uint8_t>(v >> 8));
    out.push_back(static_cast<uint8_t>(v & 0xFFu));
}

void appendU24BE(std::vector<uint8_t>& out, uint32_t v) {
    out.push_back(static_cast<uint8_t>((v >> 16) & 0xFFu));
    out.push_back(static_cast<uint8_t>((v >> 8) & 0xFFu));
    out.push_back(static_cast<uint8_t>(v & 0xFFu));
}

void appendU32BE(std::vector<uint8_t>& out, uint32_t v) {
    out.push_back(static_cast<uint8_t>((v >> 24) & 0xFFu));
    out.push_back(static_cast<uint8_t>((v >> 16) & 0xFFu));
    out.push_back(static_cast<uint8_t>((v >> 8) & 0xFFu));
    out.push_back(static_cast<uint8_t>(v & 0xFFu));
}

void appendU32LE(std::vector<uint8_t>& out, uint32_t v) {
    out.push_back(static_cast<uint8_t>(v & 0xFFu));
    out.push_back(static_cast<uint8_t>((v >> 8) & 0xFFu));
    out.push_back(static_cast<uint8_t>((v >> 16) & 0xFFu));
    out.push_back(static_cast<uint8_t>((v >> 24) & 0xFFu));
}

uint16_t readU16BE(const uint8_t* p) {
    return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8) | p[1]);
}

uint32_t readU24BE(const uint8_t* p) {
    return (static_cast<uint32_t>(p[0]) << 16) |
           (static_cast<uint32_t>(p[1]) << 8) |
           static_cast<uint32_t>(p[2]);
}

uint32_t readU32BE(const uint8_t* p) {
    return (static_cast<uint32_t>(p[0]) << 24) |
           (static_cast<uint32_t>(p[1]) << 16) |
           (static_cast<uint32_t>(p[2]) << 8) |
           static_cast<uint32_t>(p[3]);
}

uint32_t readU32LE(const uint8_t* p) {
    return static_cast<uint32_t>(p[0]) |
           (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

std::string socketAddrIPv4(const sockaddr_in& addr) {
    char buf[INET_ADDRSTRLEN]{};
    if (!InetNtopA(AF_INET, const_cast<in_addr*>(&addr.sin_addr), buf, sizeof(buf))) return {};
    return std::string(buf);
}

std::string getPeerIPv4(SOCKET s) {
    sockaddr_in addr{};
    int len = sizeof(addr);
    if (getpeername(s, reinterpret_cast<sockaddr*>(&addr), &len) != 0 || addr.sin_family != AF_INET) return {};
    return socketAddrIPv4(addr);
}

std::string getLocalIPv4(SOCKET s) {
    sockaddr_in addr{};
    int len = sizeof(addr);
    if (getsockname(s, reinterpret_cast<sockaddr*>(&addr), &len) != 0 || addr.sin_family != AF_INET) return {};
    return socketAddrIPv4(addr);
}

// Minimal AMF0 value model for bounded RTMP command metadata.
struct AmfVal {
    enum class Kind { Null, Bool, Number, String, Object, Array };
    Kind kind = Kind::Null;
    bool b = false;
    double num = 0.0;
    std::string str;
    std::vector<std::pair<std::string, AmfVal>> obj;
    std::vector<AmfVal> arr;

    static AmfVal makeNull() { return AmfVal{}; }
    static AmfVal makeNumber(double v) { AmfVal a; a.kind = Kind::Number; a.num = v; return a; }
    static AmfVal makeString(std::string s) { AmfVal a; a.kind = Kind::String; a.str = std::move(s); return a; }
    static AmfVal makeObject(std::vector<std::pair<std::string, AmfVal>> entries) {
        AmfVal a;
        a.kind = Kind::Object;
        a.obj = std::move(entries);
        return a;
    }

    const AmfVal* findProp(std::string_view key) const {
        if (kind != Kind::Object) return nullptr;
        for (const auto& [k, v] : obj) {
            if (k == key) return &v;
        }
        return nullptr;
    }
};

void amfEncode(const AmfVal& val, std::vector<uint8_t>& out) {
    switch (val.kind) {
        case AmfVal::Kind::Null:
            out.push_back(0x05u);
            break;
        case AmfVal::Kind::Bool:
            out.push_back(0x01u);
            out.push_back(val.b ? 1u : 0u);
            break;
        case AmfVal::Kind::Number: {
            out.push_back(0x00u);
            uint64_t bits = 0;
            static_assert(sizeof(double) == sizeof(uint64_t));
            std::memcpy(&bits, &val.num, sizeof(bits));
            for (int shift = 56; shift >= 0; shift -= 8) {
                out.push_back(static_cast<uint8_t>((bits >> shift) & 0xFFu));
            }
            break;
        }
        case AmfVal::Kind::String:
            out.push_back(0x02u);
            appendU16BE(out, static_cast<uint16_t>(val.str.size()));
            out.insert(out.end(), val.str.begin(), val.str.end());
            break;
        case AmfVal::Kind::Object:
            out.push_back(0x03u);
            for (const auto& [k, v] : val.obj) {
                appendU16BE(out, static_cast<uint16_t>(k.size()));
                out.insert(out.end(), k.begin(), k.end());
                amfEncode(v, out);
            }
            out.push_back(0x00u);
            out.push_back(0x00u);
            out.push_back(0x09u);
            break;
        default:
            throw ProtocolError("unsupported server AMF value");
    }
}

std::vector<AmfVal> amfDecodeAll(const std::vector<uint8_t>& data) {
    if (data.size() > 32768u) throw ProtocolError("command too large");
    size_t pos = 0;
    int count = 0;

    auto readBytes = [&](size_t n) -> const uint8_t* {
        if (pos + n > data.size()) throw ProtocolError("truncated AMF");
        const uint8_t* p = data.data() + pos;
        pos += n;
        return p;
    };
    auto readText = [&](size_t n) -> std::string {
        const uint8_t* p = readBytes(n);
        std::string s(reinterpret_cast<const char*>(p), n);
        if (!isValidUtf8(s)) throw ProtocolError("invalid AMF string");
        return s;
    };

    std::function<AmfVal(int)> readVal = [&](int depth) -> AmfVal {
        if (++count > 512 || depth > 8) throw ProtocolError("AMF nesting or element limit");
        const uint8_t tag = readBytes(1)[0];
        if (tag == 0u) {
            const uint8_t* p = readBytes(8);
            uint64_t bits = 0;
            for (int i = 0; i < 8; ++i) bits = (bits << 8) | p[i];
            double d = 0.0;
            std::memcpy(&d, &bits, sizeof(d));
            return AmfVal::makeNumber(d);
        }
        if (tag == 1u) {
            AmfVal a;
            a.kind = AmfVal::Kind::Bool;
            a.b = readBytes(1)[0] != 0;
            return a;
        }
        if (tag == 5u || tag == 6u) {
            return AmfVal::makeNull();
        }
        if (tag == 2u || tag == 12u) {
            size_t len = (tag == 2u) ? readU16BE(readBytes(2)) : readU32BE(readBytes(4));
            return AmfVal::makeString(readText(len));
        }
        if (tag == 3u || tag == 8u) {
            if (tag == 8u) (void)readBytes(4);  // ECMA array hint count
            AmfVal a;
            a.kind = AmfVal::Kind::Object;
            for (;;) {
                const uint16_t klen = readU16BE(readBytes(2));
                if (klen == 0u) {
                    if (readBytes(1)[0] != 0x09u) throw ProtocolError("invalid AMF object end");
                    return a;
                }
                std::string key = readText(klen);
                if (a.findProp(key) != nullptr) throw ProtocolError("duplicate AMF property");
                a.obj.emplace_back(std::move(key), readVal(depth + 1));
            }
        }
        if (tag == 10u) {
            const uint32_t n = readU32BE(readBytes(4));
            if (n > 512u) throw ProtocolError("AMF array limit");
            AmfVal a;
            a.kind = AmfVal::Kind::Array;
            a.arr.reserve(n);
            for (uint32_t i = 0; i < n; ++i) a.arr.push_back(readVal(depth + 1));
            return a;
        }
        throw ProtocolError("unsupported AMF command value");
    };

    std::vector<AmfVal> fields;
    while (pos < data.size()) fields.push_back(readVal(0));
    return fields;
}

std::vector<uint8_t> buildRtmpMessage(uint8_t kind,
                                      const std::vector<uint8_t>& body,
                                      uint32_t streamId,
                                      uint8_t channel,
                                      uint32_t chunkSize) {
    std::vector<uint8_t> out;
    out.reserve(body.size() + 12u + (body.size() / std::max<uint32_t>(1u, chunkSize)) + 4u);
    out.push_back(channel);
    out.push_back(0);
    out.push_back(0);
    out.push_back(0);
    appendU24BE(out, static_cast<uint32_t>(body.size()));
    out.push_back(kind);
    appendU32LE(out, streamId);

    size_t offset = 0;
    while (offset < body.size()) {
        if (offset > 0) out.push_back(static_cast<uint8_t>(0xC0u | channel));
        size_t take = std::min<size_t>(chunkSize, body.size() - offset);
        out.insert(out.end(), body.begin() + static_cast<ptrdiff_t>(offset),
                   body.begin() + static_cast<ptrdiff_t>(offset + take));
        offset += take;
    }
    return out;
}

}  // namespace

class WindowsMedia::BufferedPeer {
public:
    explicit BufferedPeer(SOCKET sock) : sock_(sock) {}

    void markClosed() { closed_.store(true); }

    double receivedMs() const { return receivedMs_; }

    // Returns >0 bytes, 0 on clean EOF/close, or -1 on socket timeout.
    int recvSome(uint8_t* dst, size_t maxLen) {
        if (closed_.load() || maxLen == 0) return 0;
        if (pos_ < len_) {
            size_t take = std::min(maxLen, len_ - pos_);
            std::memcpy(dst, buf_.data() + pos_, take);
            pos_ += take;
            return static_cast<int>(take);
        }
        buf_.resize(65536u);
        int got = ::recv(sock_, reinterpret_cast<char*>(buf_.data()), static_cast<int>(buf_.size()), 0);
        if (got == SOCKET_ERROR) {
            int err = WSAGetLastError();
            if (err == WSAETIMEDOUT) return -1;
            return 0;
        }
        if (got == 0) return 0;
        pos_ = 0;
        len_ = static_cast<size_t>(got);
        receivedMs_ = nowMs();
        size_t take = std::min(maxLen, len_);
        std::memcpy(dst, buf_.data(), take);
        pos_ = take;
        return static_cast<int>(take);
    }

    void sendAll(const uint8_t* data, size_t len) {
        size_t sent = 0;
        while (sent < len) {
            int n = ::send(sock_, reinterpret_cast<const char*>(data + sent),
                           static_cast<int>(std::min<size_t>(len - sent, 65536u)), 0);
            if (n == SOCKET_ERROR || n == 0) throw ProtocolError("socket send failed");
            sent += static_cast<size_t>(n);
        }
    }

private:
    SOCKET sock_;
    std::atomic<bool> closed_{false};
    std::vector<uint8_t> buf_;
    size_t pos_ = 0;
    size_t len_ = 0;
    double receivedMs_ = 0.0;
};

class WindowsMedia::RtmpPublisher {
public:
    using StartDecoderFn = std::function<std::unique_ptr<NativeMediaDecoder>()>;

    RtmpPublisher(std::shared_ptr<BufferedPeer> peer, StartDecoderFn startDecoder)
        : peer_(std::move(peer)), startDecoder_(std::move(startDecoder)) {
        negotiationDeadlineMs_ = nowMs() + kNegotiateTimeoutMs;
    }

    bool isPublished() const { return published_.load(); }
    bool isDone() const { return done_.load(); }

    void run() {
        try {
            handshake();
            while (!done_.load()) {
                const uint64_t before = received_;
                std::optional<ChunkMsg> msg;
                try {
                    msg = nextChunk();
                } catch (const PeerEof&) {
                    if (published_.load() && before == received_ && buffered_ == 0u) {
                        break;
                    }
                    throw;
                }
                if (msg.has_value()) {
                    handleMessage(*msg);
                }
            }
        } catch (...) {
            if (decoder_) decoder_->close();
            decoder_.reset();
            done_.store(true);
            throw;
        }
        if (decoder_) {
            decoder_->close();
            decoder_.reset();
        }
        done_.store(true);
    }

private:
    struct ChunkStream {
        uint32_t timestamp = 0;
        uint32_t delta = 0;
        uint32_t length = 0;
        uint8_t kind = 0;
        uint32_t streamId = 0;
        bool extended = false;
        std::vector<uint8_t> body;
        bool partial = false;
        double startedMs = 0.0;
        double receivedMs = 0.0;
    };

    struct ChunkMsg {
        uint8_t kind = 0;
        uint32_t streamId = 0;
        uint32_t timestamp = 0;
        double receivedMs = 0.0;
        std::vector<uint8_t> body;
    };

    void readExact(uint8_t* dst, size_t n) {
        size_t got = 0;
        const double deadline = nowMs() + kIdleTimeoutMs;
        bool pinged = false;
        while (got < n) {
            const double now = nowMs();
            if (now >= deadline || (!published_.load() && now >= negotiationDeadlineMs_)) {
                throw ProtocolError("publisher timed out");
            }
            int r = peer_->recvSome(dst + got, n - got);
            if (r == -1) {
                if (handshaken_ && !pinged) {
                    std::vector<uint8_t> ping;
                    appendU16BE(ping, 6u);
                    appendU32BE(ping, static_cast<uint32_t>(static_cast<uint64_t>(now)));
                    sendControl(4u, ping);
                    pinged = true;
                }
                continue;
            }
            if (r == 0) throw PeerEof();
            got += static_cast<size_t>(r);
            received_ += static_cast<uint64_t>(r);
            if (handshaken_ && (received_ - acked_) >= window_) {
                std::vector<uint8_t> ack;
                appendU32BE(ack, static_cast<uint32_t>(received_ & 0xFFFFFFFFULL));
                sendControl(3u, ack);
                acked_ = received_;
            }
        }
    }

    uint8_t readByte() {
        uint8_t b = 0;
        readExact(&b, 1u);
        return b;
    }

    void sendControl(uint8_t kind, const std::vector<uint8_t>& body) {
        auto wire = buildRtmpMessage(kind, body, 0u, 2u, txSize_);
        peer_->sendAll(wire.data(), wire.size());
    }

    void sendCommand(const std::vector<AmfVal>& args, uint32_t streamId = 0u) {
        std::vector<uint8_t> body;
        for (const auto& v : args) amfEncode(v, body);
        auto wire = buildRtmpMessage(20u, body, streamId, 3u, txSize_);
        peer_->sendAll(wire.data(), wire.size());
    }

    void handshake() {
        if (readByte() != 0x03u) throw ProtocolError("RTMP v3 required");
        std::vector<uint8_t> c1(1536u);
        readExact(c1.data(), c1.size());

        std::vector<uint8_t> s1(1536u, 0);
        const uint32_t clk = static_cast<uint32_t>(static_cast<uint64_t>(nowMs()));
        s1[0] = static_cast<uint8_t>((clk >> 24) & 0xFFu);
        s1[1] = static_cast<uint8_t>((clk >> 16) & 0xFFu);
        s1[2] = static_cast<uint8_t>((clk >> 8) & 0xFFu);
        s1[3] = static_cast<uint8_t>(clk & 0xFFu);
        if (BCryptGenRandom(nullptr, s1.data() + 8u, 1528u, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
            throw ProtocolError("random generation failed");
        }

        std::vector<uint8_t> resp;
        resp.reserve(1u + 1536u + 1536u);
        resp.push_back(0x03u);
        resp.insert(resp.end(), s1.begin(), s1.end());
        resp.insert(resp.end(), c1.begin(), c1.begin() + 4);
        appendU32BE(resp, clk);
        resp.insert(resp.end(), c1.begin() + 8, c1.end());
        peer_->sendAll(resp.data(), resp.size());

        std::vector<uint8_t> c2(1536u);
        readExact(c2.data(), c2.size());
        if (std::memcmp(c2.data(), s1.data(), 4u) != 0 ||
            std::memcmp(c2.data() + 8u, s1.data() + 8u, 1528u) != 0) {
            throw ProtocolError("RTMP simple handshake mismatch");
        }
        handshaken_ = true;
    }

    std::optional<ChunkMsg> nextChunk() {
        const uint8_t first = readByte();
        const double firstMs = peer_->receivedMs();
        const uint8_t fmt = static_cast<uint8_t>(first >> 6);
        uint32_t channel = first & 63u;
        if (channel == 0u) {
            channel = 64u + readByte();
        } else if (channel == 1u) {
            uint8_t b[2]{};
            readExact(b, 2u);
            channel = 64u + static_cast<uint32_t>(b[0]) + (static_cast<uint32_t>(b[1]) << 8);
        }

        auto it = channels_.find(channel);
        const bool hasPrev = (it != channels_.end());
        if (fmt != 0u && !hasPrev) throw ProtocolError("compressed first chunk");
        if (hasPrev && it->second.partial && fmt != 3u) throw ProtocolError("unfinished message replaced");

        ChunkStream* state = nullptr;
        if (fmt != 3u) {
            uint8_t stampBytes[3]{};
            readExact(stampBytes, 3u);
            uint32_t stamp = readU24BE(stampBytes);
            uint32_t length = 0;
            uint8_t kind = 0;
            uint32_t stream = 0;
            if (fmt < 2u) {
                uint8_t lh[4]{};
                readExact(lh, 4u);
                length = readU24BE(lh);
                kind = lh[3];
            } else {
                length = it->second.length;
                kind = it->second.kind;
            }
            if (fmt == 0u) {
                uint8_t sb[4]{};
                readExact(sb, 4u);
                stream = readU32LE(sb);
            } else {
                stream = it->second.streamId;
            }
            const bool extended = (stamp == 0xFFFFFFu);
            if (extended) {
                uint8_t eb[4]{};
                readExact(eb, 4u);
                stamp = readU32BE(eb);
            }
            const uint32_t timestamp = (fmt == 0u) ? stamp : (it->second.timestamp + stamp);
            if (length > kMaxMessage || (!hasPrev && channels_.size() >= kMaxChannels)) {
                throw ProtocolError("RTMP message or channel limit");
            }
            ChunkStream next;
            next.timestamp = timestamp;
            next.delta = stamp;
            next.length = length;
            next.kind = kind;
            next.streamId = stream;
            next.extended = extended;
            next.body.reserve(std::min<uint32_t>(length, 65536u));
            channels_[channel] = std::move(next);
            state = &channels_[channel];
        } else {
            state = &it->second;
            if (state->extended) {
                uint8_t eb[4]{};
                readExact(eb, 4u);
            }
            if (!state->partial) {
                state->timestamp += state->delta;
            }
        }

        if (!state->partial) {
            state->startedMs = nowMs();
            state->receivedMs = firstMs;
        } else if (nowMs() - state->startedMs > kIdleTimeoutMs) {
            throw ProtocolError("partial message timeout");
        }

        const size_t remain = state->length - state->body.size();
        const size_t take = std::min<size_t>(rxChunkSize_, remain);
        if (buffered_ + take > kMaxBuffered) throw ProtocolError("RTMP buffer limit");

        const size_t oldSize = state->body.size();
        state->body.resize(oldSize + take);
        if (take > 0) readExact(state->body.data() + oldSize, take);
        buffered_ += take;

        state->partial = (state->body.size() != state->length);
        if (state->partial) return std::nullopt;

        ChunkMsg doneMsg;
        doneMsg.kind = state->kind;
        doneMsg.streamId = state->streamId;
        doneMsg.timestamp = state->timestamp;
        doneMsg.receivedMs = state->receivedMs;
        doneMsg.body = std::move(state->body);
        state->body.clear();
        buffered_ -= doneMsg.body.size();
        return doneMsg;
    }

    void handleCommands(uint32_t streamId, const std::vector<uint8_t>& data) {
        auto args = amfDecodeAll(data);
        if (args.size() < 3u || args[0].kind != AmfVal::Kind::String ||
            args[1].kind != AmfVal::Kind::Number || !std::isfinite(args[1].num)) {
            throw ProtocolError("malformed command");
        }
        const std::string& cmd = args[0].str;
        const double tid = args[1].num;

        if (cmd == "connect") {
            const auto* app = args[2].findProp("app");
            if (connected_ || streamId != 0u || !app || app->kind != AmfVal::Kind::String || app->str != "live") {
                throw ProtocolError("expected the live application");
            }
            std::vector<uint8_t> win;
            appendU32BE(win, kAckWindow);
            sendControl(5u, win);
            win.push_back(2u);
            sendControl(6u, win);
            std::vector<uint8_t> cs;
            appendU32BE(cs, 4096u);
            sendControl(1u, cs);
            txSize_ = 4096u;
            sendCommand({
                AmfVal::makeString("_result"),
                AmfVal::makeNumber(tid),
                AmfVal::makeObject({
                    {"fmsVer", AmfVal::makeString("FMS/3,5,7,7009")},
                    {"capabilities", AmfVal::makeNumber(31.0)},
                }),
                AmfVal::makeObject({
                    {"level", AmfVal::makeString("status")},
                    {"code", AmfVal::makeString("NetConnection.Connect.Success")},
                    {"description", AmfVal::makeString("Connected")},
                    {"objectEncoding", AmfVal::makeNumber(0.0)},
                }),
            });
            connected_ = true;
            return;
        }
        if (!connected_) throw ProtocolError("connect required");

        if ((cmd == "releaseStream" || cmd == "FCPublish" || cmd == "getStreamLength") && streamId == 0u) {
            sendCommand({
                AmfVal::makeString("_result"),
                AmfVal::makeNumber(tid),
                AmfVal::makeNull(),
                cmd == "getStreamLength" ? AmfVal::makeNumber(0.0) : AmfVal::makeNull(),
            });
        } else if (cmd == "createStream" && streamId == 0u && !created_) {
            sendCommand({
                AmfVal::makeString("_result"),
                AmfVal::makeNumber(tid),
                AmfVal::makeNull(),
                AmfVal::makeNumber(1.0),
            });
            created_ = true;
        } else if (cmd == "publish") {
            if (published_.load() || !created_ || streamId != 1u || args.size() < 4u ||
                args[3].kind != AmfVal::Kind::String || args[3].str != "pocket" ||
                (args.size() > 4u && (args[4].kind != AmfVal::Kind::String || args[4].str != "live"))) {
                throw ProtocolError("expected one live/pocket publisher");
            }
            decoder_ = startDecoder_();
            std::vector<uint8_t> begin;
            appendU16BE(begin, 0u);
            appendU32BE(begin, 1u);
            sendControl(4u, begin);
            sendCommand({
                AmfVal::makeString("onStatus"),
                AmfVal::makeNumber(0.0),
                AmfVal::makeNull(),
                AmfVal::makeObject({
                    {"level", AmfVal::makeString("status")},
                    {"code", AmfVal::makeString("NetStream.Publish.Start")},
                    {"description", AmfVal::makeString("Publishing")},
                }),
            }, 1u);
            published_.store(true);
        } else if ((cmd == "deleteStream" || cmd == "closeStream" || cmd == "FCUnpublish") && published_.load()) {
            done_.store(true);
        }
    }

    void handleMessage(ChunkMsg& msg) {
        if (msg.kind >= 1u && msg.kind <= 6u && msg.streamId != 0u) {
            throw ProtocolError("invalid control message stream");
        }
        if (msg.kind == 1u) {
            if (msg.body.size() != 4u) throw ProtocolError("unsupported input chunk size");
            uint32_t sz = readU32BE(msg.body.data());
            if (sz < 1u || sz > kMaxChunk) throw ProtocolError("unsupported input chunk size");
            rxChunkSize_ = sz;
        } else if (msg.kind == 2u) {
            if (msg.body.size() != 4u) throw ProtocolError("invalid abort message");
            uint32_t ch = readU32BE(msg.body.data());
            auto it = channels_.find(ch);
            if (it != channels_.end()) {
                buffered_ -= it->second.body.size();
                channels_.erase(it);
            }
        } else if (msg.kind == 4u) {
            if (msg.body.size() < 2u) throw ProtocolError("invalid user control");
            if (msg.body.size() == 6u && msg.body[0] == 0u && msg.body[1] == 6u) {
                std::vector<uint8_t> pong = msg.body;
                pong[1] = 7u;
                sendControl(4u, pong);
            }
        } else if (msg.kind == 5u) {
            if (msg.body.size() != 4u) throw ProtocolError("invalid acknowledgement window");
            uint32_t w = readU32BE(msg.body.data());
            if (w == 0u) throw ProtocolError("invalid acknowledgement window");
            window_ = std::min(kAckWindow, w);
        } else if (msg.kind == 17u || msg.kind == 20u) {
            if (msg.kind == 17u) {
                if (msg.body.empty() || msg.body[0] != 0u) throw ProtocolError("unsupported AMF3 command encoding");
                std::vector<uint8_t> sub(msg.body.begin() + 1, msg.body.end());
                handleCommands(msg.streamId, sub);
            } else {
                handleCommands(msg.streamId, msg.body);
            }
        } else if (msg.kind == 8u || msg.kind == 9u) {
            if (!published_.load() || msg.streamId != 1u) throw ProtocolError("media outside published stream");
            if ((msg.kind == 8u && (msg.body.size() < 2u || (msg.body[0] >> 4) != 10u)) ||
                (msg.kind == 9u && !flv::parseVideoTag(msg.body))) {
                throw ProtocolError("expected AAC and AVC/HEVC");
            }
            if (!decoder_ || !decoder_->feed(msg.kind, msg.timestamp, std::move(msg.body), msg.receivedMs)) {
                throw ProtocolError("decoder failed");
            }
        }
    }

    std::shared_ptr<BufferedPeer> peer_;
    StartDecoderFn startDecoder_;
    std::unique_ptr<NativeMediaDecoder> decoder_;
    std::unordered_map<uint32_t, ChunkStream> channels_;
    size_t buffered_ = 0;
    uint32_t rxChunkSize_ = 128u;
    uint32_t txSize_ = 128u;
    uint32_t window_ = kAckWindow;
    uint64_t received_ = 0;
    uint64_t acked_ = 0;
    bool handshaken_ = false;
    bool connected_ = false;
    bool created_ = false;
    std::atomic<bool> published_{false};
    std::atomic<bool> done_{false};
    double negotiationDeadlineMs_ = 0.0;
};

WindowsMedia::WindowsMedia(std::string localAddress,
                           std::optional<std::string> expectedPeer,
                           std::optional<double> maxDelayMs,
                           EmitUrgentEventFn emitEvent,
                           EmitFrameFn emitFrame,
                           EmitCameraFn emitCamera,
                           StopOutputFn stopOutput)
    : local_(std::move(localAddress)),
      expected_(std::move(expectedPeer)),
      maxDelayMs_(maxDelayMs),
      emitEvent_(std::move(emitEvent)),
      emitFrame_(std::move(emitFrame)),
      emitCamera_(std::move(emitCamera)),
      stopOutput_(std::move(stopOutput)) {
    if (!parsePrivateIPv4(local_, &localNet_)) {
        throw std::invalid_argument("Invalid local private IPv4");
    }
    if (expected_.has_value()) {
        if (!parsePrivateIPv4(*expected_) || *expected_ == local_) {
            throw std::invalid_argument("Invalid expected publisher IPv4");
        }
    }
}

WindowsMedia::~WindowsMedia() {
    close();
}

bool WindowsMedia::listen() {
    std::lock_guard<std::recursive_mutex> lk(lock_);
    if (used_ || closed_) return false;
    used_ = true;

    SOCKET s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return false;

    BOOL exclusive = TRUE;
    (void)::setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE,
                       reinterpret_cast<const char*>(&exclusive), sizeof(exclusive));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = localNet_;
    addr.sin_port = htons(1935);

    if (::bind(s, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr)) != 0 ||
        ::listen(s, 1) != 0) {
        ::closesocket(s);
        return false;
    }

    serverSock_ = s;
    rxThread_ = std::thread(&WindowsMedia::receiveThread, this, s);
    return true;
}

void WindowsMedia::receiveThread(SOCKET listenSock) {
    bool claimed = false;
    try {
        for (;;) {
            {
                std::lock_guard<std::recursive_mutex> lk(lock_);
                if (closed_ || serverSock_ != listenSock) break;
            }

            WSAPOLLFD pfd{};
            pfd.fd = listenSock;
            pfd.events = POLLRDNORM;
            int ready = ::WSAPoll(&pfd, 1, 500);
            if (ready == 0) continue;
            if (ready == SOCKET_ERROR || (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) break;

            sockaddr_in clientAddr{};
            int addrLen = sizeof(clientAddr);
            SOCKET client = ::accept(listenSock, reinterpret_cast<sockaddr*>(&clientAddr), &addrLen);
            if (client == INVALID_SOCKET) continue;

            std::shared_ptr<RtmpPublisher> pub;
            {
                std::lock_guard<std::recursive_mutex> lk(lock_);
                std::string peer = socketAddrIPv4(clientAddr);
                const bool valid = !closed_ && clientSock_ == INVALID_SOCKET &&
                                   parsePrivateIPv4(peer) && peer != local_ &&
                                   (!expected_.has_value() || *expected_ == peer) &&
                                   getLocalIPv4(client) == local_ &&
                                   getPeerIPv4(client) == peer;
                if (!valid) {
                    ::closesocket(client);
                    continue;
                }

                BOOL noDelay = TRUE;
                (void)::setsockopt(client, IPPROTO_TCP, TCP_NODELAY,
                                   reinterpret_cast<const char*>(&noDelay), sizeof(noDelay));
                DWORD rxTimeout = 1000u;
                (void)::setsockopt(client, SOL_SOCKET, SO_RCVTIMEO,
                                   reinterpret_cast<const char*>(&rxTimeout), sizeof(rxTimeout));

                peer_ = peer;
                clientSock_ = client;
                reader_ = std::make_shared<BufferedPeer>(client);
                publisher_ = std::make_shared<RtmpPublisher>(reader_, [this]() {
                    return std::make_unique<NativeMediaDecoder>(
                        maxDelayMs_,
                        emitFrame_,
                        emitCamera_,
                        [this](std::string fields) { emitEvent_("lifecycle", fields); });
                });
                pub = publisher_;
                claimed = true;
                ::closesocket(listenSock);
                serverSock_ = INVALID_SOCKET;
            }

            emitEvent_("lifecycle", "\"type\":\"rtmpPhase\",\"phase\":\"tcp\"");
            pub->run();
            break;
        }
    } catch (...) {
        // Disconnects and protocol violations cleanly terminate the single-use lease.
    }

    close();
    if (claimed) {
        emitEvent_("lifecycle", "\"type\":\"link\",\"link\":\"rtmp\",\"connected\":false");
    }
}

std::optional<std::string> WindowsMedia::publishedPeer() {
    std::lock_guard<std::recursive_mutex> lk(lock_);
    if (closed_ || clientSock_ == INVALID_SOCKET || peer_.empty() || !publisher_ ||
        !publisher_->isPublished() || publisher_->isDone()) {
        return std::nullopt;
    }
    if (getPeerIPv4(clientSock_) != peer_ || getLocalIPv4(clientSock_) != local_) {
        return std::nullopt;
    }
    return peer_;
}

bool WindowsMedia::openSta(const std::optional<std::string>& confirmedPeer) {
    std::lock_guard<std::recursive_mutex> lk(lock_);
    auto peer = publishedPeer();
    if (!peer.has_value() || udpSock_ != INVALID_SOCKET) return false;
    const std::optional<std::string>& required = expected_.has_value() ? expected_ : confirmedPeer;
    if (!required.has_value() || *peer != *required) return false;
    return openUdpLocked(*peer);
}

bool WindowsMedia::openDirect(const std::string& peer, bool usb) {
    std::lock_guard<std::recursive_mutex> lk(lock_);
    if (closed_ || used_ || expected_.has_value() || udpSock_ != INVALID_SOCKET ||
        !allowedDirectPeer(local_, peer, usb)) return false;
    used_ = true;
    return openUdpLocked(peer);
}

bool WindowsMedia::openUdpLocked(const std::string& peer) {
    uint32_t peerNet = 0;
    if (!parsePrivateIPv4(peer, &peerNet)) return false;

    SOCKET s = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == INVALID_SOCKET) return false;

    BOOL newBehavior = FALSE;
    DWORD bytesReturned = 0;
    (void)::WSAIoctl(s, SIO_UDP_CONNRESET, &newBehavior, sizeof(newBehavior),
                     nullptr, 0, &bytesReturned, nullptr, nullptr);

    sockaddr_in localAddr{};
    localAddr.sin_family = AF_INET;
    localAddr.sin_addr.s_addr = localNet_;
    localAddr.sin_port = 0;

    sockaddr_in remoteAddr{};
    remoteAddr.sin_family = AF_INET;
    remoteAddr.sin_addr.s_addr = peerNet;
    remoteAddr.sin_port = htons(9004);

    DWORD timeoutMs = 500u;
    if (::bind(s, reinterpret_cast<const sockaddr*>(&localAddr), sizeof(localAddr)) != 0 ||
        ::connect(s, reinterpret_cast<const sockaddr*>(&remoteAddr), sizeof(remoteAddr)) != 0 ||
        ::setsockopt(s, SOL_SOCKET, SO_RCVTIMEO,
                     reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs)) != 0) {
        ::closesocket(s);
        return false;
    }

    if (udpThread_.joinable()) udpThread_.join();
    udpSock_ = s;
    udpThread_ = std::thread(&WindowsMedia::datagramThread, this, s);
    return true;
}

void WindowsMedia::datagramThread(SOCKET udpSock) {
    std::vector<uint8_t> buf(16384u);
    for (;;) {
        {
            std::lock_guard<std::recursive_mutex> lk(lock_);
            if (udpSock_ != udpSock) return;
        }
        int got = ::recv(udpSock, reinterpret_cast<char*>(buf.data()), static_cast<int>(buf.size()), 0);
        if (got == SOCKET_ERROR) {
            int err = WSAGetLastError();
            if (err == WSAETIMEDOUT || err == WSAECONNRESET) continue;
            bool stillActive = false;
            {
                std::lock_guard<std::recursive_mutex> lk(lock_);
                stillActive = (udpSock_ == udpSock);
                if (stillActive) {
                    udpSock_ = INVALID_SOCKET;
                    ::closesocket(udpSock);
                }
            }
            if (stillActive) {
                emitEvent_("lifecycle", "\"type\":\"link\",\"link\":\"sta\",\"connected\":false");
            }
            return;
        }
        if (got >= 8 && got <= 16383) {
            bool active = false;
            {
                std::lock_guard<std::recursive_mutex> lk(lock_);
                active = (udpSock_ == udpSock);
            }
            if (active) {
                emitEvent_("datagram", "\"bytes\":\"" + b64Encode(buf.data(), static_cast<size_t>(got)) + "\"");
            }
        }
    }
}

bool WindowsMedia::sendSta(const std::vector<uint8_t>& datagram) {
    std::lock_guard<std::recursive_mutex> lk(lock_);
    if (udpSock_ == INVALID_SOCKET || datagram.empty() || datagram.size() > 16383u) return false;
    int sent = ::send(udpSock_, reinterpret_cast<const char*>(datagram.data()),
                      static_cast<int>(datagram.size()), 0);
    return sent == static_cast<int>(datagram.size());
}

void WindowsMedia::closeSta() {
    SOCKET s = INVALID_SOCKET;
    std::thread toJoin;
    {
        std::lock_guard<std::recursive_mutex> lk(lock_);
        s = udpSock_;
        udpSock_ = INVALID_SOCKET;
        if (s != INVALID_SOCKET) {
            ::closesocket(s);
        }
        if (udpThread_.joinable() && udpThread_.get_id() != std::this_thread::get_id()) {
            toJoin = std::move(udpThread_);
        }
    }
    if (toJoin.joinable()) toJoin.join();
}

void WindowsMedia::close() {
    std::thread rxToJoin;
    std::thread udpToJoin;
    {
        std::lock_guard<std::recursive_mutex> lk(lock_);
        if (!closed_ && stopOutput_) stopOutput_();
        closed_ = true;

        if (udpSock_ != INVALID_SOCKET) {
            ::closesocket(udpSock_);
            udpSock_ = INVALID_SOCKET;
        }
        if (udpThread_.joinable() && udpThread_.get_id() != std::this_thread::get_id()) {
            udpToJoin = std::move(udpThread_);
        }
        if (reader_) reader_->markClosed();
        if (serverSock_ != INVALID_SOCKET) {
            ::shutdown(serverSock_, SD_BOTH);
            ::closesocket(serverSock_);
            serverSock_ = INVALID_SOCKET;
        }
        if (clientSock_ != INVALID_SOCKET) {
            ::shutdown(clientSock_, SD_BOTH);
            ::closesocket(clientSock_);
            clientSock_ = INVALID_SOCKET;
        }
        peer_.clear();
        if (rxThread_.joinable() && rxThread_.get_id() != std::this_thread::get_id()) {
            rxToJoin = std::move(rxThread_);
        }
    }
    if (udpToJoin.joinable()) udpToJoin.join();
    if (rxToJoin.joinable()) rxToJoin.join();

    std::lock_guard<std::recursive_mutex> lk(lock_);
    reader_.reset();
    publisher_.reset();
}

}  // namespace openpocket
