#include "win_wifi.hpp"
#include "win_common.hpp"

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include <vector>

namespace openpocket {
namespace {

// Minimal WLAN API declarations loaded dynamically from System32\wlanapi.dll so hosts
// without the WLAN AutoConfig service still launch openpocket-win.exe cleanly.
constexpr DWORD kWlanStateConnected = 1;
constexpr DWORD kWlanIntfOpcodeCurrentConnection = 7;

struct WlanInterfaceInfo {
    GUID guid;
    wchar_t description[256];
    DWORD state;
};

struct WlanInterfaceInfoList {
    DWORD count;
    DWORD index;
    WlanInterfaceInfo items[1];
};

struct WlanProfileInfo {
    wchar_t name[256];
    DWORD flags;
};

struct WlanProfileInfoList {
    DWORD count;
    DWORD index;
    WlanProfileInfo items[1];
};

struct WlanConnectionPrefix {
    DWORD state;
    DWORD mode;
    wchar_t profile[256];
    DWORD ssidLength;
    uint8_t ssid[32];
};

using FnWlanOpenHandle = DWORD(WINAPI*)(DWORD, PVOID, PDWORD, PHANDLE);
using FnWlanCloseHandle = DWORD(WINAPI*)(HANDLE, PVOID);
using FnWlanEnumInterfaces = DWORD(WINAPI*)(HANDLE, PVOID, PVOID*);
using FnWlanGetProfileList = DWORD(WINAPI*)(HANDLE, const GUID*, PVOID, PVOID*);
using FnWlanQueryInterface = DWORD(WINAPI*)(HANDLE, const GUID*, DWORD, PVOID, PDWORD, PVOID*, PDWORD);
using FnWlanGetProfile = DWORD(WINAPI*)(HANDLE, const GUID*, LPCWSTR, PVOID, LPWSTR*, PDWORD, PDWORD);
using FnWlanFreeMemory = VOID(WINAPI*)(PVOID);

struct WlanApi {
    HMODULE dll = nullptr;
    FnWlanOpenHandle openHandle = nullptr;
    FnWlanCloseHandle closeHandle = nullptr;
    FnWlanEnumInterfaces enumInterfaces = nullptr;
    FnWlanGetProfileList getProfileList = nullptr;
    FnWlanQueryInterface queryInterface = nullptr;
    FnWlanGetProfile getProfile = nullptr;
    FnWlanFreeMemory freeMemory = nullptr;

    bool load() {
        dll = LoadLibraryExW(L"wlanapi.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!dll) return false;
        openHandle = reinterpret_cast<FnWlanOpenHandle>(GetProcAddress(dll, "WlanOpenHandle"));
        closeHandle = reinterpret_cast<FnWlanCloseHandle>(GetProcAddress(dll, "WlanCloseHandle"));
        enumInterfaces = reinterpret_cast<FnWlanEnumInterfaces>(GetProcAddress(dll, "WlanEnumInterfaces"));
        getProfileList = reinterpret_cast<FnWlanGetProfileList>(GetProcAddress(dll, "WlanGetProfileList"));
        queryInterface = reinterpret_cast<FnWlanQueryInterface>(GetProcAddress(dll, "WlanQueryInterface"));
        getProfile = reinterpret_cast<FnWlanGetProfile>(GetProcAddress(dll, "WlanGetProfile"));
        freeMemory = reinterpret_cast<FnWlanFreeMemory>(GetProcAddress(dll, "WlanFreeMemory"));
        return openHandle && closeHandle && enumInterfaces && getProfileList &&
               queryInterface && getProfile && freeMemory;
    }

    ~WlanApi() {
        if (dll) FreeLibrary(dll);
    }
};

std::wstring boundedWide(const wchar_t* buf, size_t cap) {
    size_t n = 0;
    while (n < cap && buf[n] != L'\0') ++n;
    return std::wstring(buf, n);
}

bool decodeHexBytes(std::string_view hex, std::string& out) {
    out.clear();
    if (hex.empty() || (hex.size() % 2u) != 0 || hex.size() > 64u) return false;
    auto nib = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    out.reserve(hex.size() / 2u);
    for (size_t i = 0; i < hex.size(); i += 2u) {
        int hi = nib(hex[i]);
        int lo = nib(hex[i + 1]);
        if (hi < 0 || lo < 0) return false;
        out.push_back(static_cast<char>((hi << 4) | lo));
    }
    return isValidUtf8(out);
}

std::string unescapeXml(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (size_t i = 0; i < text.size(); ++i) {
        if (text[i] == '&') {
            auto semi = text.find(';', i + 1);
            if (semi != std::string_view::npos && semi - i <= 10) {
                auto ent = text.substr(i + 1, semi - i - 1);
                if (ent == "amp") { out.push_back('&'); i = semi; continue; }
                if (ent == "lt") { out.push_back('<'); i = semi; continue; }
                if (ent == "gt") { out.push_back('>'); i = semi; continue; }
                if (ent == "quot") { out.push_back('"'); i = semi; continue; }
                if (ent == "apos") { out.push_back('\''); i = semi; continue; }
                if (ent.size() >= 2 && ent[0] == '#') {
                    uint32_t cp = 0;
                    bool ok = false;
                    if (ent[1] == 'x' || ent[1] == 'X') {
                        ok = ent.size() > 2;
                        for (size_t k = 2; ok && k < ent.size(); ++k) {
                            char c = ent[k];
                            cp <<= 4;
                            if (c >= '0' && c <= '9') cp |= static_cast<uint32_t>(c - '0');
                            else if (c >= 'a' && c <= 'f') cp |= static_cast<uint32_t>(c - 'a' + 10);
                            else if (c >= 'A' && c <= 'F') cp |= static_cast<uint32_t>(c - 'A' + 10);
                            else ok = false;
                        }
                    } else {
                        ok = true;
                        for (size_t k = 1; ok && k < ent.size(); ++k) {
                            char c = ent[k];
                            if (c < '0' || c > '9') { ok = false; break; }
                            cp = cp * 10u + static_cast<uint32_t>(c - '0');
                        }
                    }
                    if (ok && cp > 0 && cp <= 0x10FFFFu && !(cp >= 0xD800u && cp <= 0xDFFFu)) {
                        if (cp < 0x80u) out.push_back(static_cast<char>(cp));
                        else if (cp < 0x800u) {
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
                        i = semi;
                        continue;
                    }
                }
            }
        }
        out.push_back(text[i]);
    }
    return out;
}

// Extract local tag name (strip namespace prefix and attributes).
std::string_view localTagName(std::string_view rawTag) {
    size_t b = 0;
    while (b < rawTag.size() && (rawTag[b] == '/' || rawTag[b] == ' ' || rawTag[b] == '\t')) ++b;
    size_t e = b;
    while (e < rawTag.size() && rawTag[e] != ' ' && rawTag[e] != '\t' &&
           rawTag[e] != '\r' && rawTag[e] != '\n' && rawTag[e] != '/' && rawTag[e] != '>') {
        ++e;
    }
    auto full = rawTag.substr(b, e - b);
    auto colon = full.rfind(':');
    return colon == std::string_view::npos ? full : full.substr(colon + 1);
}

// Stream profile XML one tag at a time, halting immediately at </SSIDConfig> or before
// <MSM>/<security>/<sharedKey>. Never materializes the full profile XML string.
void extractSsidsFromProfileXml(const wchar_t* xml, std::vector<std::string>& out) {
    if (!xml) return;
    bool inSsidConfig = false;
    bool inSsid = false;
    bool hasHex = false;
    bool hasName = false;
    std::string hexText;
    std::string nameText;
    std::string captureTag;

    size_t start = 0;
    for (size_t end = 0; end < 16384u; ++end) {
        if (xml[end] == L'\0') break;
        if (xml[end] != L'>') continue;
        std::string chunk = wideToUtf8(std::wstring_view(xml + start, end + 1u - start));
        start = end + 1u;
        if (chunk.find("<!DOCTYPE") != std::string::npos || chunk.find("<!ENTITY") != std::string::npos) {
            return;
        }
        auto lt = chunk.rfind('<');
        if (lt == std::string::npos) continue;
        std::string_view textBefore(chunk.data(), lt);
        std::string_view tagBody(chunk.data() + lt + 1, chunk.size() - lt - 2);
        if (tagBody.empty() || tagBody[0] == '?' || tagBody[0] == '!') continue;

        bool isClose = (tagBody[0] == '/');
        bool isSelfClose = (!isClose && tagBody.back() == '/');
        auto name = localTagName(tagBody);

        if (name == "MSM" || name == "security" || name == "sharedKey") {
            return;
        }
        if (!isClose && name == "SSIDConfig") {
            inSsidConfig = true;
            continue;
        }
        if (isClose && name == "SSIDConfig") {
            return;
        }
        if (!inSsidConfig) continue;

        if (!isClose && !isSelfClose && name == "SSID") {
            inSsid = true;
            hasHex = false;
            hasName = false;
            hexText.clear();
            nameText.clear();
            captureTag.clear();
            continue;
        }
        if (isClose && name == "SSID" && inSsid) {
            if (hasHex) {
                std::string decoded;
                if (decodeHexBytes(hexText, decoded)) out.push_back(std::move(decoded));
            } else if (hasName) {
                out.push_back(unescapeXml(nameText));
            }
            inSsid = false;
            captureTag.clear();
            continue;
        }
        if (!inSsid) continue;

        if (!isClose && !isSelfClose && (name == "hex" || name == "name")) {
            captureTag.assign(name);
        } else if (isClose && name == captureTag) {
            if (name == "hex") {
                hasHex = true;
                hexText.assign(textBefore);
            } else if (name == "name") {
                hasName = true;
                nameText.assign(textBefore);
            }
            captureTag.clear();
        }
    }
}

struct SavedEntry {
    std::string ssid;
    bool current = false;
};

std::vector<SavedEntry> collectSavedNetworks() {
    WlanApi api;
    if (!api.load()) return {};

    DWORD negotiated = 0;
    HANDLE handle = nullptr;
    if (api.openHandle(2, nullptr, &negotiated, &handle) != ERROR_SUCCESS || !handle) {
        return {};
    }

    // Preserve insertion order for non-current profiles while keeping current ones first.
    std::vector<std::string> order;
    std::map<std::string, bool> saved;

    PVOID rawIfaces = nullptr;
    if (api.enumInterfaces(handle, nullptr, &rawIfaces) == ERROR_SUCCESS && rawIfaces) {
        auto* list = static_cast<WlanInterfaceInfoList*>(rawIfaces);
        DWORD ifaceCount = std::min<DWORD>(list->count, 32u);
        for (DWORD i = 0; i < ifaceCount; ++i) {
            const auto& iface = list->items[i];
            std::wstring activeProfile;
            std::string currentSsid;

            if (iface.state == kWlanStateConnected) {
                DWORD dataSize = 0;
                PVOID rawConn = nullptr;
                if (api.queryInterface(handle, &iface.guid, kWlanIntfOpcodeCurrentConnection,
                                       nullptr, &dataSize, &rawConn, nullptr) == ERROR_SUCCESS && rawConn) {
                    if (dataSize >= sizeof(WlanConnectionPrefix)) {
                        const auto* conn = static_cast<const WlanConnectionPrefix*>(rawConn);
                        if (conn->state == kWlanStateConnected && conn->ssidLength > 0 && conn->ssidLength <= 32u) {
                            std::string candidate(reinterpret_cast<const char*>(conn->ssid), conn->ssidLength);
                            if (isValidUtf8(candidate)) {
                                activeProfile = boundedWide(conn->profile, 256u);
                                currentSsid = std::move(candidate);
                            }
                        }
                    }
                    api.freeMemory(rawConn);
                }
            }

            PVOID rawProfiles = nullptr;
            if (api.getProfileList(handle, &iface.guid, nullptr, &rawProfiles) == ERROR_SUCCESS && rawProfiles) {
                auto* plist = static_cast<WlanProfileInfoList*>(rawProfiles);
                DWORD profCount = std::min<DWORD>(plist->count, 256u);
                for (DWORD p = 0; p < profCount; ++p) {
                    std::wstring profName = boundedWide(plist->items[p].name, 256u);
                    if (profName.empty()) continue;

                    if (!activeProfile.empty() && profName == activeProfile && isValidWifiSsid(currentSsid)) {
                        if (saved.find(currentSsid) == saved.end()) order.push_back(currentSsid);
                        saved[currentSsid] = true;
                        continue;
                    }

                    // Always start with zero flags. Never ask for a plaintext key.
                    DWORD flags = 0;
                    LPWSTR xml = nullptr;
                    if (api.getProfile(handle, &iface.guid, profName.c_str(), nullptr, &xml, &flags, nullptr) == ERROR_SUCCESS && xml) {
                        std::vector<std::string> ssids;
                        extractSsidsFromProfileXml(xml, ssids);
                        api.freeMemory(xml);
                        for (const auto& ssid : ssids) {
                            if (isValidWifiSsid(ssid) && saved.find(ssid) == saved.end()) {
                                order.push_back(ssid);
                                saved[ssid] = false;
                            }
                        }
                    }
                }
                api.freeMemory(rawProfiles);
            }
        }
        api.freeMemory(rawIfaces);
    }

    api.closeHandle(handle, nullptr);

    std::vector<SavedEntry> result;
    for (const auto& ssid : order) {
        if (saved[ssid]) result.push_back({ssid, true});
    }
    for (const auto& ssid : order) {
        if (!saved[ssid]) result.push_back({ssid, false});
    }
    if (result.size() > 64u) result.resize(64u);
    return result;
}

}  // namespace

int runWifiNetworks() {
    auto networks = collectSavedNetworks();
    std::string out = "{\"networks\":[";
    for (size_t i = 0; i < networks.size(); ++i) {
        if (i > 0) out.push_back(',');
        out += "{\"ssid\":";
        out += jsonQuote(networks[i].ssid);
        out += ",\"current\":";
        out += networks[i].current ? "true" : "false";
        out += ",\"saved\":true}";
    }
    out += "],\"security\":\"unknown\",\"currentHidden\":false,\"keychainAvailable\":false,\"autoWifiAvailable\":false}\n";
    writeAllHandle(GetStdHandle(STD_OUTPUT_HANDLE), out.data(), out.size());
    return 0;
}

}  // namespace openpocket
