#include "win_saved_wifi.hpp"
#include "win_common.hpp"

#include <wincred.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace pocket_use {
namespace {

constexpr wchar_t kTargetName[] = L"org.pocket-use.dsh.saved-wifi:camera-network";
constexpr wchar_t kUserName[] = L"camera-network";
constexpr size_t kMaxInput = 4096;
constexpr size_t kMaxBlob = 2560;
constexpr size_t kMaxPasswordBytes = 255;

std::string utcNowIso() {
    SYSTEMTIME st{};
    GetSystemTime(&st);
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%04u-%02u-%02uT%02u:%02u:%02uZ",
                  st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
    return std::string(buf);
}

bool validIsoTimestamp(std::string_view ts) {
    if (ts.size() != 20u) return false;
    if (ts[4] != '-' || ts[7] != '-' || ts[10] != 'T' || ts[13] != ':' || ts[16] != ':' || ts[19] != 'Z') {
        return false;
    }
    auto digits = [&](size_t pos, size_t len, int& out) -> bool {
        int v = 0;
        for (size_t i = 0; i < len; ++i) {
            char c = ts[pos + i];
            if (c < '0' || c > '9') return false;
            v = v * 10 + (c - '0');
        }
        out = v;
        return true;
    };
    int y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
    if (!digits(0, 4, y) || !digits(5, 2, mo) || !digits(8, 2, d) ||
        !digits(11, 2, h) || !digits(14, 2, mi) || !digits(17, 2, s)) {
        return false;
    }
    return y >= 1970 && y <= 9999 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 &&
           h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && s >= 0 && s <= 59;
}

std::string failReply() {
    return "{\"ok\":false}";
}

std::string doSave(const std::string& ssid, const std::string& password, bool& okOut) {
    const std::string stamp = utcNowIso();
    std::string header = "{\"v\":1,\"ssid\":" + jsonQuote(ssid) + ",\"savedAt\":" + jsonQuote(stamp) + "}\n";
    std::vector<uint8_t> blob;
    blob.reserve(header.size() + password.size());
    blob.insert(blob.end(), header.begin(), header.end());
    blob.insert(blob.end(), password.begin(), password.end());

    CREDENTIALW cred{};
    cred.Type = CRED_TYPE_GENERIC;
    cred.TargetName = const_cast<LPWSTR>(kTargetName);
    cred.UserName = const_cast<LPWSTR>(kUserName);
    cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
    cred.CredentialBlobSize = static_cast<DWORD>(blob.size());
    cred.CredentialBlob = blob.data();

    BOOL ok = CredWriteW(&cred, 0);
    if (!blob.empty()) SecureZeroMemory(blob.data(), blob.size());
    if (!ok) {
        okOut = false;
        return failReply();
    }
    okOut = true;
    return "{\"ok\":true,\"ssid\":" + jsonQuote(ssid) +
           ",\"hasPassword\":" + (password.empty() ? "false" : "true") +
           ",\"savedAt\":" + jsonQuote(stamp) + "}";
}

std::string doRead(const std::string& action, const std::string& expectedSsid, bool& okOut) {
    PCREDENTIALW cred = nullptr;
    if (!CredReadW(kTargetName, CRED_TYPE_GENERIC, 0, &cred) || !cred) {
        DWORD err = GetLastError();
        if (err == ERROR_NOT_FOUND && action == "metadata") {
            okOut = true;
            return "{\"ok\":true,\"empty\":true}";
        }
        okOut = false;
        return failReply();
    }

    std::string reply = failReply();
    okOut = false;

    const DWORD size = cred->CredentialBlobSize;
    if (cred->CredentialBlob && size > 0 && size <= kMaxBlob) {
        const bool metaMatch = cred->Type == CRED_TYPE_GENERIC &&
                               cred->Persist == CRED_PERSIST_LOCAL_MACHINE &&
                               cred->TargetName != nullptr &&
                               std::wcscmp(cred->TargetName, kTargetName) == 0;
        if (metaMatch) {
            const uint8_t* raw = cred->CredentialBlob;
            size_t marker = size;
            for (size_t i = 0; i < size; ++i) {
                if (raw[i] == '\n') {
                    marker = i;
                    break;
                }
            }
            if (marker >= 1 && marker < size && (size - marker - 1u) <= kMaxPasswordBytes) {
                std::string_view headerView(reinterpret_cast<const char*>(raw), marker);
                bool allAscii = true;
                for (unsigned char c : headerView) {
                    if (c >= 0x80u) { allAscii = false; break; }
                }
                JsonValue hdr;
                if (allAscii && parseJson(headerView, hdr, true) && hdr.isObject() && hdr.objVal.size() == 3u) {
                    const auto* vField = hdr.get("v");
                    const auto* ssidField = hdr.get("ssid");
                    const auto* savedAtField = hdr.get("savedAt");
                    int64_t version = 0;
                    if (vField && vField->isExactInt(version) && version == 1 &&
                        ssidField && ssidField->isString() && isValidWifiSsid(ssidField->strVal) &&
                        savedAtField && savedAtField->isString() && validIsoTimestamp(savedAtField->strVal)) {
                        if (action == "metadata") {
                            okOut = true;
                            const bool hasPwd = size > marker + 1u;
                            reply = "{\"ok\":true,\"ssid\":" + jsonQuote(ssidField->strVal) +
                                    ",\"hasPassword\":" + (hasPwd ? "true" : "false") +
                                    ",\"savedAt\":" + jsonQuote(savedAtField->strVal) + "}";
                        } else if (action == "password" && expectedSsid == ssidField->strVal) {
                            std::string pwd(reinterpret_cast<const char*>(raw + marker + 1u), size - marker - 1u);
                            if (isValidUtf8(pwd)) {
                                okOut = true;
                                reply = "{\"ok\":true,\"password\":" + jsonQuote(pwd) + "}";
                            }
                            if (!pwd.empty()) SecureZeroMemory(pwd.data(), pwd.size());
                        }
                    }
                }
            }
        }
        SecureZeroMemory(cred->CredentialBlob, size);
    }

    CredFree(cred);
    return reply;
}

std::string dispatchSavedWifi(const JsonValue& req, bool& okOut) {
    okOut = false;
    if (!req.isObject()) return failReply();
    const auto* actionField = req.get("action");
    if (!actionField || !actionField->isString()) return failReply();
    const std::string& action = actionField->strVal;

    if (action == "metadata" || action == "clear") {
        if (req.objVal.size() != 1u) return failReply();
        if (action == "clear") {
            BOOL deleted = CredDeleteW(kTargetName, CRED_TYPE_GENERIC, 0);
            if (deleted || GetLastError() == ERROR_NOT_FOUND) {
                okOut = true;
                return "{\"ok\":true}";
            }
            return failReply();
        }
        return doRead("metadata", "", okOut);
    }

    if (action == "password") {
        if (req.objVal.size() != 2u) return failReply();
        const auto* ssidField = req.get("ssid");
        if (!ssidField || !ssidField->isString() || !isValidWifiSsid(ssidField->strVal)) return failReply();
        return doRead("password", ssidField->strVal, okOut);
    }

    if (action == "save") {
        if (req.objVal.size() != 3u) return failReply();
        const auto* ssidField = req.get("ssid");
        const auto* pwdField = req.get("password");
        if (!ssidField || !ssidField->isString() || !isValidWifiSsid(ssidField->strVal)) return failReply();
        if (!pwdField || !pwdField->isString() || pwdField->strVal.size() > kMaxPasswordBytes ||
            !isValidUtf8(pwdField->strVal)) {
            return failReply();
        }
        return doSave(ssidField->strVal, pwdField->strVal, okOut);
    }

    return failReply();
}

}  // namespace

int runPrivateSavedWifi() {
    if (!isPipeStdio()) return 2;
    std::vector<uint8_t> raw;
    bool ok = false;
    std::string reply = failReply();

    if (readStdinAllBounded(raw, kMaxInput) && !raw.empty()) {
        std::string_view sv(reinterpret_cast<const char*>(raw.data()), raw.size());
        JsonValue req;
        if (parseJson(sv, req, true)) {
            reply = dispatchSavedWifi(req, ok);
        }
    }
    if (!raw.empty()) SecureZeroMemory(raw.data(), raw.size());

    reply.push_back('\n');
    writeAllHandle(GetStdHandle(STD_OUTPUT_HANDLE), reply.data(), reply.size());
    SecureZeroMemory(reply.data(), reply.size());
    return ok ? 0 : 1;
}

}  // namespace pocket_use
