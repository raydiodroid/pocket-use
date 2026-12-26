#include "win_common.hpp"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <stdexcept>

namespace pocket_use {

double nowMs() {
    LARGE_INTEGER ticks{}, freq{};
    if (!QueryPerformanceCounter(&ticks) || !QueryPerformanceFrequency(&freq) || freq.QuadPart <= 0) {
        throw std::runtime_error("Windows monotonic clock unavailable");
    }
    return static_cast<double>(ticks.QuadPart) * 1000.0 / static_cast<double>(freq.QuadPart);
}

bool isPipeStdio() {
    HANDLE inH = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE outH = GetStdHandle(STD_OUTPUT_HANDLE);
    return inH != INVALID_HANDLE_VALUE && outH != INVALID_HANDLE_VALUE &&
           GetFileType(inH) == FILE_TYPE_PIPE && GetFileType(outH) == FILE_TYPE_PIPE;
}

bool writeAllHandle(HANDLE h, const void* data, size_t len) {
    const auto* ptr = static_cast<const uint8_t*>(data);
    size_t remaining = len;
    while (remaining > 0) {
        DWORD chunk = remaining > 65536u ? 65536u : static_cast<DWORD>(remaining);
        DWORD written = 0;
        if (!WriteFile(h, ptr, chunk, &written, nullptr) || written == 0) {
            return false;
        }
        ptr += written;
        remaining -= written;
    }
    return true;
}

bool readStdinAllBounded(std::vector<uint8_t>& out, size_t maxBytes) {
    out.clear();
    HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
    if (hIn == INVALID_HANDLE_VALUE) return false;
    uint8_t buf[4096];
    for (;;) {
        DWORD readBytes = 0;
        BOOL ok = ReadFile(hIn, buf, sizeof(buf), &readBytes, nullptr);
        if (!ok) {
            DWORD err = GetLastError();
            if (err == ERROR_BROKEN_PIPE) break;
            return false;
        }
        if (readBytes == 0) break;
        if (out.size() + readBytes > maxBytes) {
            SecureZeroMemory(buf, sizeof(buf));
            return false;
        }
        out.insert(out.end(), buf, buf + readBytes);
    }
    SecureZeroMemory(buf, sizeof(buf));
    return true;
}

bool readStdinLineBounded(HANDLE hStdin, std::string& buffer, std::string& outLine, size_t maxBytes) {
    outLine.clear();
    for (;;) {
        auto nl = buffer.find('\n');
        if (nl != std::string::npos) {
            if (nl > maxBytes) return false;
            outLine.assign(buffer.data(), nl);
            if (!outLine.empty() && outLine.back() == '\r') outLine.pop_back();
            buffer.erase(0, nl + 1);
            return true;
        }
        if (buffer.size() > maxBytes) return false;
        char tmp[4096];
        DWORD readBytes = 0;
        if (!ReadFile(hStdin, tmp, sizeof(tmp), &readBytes, nullptr) || readBytes == 0) {
            return false;
        }
        buffer.append(tmp, readBytes);
    }
}

bool parsePrivateIPv4(std::string_view text, uint32_t* outAddrNetOrder) {
    if (text.empty() || text.size() > 15) return false;
    uint32_t parts[4] = {};
    size_t pos = 0;
    for (int i = 0; i < 4; ++i) {
        if (pos >= text.size()) return false;
        size_t start = pos;
        while (pos < text.size() && text[pos] != '.') {
            if (text[pos] < '0' || text[pos] > '9') return false;
            ++pos;
        }
        size_t len = pos - start;
        if (len == 0 || len > 3) return false;
        if (len > 1 && text[start] == '0') return false;  // reject leading zeros
        uint32_t val = 0;
        for (size_t k = start; k < pos; ++k) val = val * 10u + static_cast<uint32_t>(text[k] - '0');
        if (val > 255u) return false;
        parts[i] = val;
        if (i < 3) {
            if (pos >= text.size() || text[pos] != '.') return false;
            ++pos;
        }
    }
    if (pos != text.size()) return false;

    const bool rfc1918 = (parts[0] == 10u) ||
                         (parts[0] == 172u && parts[1] >= 16u && parts[1] <= 31u) ||
                         (parts[0] == 192u && parts[1] == 168u);
    if (!rfc1918) return false;

    if (outAddrNetOrder) {
        uint8_t bytes[4] = {
            static_cast<uint8_t>(parts[0]),
            static_cast<uint8_t>(parts[1]),
            static_cast<uint8_t>(parts[2]),
            static_cast<uint8_t>(parts[3]),
        };
        std::memcpy(outAddrNetOrder, bytes, 4);
    }
    return true;
}

std::string b64Encode(const uint8_t* data, size_t len) {
    static constexpr char kAlpha[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2u) / 3u) * 4u);
    size_t i = 0;
    while (i + 3u <= len) {
        uint32_t v = (static_cast<uint32_t>(data[i]) << 16) |
                     (static_cast<uint32_t>(data[i + 1]) << 8) |
                     static_cast<uint32_t>(data[i + 2]);
        out.push_back(kAlpha[(v >> 18) & 0x3Fu]);
        out.push_back(kAlpha[(v >> 12) & 0x3Fu]);
        out.push_back(kAlpha[(v >> 6) & 0x3Fu]);
        out.push_back(kAlpha[v & 0x3Fu]);
        i += 3u;
    }
    if (i < len) {
        uint32_t v = static_cast<uint32_t>(data[i]) << 16;
        if (i + 1u < len) v |= static_cast<uint32_t>(data[i + 1]) << 8;
        out.push_back(kAlpha[(v >> 18) & 0x3Fu]);
        out.push_back(kAlpha[(v >> 12) & 0x3Fu]);
        out.push_back((i + 1u < len) ? kAlpha[(v >> 6) & 0x3Fu] : '=');
        out.push_back('=');
    }
    return out;
}

bool b64Decode(std::string_view text, std::vector<uint8_t>& out, size_t maxDecodedBytes) {
    out.clear();
    if (text.empty()) return true;
    if ((text.size() % 4u) != 0) return false;
    size_t pad = 0;
    if (text.back() == '=') ++pad;
    if (text.size() >= 2 && text[text.size() - 2] == '=') ++pad;
    size_t expected = (text.size() / 4u) * 3u - pad;
    if (expected > maxDecodedBytes) return false;

    auto decodeChar = [](unsigned char c) -> int {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+') return 62;
        if (c == '/') return 63;
        return -1;
    };

    out.reserve(expected);
    for (size_t i = 0; i < text.size(); i += 4u) {
        const bool last = (i + 4u == text.size());
        int a = decodeChar(static_cast<unsigned char>(text[i]));
        int b = decodeChar(static_cast<unsigned char>(text[i + 1]));
        if (a < 0 || b < 0) return false;

        bool p2 = last && text[i + 2] == '=';
        bool p3 = last && text[i + 3] == '=';
        if (p2 && !p3) return false;

        int c = p2 ? 0 : decodeChar(static_cast<unsigned char>(text[i + 2]));
        int d = p3 ? 0 : decodeChar(static_cast<unsigned char>(text[i + 3]));
        if (c < 0 || d < 0) return false;

        // Strict canonical padding check (unused trailing bits must be zero).
        if (p2 && (b & 0x0F) != 0) return false;
        if (p3 && !p2 && (c & 0x03) != 0) return false;

        uint32_t v = (static_cast<uint32_t>(a) << 18) |
                     (static_cast<uint32_t>(b) << 12) |
                     (static_cast<uint32_t>(c) << 6) |
                     static_cast<uint32_t>(d);
        out.push_back(static_cast<uint8_t>((v >> 16) & 0xFFu));
        if (!p2) out.push_back(static_cast<uint8_t>((v >> 8) & 0xFFu));
        if (!p3) out.push_back(static_cast<uint8_t>(v & 0xFFu));
    }
    return true;
}

static bool decodeUtf8Next(std::string_view s, size_t& pos, uint32_t& cp) {
    if (pos >= s.size()) return false;
    uint8_t b0 = static_cast<uint8_t>(s[pos]);
    if (b0 < 0x80u) {
        cp = b0;
        ++pos;
        return true;
    }
    if ((b0 & 0xE0u) == 0xC0u) {
        if (pos + 1 >= s.size()) return false;
        uint8_t b1 = static_cast<uint8_t>(s[pos + 1]);
        if ((b1 & 0xC0u) != 0x80u) return false;
        cp = ((b0 & 0x1Fu) << 6) | (b1 & 0x3Fu);
        if (cp < 0x80u) return false;
        pos += 2;
        return true;
    }
    if ((b0 & 0xF0u) == 0xE0u) {
        if (pos + 2 >= s.size()) return false;
        uint8_t b1 = static_cast<uint8_t>(s[pos + 1]);
        uint8_t b2 = static_cast<uint8_t>(s[pos + 2]);
        if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u) return false;
        cp = ((b0 & 0x0Fu) << 12) | ((b1 & 0x3Fu) << 6) | (b2 & 0x3Fu);
        if (cp < 0x800u || (cp >= 0xD800u && cp <= 0xDFFFu)) return false;
        pos += 3;
        return true;
    }
    if ((b0 & 0xF8u) == 0xF0u) {
        if (pos + 3 >= s.size()) return false;
        uint8_t b1 = static_cast<uint8_t>(s[pos + 1]);
        uint8_t b2 = static_cast<uint8_t>(s[pos + 2]);
        uint8_t b3 = static_cast<uint8_t>(s[pos + 3]);
        if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u) return false;
        cp = ((b0 & 0x07u) << 18) | ((b1 & 0x3Fu) << 12) | ((b2 & 0x3Fu) << 6) | (b3 & 0x3Fu);
        if (cp < 0x10000u || cp > 0x10FFFFu) return false;
        pos += 4;
        return true;
    }
    return false;
}

static void appendUtf8(std::string& out, uint32_t cp) {
    if (cp < 0x80u) {
        out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800u) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp < 0x10000u) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

bool isValidUtf8(std::string_view s) {
    size_t pos = 0;
    uint32_t cp = 0;
    while (pos < s.size()) {
        if (!decodeUtf8Next(s, pos, cp)) return false;
    }
    return true;
}

std::string wideToUtf8(std::wstring_view ws) {
    if (ws.empty()) return {};
    int needed = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, ws.data(),
                                     static_cast<int>(ws.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    int written = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, ws.data(),
                                      static_cast<int>(ws.size()), out.data(), needed, nullptr, nullptr);
    if (written != needed) return {};
    return out;
}

bool utf8ToWide(std::string_view s, std::wstring& out) {
    out.clear();
    if (s.empty()) return true;
    int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(),
                                     static_cast<int>(s.size()), nullptr, 0);
    if (needed <= 0) return false;
    out.resize(static_cast<size_t>(needed));
    int written = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(),
                                      static_cast<int>(s.size()), out.data(), needed);
    return written == needed;
}

static bool isDisallowedSsidCodepoint(uint32_t cp) {
    // Cc (C0/DEL/C1 controls), Cs (surrogates), Zl/Zp (U+2028/U+2029), Bidi_Control.
    if (cp <= 0x1Fu || (cp >= 0x7Fu && cp <= 0x9Fu)) return true;
    if (cp >= 0xD800u && cp <= 0xDFFFu) return true;
    if (cp == 0x2028u || cp == 0x2029u) return true;
    if (cp == 0x061Cu || cp == 0x200Eu || cp == 0x200Fu) return true;
    if (cp >= 0x202Au && cp <= 0x202Eu) return true;
    if (cp >= 0x2066u && cp <= 0x2069u) return true;
    return false;
}

bool isValidWifiSsid(std::string_view ssid) {
    if (ssid.empty() || ssid.size() > 32u) return false;
    size_t pos = 0;
    uint32_t cp = 0;
    bool hasNonSpace = false;
    while (pos < ssid.size()) {
        if (!decodeUtf8Next(ssid, pos, cp)) return false;
        if (isDisallowedSsidCodepoint(cp)) return false;
        if (cp != ' ' && cp != '\t' && cp != '\r' && cp != '\n' && cp != 0x00A0u && cp != 0x3000u) {
            hasNonSpace = true;
        }
    }
    if (!hasNonSpace) return false;

    // Trim ASCII whitespace and reject OS placeholder strings.
    size_t b = 0, e = ssid.size();
    while (b < e && std::isspace(static_cast<unsigned char>(ssid[b]))) ++b;
    while (e > b && std::isspace(static_cast<unsigned char>(ssid[e - 1]))) --e;
    std::string lower;
    lower.reserve(e - b);
    for (size_t i = b; i < e; ++i) {
        lower.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(ssid[i]))));
    }
    if (lower.empty() || lower == "<redacted>" || lower == "(null)") return false;
    if (lower == "you are not associated with an airport network" ||
        lower == "you are not associated with an airport network." ||
        lower == "you are not associated with an wi-fi network" ||
        lower == "you are not associated with an wi-fi network.") {
        return false;
    }
    return true;
}

std::string jsonQuote(std::string_view utf8) {
    std::string out;
    out.reserve(utf8.size() + 2u);
    out.push_back('"');
    size_t pos = 0;
    uint32_t cp = 0;
    char esc[16];
    while (pos < utf8.size()) {
        if (!decodeUtf8Next(utf8, pos, cp)) {
            cp = 0xFFFDu;
            ++pos;
        }
        switch (cp) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (cp >= 0x20u && cp <= 0x7Eu) {
                    out.push_back(static_cast<char>(cp));
                } else if (cp <= 0xFFFFu) {
                    std::snprintf(esc, sizeof(esc), "\\u%04x", cp);
                    out += esc;
                } else {
                    uint32_t v = cp - 0x10000u;
                    uint32_t hi = 0xD800u + (v >> 10);
                    uint32_t lo = 0xDC00u + (v & 0x3FFu);
                    std::snprintf(esc, sizeof(esc), "\\u%04x\\u%04x", hi, lo);
                    out += esc;
                }
                break;
        }
    }
    out.push_back('"');
    return out;
}

std::string jsonDouble(double value) {
    if (!std::isfinite(value)) return "null";
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%.3f", value);
    // Strip unnecessary trailing zeros after decimal point for compact output.
    std::string s(buf);
    auto dot = s.find('.');
    if (dot != std::string::npos) {
        while (!s.empty() && s.back() == '0') s.pop_back();
        if (!s.empty() && s.back() == '.') s.pop_back();
    }
    return s.empty() ? "0" : s;
}

bool JsonValue::isExactInt(int64_t& out) const {
    if (type != Type::Number) return false;
    if (isIntLiteral) {
        out = intVal;
        return true;
    }
    if (!std::isfinite(numVal) || std::floor(numVal) != numVal) return false;
    if (numVal < -9007199254740991.0 || numVal > 9007199254740991.0) return false;
    out = static_cast<int64_t>(numVal);
    return true;
}

const JsonValue* JsonValue::get(const std::string& key) const {
    if (type != Type::Object) return nullptr;
    auto it = objVal.find(key);
    return it == objVal.end() ? nullptr : &it->second;
}

namespace {

class JsonParser {
public:
    JsonParser(std::string_view sv, bool rejectDup) : s_(sv), rejectDup_(rejectDup) {}

    bool parse(JsonValue& out) {
        skipWs();
        if (!parseValue(out, 0)) return false;
        skipWs();
        return pos_ == s_.size();
    }

private:
    void skipWs() {
        while (pos_ < s_.size()) {
            char c = s_[pos_];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') ++pos_;
            else break;
        }
    }

    bool parseHex4(uint32_t& out) {
        if (pos_ + 4 > s_.size()) return false;
        uint32_t v = 0;
        for (int i = 0; i < 4; ++i) {
            char c = s_[pos_++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(c - 'A' + 10);
            else return false;
        }
        out = v;
        return true;
    }

    bool parseString(std::string& out) {
        out.clear();
        if (pos_ >= s_.size() || s_[pos_] != '"') return false;
        ++pos_;
        while (pos_ < s_.size()) {
            unsigned char c = static_cast<unsigned char>(s_[pos_]);
            if (c == '"') {
                ++pos_;
                return isValidUtf8(out);
            }
            if (c < 0x20u) return false;
            if (c == '\\') {
                ++pos_;
                if (pos_ >= s_.size()) return false;
                char esc = s_[pos_++];
                switch (esc) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        uint32_t u1 = 0;
                        if (!parseHex4(u1)) return false;
                        if (u1 >= 0xD800u && u1 <= 0xDBFFu) {
                            if (pos_ + 2 > s_.size() || s_[pos_] != '\\' || s_[pos_ + 1] != 'u') return false;
                            pos_ += 2;
                            uint32_t u2 = 0;
                            if (!parseHex4(u2) || u2 < 0xDC00u || u2 > 0xDFFFu) return false;
                            uint32_t cp = 0x10000u + (((u1 - 0xD800u) << 10) | (u2 - 0xDC00u));
                            appendUtf8(out, cp);
                        } else if (u1 >= 0xDC00u && u1 <= 0xDFFFu) {
                            return false;
                        } else {
                            appendUtf8(out, u1);
                        }
                        break;
                    }
                    default:
                        return false;
                }
            } else {
                out.push_back(static_cast<char>(c));
                ++pos_;
            }
        }
        return false;
    }

    bool parseNumber(JsonValue& out) {
        size_t start = pos_;
        bool neg = false;
        if (pos_ < s_.size() && s_[pos_] == '-') {
            neg = true;
            ++pos_;
        }
        if (pos_ >= s_.size()) return false;
        if (s_[pos_] == '0') {
            ++pos_;
        } else if (s_[pos_] >= '1' && s_[pos_] <= '9') {
            while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
        } else {
            return false;
        }
        bool isFloat = false;
        if (pos_ < s_.size() && s_[pos_] == '.') {
            isFloat = true;
            ++pos_;
            if (pos_ >= s_.size() || s_[pos_] < '0' || s_[pos_] > '9') return false;
            while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
        }
        if (pos_ < s_.size() && (s_[pos_] == 'e' || s_[pos_] == 'E')) {
            isFloat = true;
            ++pos_;
            if (pos_ < s_.size() && (s_[pos_] == '+' || s_[pos_] == '-')) ++pos_;
            if (pos_ >= s_.size() || s_[pos_] < '0' || s_[pos_] > '9') return false;
            while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
        }
        std::string token(s_.substr(start, pos_ - start));
        char* endPtr = nullptr;
        double val = std::strtod(token.c_str(), &endPtr);
        if (!endPtr || *endPtr != '\0' || !std::isfinite(val)) return false;

        out.type = JsonValue::Type::Number;
        out.numVal = val;
        out.isIntLiteral = false;
        if (!isFloat) {
            errno = 0;
            char* iEnd = nullptr;
            long long iv = std::strtoll(token.c_str(), &iEnd, 10);
            if (errno == 0 && iEnd && *iEnd == '\0') {
                if (!(neg && iv == 0)) {
                    out.isIntLiteral = true;
                    out.intVal = static_cast<int64_t>(iv);
                }
            }
        }
        return true;
    }

    bool parseValue(JsonValue& out, int depth) {
        if (depth > 16 || ++nodes_ > 2048) return false;
        skipWs();
        if (pos_ >= s_.size()) return false;
        char c = s_[pos_];
        if (c == 'n') {
            if (s_.substr(pos_, 4) != "null") return false;
            pos_ += 4;
            out.type = JsonValue::Type::Null;
            return true;
        }
        if (c == 't') {
            if (s_.substr(pos_, 4) != "true") return false;
            pos_ += 4;
            out.type = JsonValue::Type::Bool;
            out.boolVal = true;
            return true;
        }
        if (c == 'f') {
            if (s_.substr(pos_, 5) != "false") return false;
            pos_ += 5;
            out.type = JsonValue::Type::Bool;
            out.boolVal = false;
            return true;
        }
        if (c == '"') {
            out.type = JsonValue::Type::String;
            return parseString(out.strVal);
        }
        if (c == '[') {
            ++pos_;
            out.type = JsonValue::Type::Array;
            skipWs();
            if (pos_ < s_.size() && s_[pos_] == ']') {
                ++pos_;
                return true;
            }
            for (;;) {
                JsonValue elem;
                if (!parseValue(elem, depth + 1)) return false;
                out.arrVal.push_back(std::move(elem));
                skipWs();
                if (pos_ >= s_.size()) return false;
                if (s_[pos_] == ']') {
                    ++pos_;
                    return true;
                }
                if (s_[pos_] != ',') return false;
                ++pos_;
            }
        }
        if (c == '{') {
            ++pos_;
            out.type = JsonValue::Type::Object;
            skipWs();
            if (pos_ < s_.size() && s_[pos_] == '}') {
                ++pos_;
                return true;
            }
            for (;;) {
                skipWs();
                std::string key;
                if (!parseString(key)) return false;
                skipWs();
                if (pos_ >= s_.size() || s_[pos_] != ':') return false;
                ++pos_;
                JsonValue val;
                if (!parseValue(val, depth + 1)) return false;
                if (rejectDup_ && out.objVal.find(key) != out.objVal.end()) return false;
                out.objVal[std::move(key)] = std::move(val);
                skipWs();
                if (pos_ >= s_.size()) return false;
                if (s_[pos_] == '}') {
                    ++pos_;
                    return true;
                }
                if (s_[pos_] != ',') return false;
                ++pos_;
            }
        }
        if (c == '-' || (c >= '0' && c <= '9')) {
            return parseNumber(out);
        }
        return false;
    }

    std::string_view s_;
    size_t pos_ = 0;
    int nodes_ = 0;
    bool rejectDup_ = false;
};

}  // namespace

bool parseJson(std::string_view input, JsonValue& out, bool rejectDuplicateKeys) {
    JsonParser parser(input, rejectDuplicateKeys);
    return parser.parse(out);
}

WorkerOutput::WorkerOutput(HANDLE hStdout) : hStdout_(hStdout) {
    writer_ = std::thread(&WorkerOutput::drainLoop, this);
}

WorkerOutput::~WorkerOutput() {
    stopMedia();
    if (writer_.joinable()) writer_.join();
}

bool WorkerOutput::writeLineLocked(const std::string& line) {
    std::string payload = line;
    payload.push_back('\n');
    return writeAllHandle(hStdout_, payload.data(), payload.size());
}

bool WorkerOutput::sendUrgent(const std::string& jsonLine) {
    {
        std::lock_guard<std::mutex> lk(cvMutex_);
        ++urgent_;
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> slk(serialMutex_);
        ok = writeLineLocked(jsonLine);
    }
    {
        std::lock_guard<std::mutex> lk(cvMutex_);
        --urgent_;
        if (!ok) {
            failed_ = true;
            stopped_ = true;
            camera_.clear();
            frame_.reset();
        }
        cv_.notify_all();
    }
    return ok;
}

bool WorkerOutput::sendCamera(std::string jsonLine) {
    std::unique_lock<std::mutex> lk(cvMutex_);
    cv_.wait(lk, [this] { return stopped_ || camera_.size() < 8u; });
    if (failed_) return false;
    if (stopped_) return true;
    camera_.push_back(std::move(jsonLine));
    cv_.notify_all();
    return true;
}

bool WorkerOutput::sendFrame(std::string jsonLine) {
    std::lock_guard<std::mutex> lk(cvMutex_);
    if (failed_) return false;
    if (stopped_) return true;
    frame_ = std::move(jsonLine);
    cv_.notify_all();
    return true;
}

void WorkerOutput::stopMedia() {
    std::lock_guard<std::mutex> lk(cvMutex_);
    stopped_ = true;
    camera_.clear();
    frame_.reset();
    cv_.notify_all();
}

bool WorkerOutput::hasFailed() const {
    std::lock_guard<std::mutex> lk(cvMutex_);
    return failed_;
}

void WorkerOutput::drainLoop() {
    for (;;) {
        {
            std::unique_lock<std::mutex> lk(cvMutex_);
            cv_.wait(lk, [this] {
                return stopped_ || (urgent_ == 0 && (!camera_.empty() || frame_.has_value()));
            });
            if (stopped_) return;
        }
        std::string msg;
        {
            std::lock_guard<std::mutex> slk(serialMutex_);
            {
                std::lock_guard<std::mutex> lk(cvMutex_);
                if (stopped_) return;
                if (urgent_ > 0) continue;
                if (!camera_.empty()) {
                    msg = std::move(camera_.front());
                    camera_.pop_front();
                } else if (frame_.has_value()) {
                    msg = std::move(*frame_);
                    frame_.reset();
                } else {
                    continue;
                }
                cv_.notify_all();
            }
            if (!writeLineLocked(msg)) {
                std::lock_guard<std::mutex> lk(cvMutex_);
                failed_ = true;
                stopped_ = true;
                camera_.clear();
                frame_.reset();
                cv_.notify_all();
                return;
            }
        }
    }
}

}  // namespace pocket_use
