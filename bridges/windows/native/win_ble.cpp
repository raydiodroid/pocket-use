#include "win_ble.hpp"
#include "win_common.hpp"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Devices.Bluetooth.Advertisement.h>
#include <winrt/Windows.Devices.Bluetooth.GenericAttributeProfile.h>
#include <winrt/Windows.Devices.Bluetooth.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Security.Cryptography.h>
#include <winrt/Windows.Storage.Streams.h>

#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <iomanip>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>

namespace pocket_use {
namespace {

using namespace winrt;
using namespace Windows::Data::Json;
using namespace Windows::Devices::Bluetooth;
using namespace Windows::Devices::Bluetooth::GenericAttributeProfile;
using Windows::Security::Cryptography::CryptographicBuffer;
using Windows::Storage::Streams::IBuffer;
using Properties = GattCharacteristicProperties;
using NotifyMode = GattClientCharacteristicConfigurationDescriptorValue;

std::mutex gBleOutputMutex;

void emitBleLine(const std::string& message) {
    std::lock_guard<std::mutex> lock(gBleOutputMutex);
    std::string line = message;
    line.push_back('\n');
    writeAllHandle(GetStdHandle(STD_OUTPUT_HANDLE), line.data(), line.size());
}

void requireBle(bool value) {
    if (!value) throw hresult_invalid_argument();
}

double receivedMs(const GattValueChangedEventArgs& e) {
    const auto now = nowMs();
    FILETIME stamp{};
    GetSystemTimePreciseAsFileTime(&stamp);
    ULARGE_INTEGER wall{};
    wall.LowPart = stamp.dwLowDateTime;
    wall.HighPart = stamp.dwHighDateTime;
    const auto received = e.Timestamp().time_since_epoch().count();
    if (received <= 0 || static_cast<uint64_t>(received) > wall.QuadPart) return -1.0;
    const auto age = wall.QuadPart - static_cast<uint64_t>(received);
    return age > 600000000ULL ? -1.0 : now - static_cast<double>(age) / 10000.0;
}

guid shortUuid(uint32_t n) {
    return {n, 0, 0x1000, {0x80, 0, 0, 0x80, 0x5f, 0x9b, 0x34, 0xfb}};
}

uint64_t parseMacAddress(const std::string& value) {
    requireBle(value.size() == 12u &&
               value.find_first_not_of("0123456789abcdefABCDEF") == std::string::npos);
    const auto number = std::stoull(value, nullptr, 16);
    requireBle(number != 0);
    return number;
}

bool hasProp(const GattCharacteristic& c, Properties flag) {
    return (static_cast<uint32_t>(c.CharacteristicProperties()) & static_cast<uint32_t>(flag)) != 0;
}

std::string normalizeName(const hstring& raw) {
    std::string normalized;
    for (unsigned char c : to_string(raw)) {
        if (c < 128 && std::isalnum(c)) {
            normalized += static_cast<char>(std::tolower(c));
        }
    }
    return normalized;
}

bool isPocketCandidate(const hstring& raw) {
    const auto name = normalizeName(raw);
    return name.find("pocket3") != std::string::npos ||
           name.find("pocket4") != std::string::npos ||
           name.find("osmopocket") != std::string::npos;
}

struct BleLease {
    BluetoothLEDevice device{nullptr};
    GattDeviceService service{nullptr};
    GattSession session{nullptr};
    GattCharacteristic rx{nullptr};
    GattCharacteristic tx{nullptr};
    event_token rxToken{};
    event_token txToken{};
    event_token lostToken{};
    bool armed = false;
    std::shared_ptr<std::atomic<bool>> alive = std::make_shared<std::atomic<bool>>(true);

    ~BleLease() {
        alive->store(false);
        try { if (rxToken.value) rx.ValueChanged(rxToken); } catch (...) {}
        try { if (txToken.value) tx.ValueChanged(txToken); } catch (...) {}
        try { if (lostToken.value) device.ConnectionStatusChanged(lostToken); } catch (...) {}
        try { if (service) service.Close(); } catch (...) {}
        try { if (session) session.Close(); } catch (...) {}
        try { if (device) device.Close(); } catch (...) {}
    }

    void subscribe(const GattCharacteristic& c, event_token& token, const char* channel, bool required) {
        auto mode = hasProp(c, Properties::Notify) ? NotifyMode::Notify
                  : hasProp(c, Properties::Indicate) ? NotifyMode::Indicate
                  : NotifyMode::None;
        if (mode == NotifyMode::None) {
            requireBle(!required);
            return;
        }
        token = c.ValueChanged([guard = alive, channel](const auto&, const GattValueChangedEventArgs& e) noexcept {
            try {
                const auto at = receivedMs(e);
                if (!guard->load() || at < 0.0 || e.CharacteristicValue().Length() > 4096u) return;
                auto bytes = to_string(CryptographicBuffer::EncodeToBase64String(e.CharacteristicValue()));
                if (guard->load()) {
                    emitBleLine(std::string("{\"event\":\"notification\",\"channel\":\"") + channel +
                                "\",\"atMs\":" + jsonDouble(at) + ",\"bytes\":\"" + bytes + "\"}");
                }
            } catch (...) {
                if (guard->exchange(false)) emitBleLine("{\"lost\":true}");
            }
        });
        requireBle(c.WriteClientCharacteristicConfigurationDescriptorAsync(mode).get() ==
                   GattCommunicationStatus::Success);
    }

    void connect(uint64_t addr) {
        device = BluetoothLEDevice::FromBluetoothAddressAsync(addr).get();
        requireBle(device && device.BluetoothAddress() == addr);
        requireBle(isPocketCandidate(device.Name()));

        auto result = device.GetGattServicesForUuidAsync(shortUuid(0xfff0), BluetoothCacheMode::Uncached).get();
        requireBle(result.Status() == GattCommunicationStatus::Success && result.Services().Size() == 1u);
        service = result.Services().GetAt(0);
        session = service.Session();
        requireBle(static_cast<bool>(session));

        auto getChar = [&](uint32_t n) {
            auto r = service.GetCharacteristicsForUuidAsync(shortUuid(n), BluetoothCacheMode::Uncached).get();
            requireBle(r.Status() == GattCommunicationStatus::Success && r.Characteristics().Size() == 1u);
            return r.Characteristics().GetAt(0);
        };
        rx = getChar(0xfff4);
        tx = getChar(0xfff5);
        requireBle(hasProp(rx, Properties::Write) &&
                   (hasProp(tx, Properties::Write) || hasProp(tx, Properties::WriteWithoutResponse)));

        lostToken = device.ConnectionStatusChanged([guard = alive](const auto& d, const auto&) noexcept {
            try {
                if (d.ConnectionStatus() == BluetoothConnectionStatus::Disconnected && guard->exchange(false)) {
                    emitBleLine("{\"lost\":true}");
                }
            } catch (...) {
                if (guard->exchange(false)) emitBleLine("{\"lost\":true}");
            }
        });

        subscribe(rx, rxToken, "FFF4", true);
        subscribe(tx, txToken, "FFF5", false);
        requireBle(alive->load() && device.ConnectionStatus() == BluetoothConnectionStatus::Connected);
    }

    void write(const GattCharacteristic& c, const IBuffer& bytes, GattWriteOption mode) {
        const auto mtu = session.MaxPduSize();
        requireBle(alive->load() && mtu >= 4u && bytes.Length() > 0u && bytes.Length() <= 1023u &&
                   bytes.Length() <= static_cast<uint32_t>(mtu - 3u));
        requireBle(c.WriteValueAsync(bytes, mode).get() == GattCommunicationStatus::Success && alive->load());
    }

    void arm() {
        if (!armed) {
            write(rx, CryptographicBuffer::DecodeFromBase64String(L"AQA="), GattWriteOption::WriteWithResponse);
            armed = true;
        }
    }

    void payload(const hstring& text) {
        requireBle(armed && text.size() <= 1364u);
        write(tx, CryptographicBuffer::DecodeFromBase64String(text),
              hasProp(tx, Properties::Write) ? GattWriteOption::WriteWithResponse
                                             : GattWriteOption::WriteWithoutResponse);
    }
};

}  // namespace

int runSelectCamera() {
    try {
        init_apartment(apartment_type::multi_threaded);
        using namespace Windows::Devices::Bluetooth::Advertisement;
        struct Candidate {
            std::string name;
            int16_t rssi;
        };
        struct Results {
            std::mutex lock;
            std::map<uint64_t, Candidate> entries;
        };
        auto found = std::make_shared<Results>();
        BluetoothLEAdvertisementWatcher watcher;
        watcher.ScanningMode(BluetoothLEScanningMode::Active);
        auto token = watcher.Received([found](const auto&, const BluetoothLEAdvertisementReceivedEventArgs& e) noexcept {
            try {
                auto name = e.Advertisement().LocalName();
                if (!isPocketCandidate(name)) return;
                const auto rssi = e.RawSignalStrengthInDBm();
                std::lock_guard<std::mutex> lock(found->lock);
                if (found->entries.size() < 128u && name.size() <= 128u) {
                    found->entries[e.BluetoothAddress()] = {to_string(name), rssi};
                }
            } catch (...) {}
        });
        watcher.Start();
        std::this_thread::sleep_for(std::chrono::seconds(4));
        watcher.Stop();
        watcher.Received(token);

        std::string out = "[";
        bool first = true;
        {
            std::lock_guard<std::mutex> lock(found->lock);
            for (const auto& [addr, entry] : found->entries) {
                if (!first) out.push_back(',');
                first = false;
                std::ostringstream id;
                id << std::hex << std::setw(12) << std::setfill('0') << addr;
                out += "{\"id\":";
                out += jsonQuote(id.str());
                out += ",\"name\":";
                out += jsonQuote(entry.name);
                if (entry.rssi >= -127 && entry.rssi <= 20) {
                    out += ",\"rssi\":";
                    out += std::to_string(entry.rssi);
                }
                out.push_back('}');
            }
        }
        out.push_back(']');
        emitBleLine(out);
        return 0;
    } catch (...) {
        return 2;
    }
}

int runPrivateBle(const std::string& macHex) {
    if (!isPipeStdio()) return 2;
    try {
        init_apartment(apartment_type::multi_threaded);
        const auto selected = parseMacAddress(macHex);
        std::unique_ptr<BleLease> lease;
        uint64_t last = 0;

        HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
        std::string buf;
        std::string line;
        while (readStdinLineBounded(hIn, buf, line, 4096u)) {
            uint64_t id = 0;
            bool ok = false;
            bool terminal = false;
            try {
                auto j = JsonObject::Parse(to_hstring(line));
                const auto n = j.GetNamedNumber(L"id");
                requireBle(n > static_cast<double>(last) && n <= 9007199254740991.0 && n == std::floor(n));
                id = last = static_cast<uint64_t>(n);
                const auto op = j.GetNamedString(L"op");
                if (op == L"ble.connect") {
                    requireBle(!lease && parseMacAddress(to_string(j.GetNamedString(L"deviceId"))) == selected);
                    lease = std::make_unique<BleLease>();
                    lease->connect(selected);
                } else if (op == L"ble.disconnect") {
                    lease.reset();
                    terminal = true;
                } else {
                    requireBle(lease && lease->alive->load());
                    if (op == L"ble.arm") {
                        lease->arm();
                    } else if (op == L"ble.write") {
                        lease->payload(j.GetNamedString(L"bytes"));
                    } else {
                        requireBle(false);
                    }
                }
                ok = true;
            } catch (...) {
                lease.reset();
                terminal = true;
            }
            emitBleLine("{\"id\":" + std::to_string(id) + ",\"ok\":" + (ok ? "true}" : "false}"));
            if (terminal) break;
        }
        return 0;
    } catch (...) {
        return 2;
    }
}

}  // namespace pocket_use
