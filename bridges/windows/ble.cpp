// Build with an installed Windows SDK containing C++/WinRT. Only inherited pipes are accepted.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Devices.Bluetooth.h>
#include <winrt/Windows.Devices.Bluetooth.Advertisement.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.Devices.Bluetooth.GenericAttributeProfile.h>
#include <winrt/Windows.Security.Cryptography.h>
#include <atomic>
#include <map>
#include <iomanip>
#include <sstream>
#include <thread>
#include <chrono>
#include <cctype>
#include <cmath>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>

using namespace winrt;
using namespace Windows::Data::Json;
using namespace Windows::Devices::Bluetooth;
using namespace Windows::Devices::Bluetooth::GenericAttributeProfile;
using Windows::Security::Cryptography::CryptographicBuffer;
using Windows::Storage::Streams::IBuffer;
using Properties = GattCharacteristicProperties;
using NotifyMode = GattClientCharacteristicConfigurationDescriptorValue;

static std::mutex outputMutex;
static void emit(std::string const& message) {
    std::lock_guard lock(outputMutex);
    std::cout << message << '\n' << std::flush;
}
static void require(bool value) { if (!value) throw hresult_invalid_argument(); }
static double nowMs() {
    LARGE_INTEGER ticks{}, frequency{};
    require(QueryPerformanceCounter(&ticks) && QueryPerformanceFrequency(&frequency));
    return double(ticks.QuadPart) * 1000.0 / double(frequency.QuadPart);
}
static double receivedMs(GattValueChangedEventArgs const& e) {
    const auto now = nowMs();
    FILETIME stamp{}; GetSystemTimePreciseAsFileTime(&stamp);
    ULARGE_INTEGER wall{}; wall.LowPart=stamp.dwLowDateTime; wall.HighPart=stamp.dwHighDateTime;
    const auto received=e.Timestamp().time_since_epoch().count();
    if (received<=0 || uint64_t(received)>wall.QuadPart) return -1;
    const auto age = wall.QuadPart - uint64_t(received);
    return age>600000000ULL ? -1 : now - double(age)/10000.0;
}
static guid uuid(uint32_t n) { return {n,0,0x1000,{0x80,0,0,0x80,0x5f,0x9b,0x34,0xfb}}; }
static uint64_t address(std::string const& value) {
    require(value.size()==12 && value.find_first_not_of("0123456789abcdefABCDEF")==value.npos);
    const auto number=std::stoull(value,nullptr,16); require(number!=0); return number;
}
static bool has(GattCharacteristic const& c, Properties flag) {
    return (uint32_t(c.CharacteristicProperties()) & uint32_t(flag)) != 0;
}

static bool isPocketCandidate(hstring const& raw) {
    std::string normalized;
    for (unsigned char c : to_string(raw)) {
        if (c < 128 && std::isalnum(c)) normalized += static_cast<char>(std::tolower(c));
    }
    return normalized.find("pocket3") != std::string::npos ||
           normalized.find("pocket4") != std::string::npos ||
           normalized.find("osmopocket") != std::string::npos;
}

struct Lease {
    BluetoothLEDevice device{nullptr};
    GattDeviceService service{nullptr};
    GattSession session{nullptr};
    GattCharacteristic rx{nullptr}, tx{nullptr};
    event_token rxToken{}, txToken{}, lostToken{};
    bool armed=false;
    std::shared_ptr<std::atomic<bool>> alive=std::make_shared<std::atomic<bool>>(true);
    ~Lease() {
        alive->store(false);
        try { if(rxToken.value) rx.ValueChanged(rxToken); } catch (...) {}
        try { if(txToken.value) tx.ValueChanged(txToken); } catch (...) {}
        try { if(lostToken.value) device.ConnectionStatusChanged(lostToken); } catch (...) {}
        try { if(service) service.Close(); } catch (...) {}
        try { if(session) session.Close(); } catch (...) {}
        try { if(device) device.Close(); } catch (...) {}
    }
    void subscribe(GattCharacteristic const& c, event_token& token, char const* channel, bool required) {
        auto mode=has(c,Properties::Notify)?NotifyMode::Notify:
            has(c,Properties::Indicate)?NotifyMode::Indicate:NotifyMode::None;
        if(mode==NotifyMode::None) { require(!required); return; }
        token=c.ValueChanged([guard=alive,channel](auto const&,GattValueChangedEventArgs const& e) noexcept {
            try {
                auto const at=receivedMs(e);
                if(!guard->load() || at<0 || e.CharacteristicValue().Length()>4096) return;
                auto bytes=to_string(CryptographicBuffer::EncodeToBase64String(e.CharacteristicValue()));
                if(guard->load()) emit(std::string("{\"event\":\"notification\",\"channel\":\"")+channel+
                    "\",\"atMs\":"+std::to_string(at)+",\"bytes\":\""+bytes+"\"}");
            } catch (...) { if(guard->exchange(false)) emit("{\"lost\":true}"); }
        });
        require(c.WriteClientCharacteristicConfigurationDescriptorAsync(mode).get()==GattCommunicationStatus::Success);
    }
    void connect(uint64_t addr) {
        device=BluetoothLEDevice::FromBluetoothAddressAsync(addr).get();
        require(device && device.BluetoothAddress()==addr);
        require(isPocketCandidate(device.Name()));
        auto result=device.GetGattServicesForUuidAsync(uuid(0xfff0),BluetoothCacheMode::Uncached).get();
        require(result.Status()==GattCommunicationStatus::Success && result.Services().Size()==1);
        service=result.Services().GetAt(0); session=service.Session(); require(bool(session));
        auto characteristic=[&](uint32_t n) {
            auto r=service.GetCharacteristicsForUuidAsync(uuid(n),BluetoothCacheMode::Uncached).get();
            require(r.Status()==GattCommunicationStatus::Success && r.Characteristics().Size()==1);
            return r.Characteristics().GetAt(0);
        };
        rx=characteristic(0xfff4); tx=characteristic(0xfff5);
        require(has(rx,Properties::Write) && (has(tx,Properties::Write)||has(tx,Properties::WriteWithoutResponse)));
        lostToken=device.ConnectionStatusChanged([guard=alive](auto const& d,auto const&) noexcept {
            try {
                if(d.ConnectionStatus()==BluetoothConnectionStatus::Disconnected && guard->exchange(false)) emit("{\"lost\":true}");
            } catch (...) { if(guard->exchange(false)) emit("{\"lost\":true}"); }
        });
        subscribe(rx,rxToken,"FFF4",true); subscribe(tx,txToken,"FFF5",false);
        require(alive->load() && device.ConnectionStatus()==BluetoothConnectionStatus::Connected);
    }
    void write(GattCharacteristic const& c, IBuffer const& bytes, GattWriteOption mode) {
        const auto mtu=session.MaxPduSize();
        require(alive->load() && mtu>=4 && bytes.Length()>0 && bytes.Length()<=1023 && bytes.Length()<=uint32_t(mtu-3));
        require(c.WriteValueAsync(bytes,mode).get()==GattCommunicationStatus::Success && alive->load());
    }
    void arm() {
        if(!armed) {
            write(rx,CryptographicBuffer::DecodeFromBase64String(L"AQA="),GattWriteOption::WriteWithResponse);
            armed=true;
        }
    }
    void payload(hstring const& text) {
        require(armed && text.size()<=1364);
        write(tx,CryptographicBuffer::DecodeFromBase64String(text),
              has(tx,Properties::Write)?GattWriteOption::WriteWithResponse:GattWriteOption::WriteWithoutResponse);
    }
};

static int listCandidates() {
    using namespace Windows::Devices::Bluetooth::Advertisement;
    struct Candidate { hstring name; int16_t rssi; };
    struct Results { std::mutex lock; std::map<uint64_t,Candidate> entries; };
    auto found=std::make_shared<Results>();
    BluetoothLEAdvertisementWatcher watcher;
    watcher.ScanningMode(BluetoothLEScanningMode::Active);
    auto token=watcher.Received([found](auto const&,BluetoothLEAdvertisementReceivedEventArgs const& e) noexcept {
        try {
            auto name=e.Advertisement().LocalName();
            if(!isPocketCandidate(name)) return;
            const auto rssi=e.RawSignalStrengthInDBm();
            std::lock_guard lock(found->lock);
            if(found->entries.size()<128 && name.size()<=128) found->entries[e.BluetoothAddress()]={name,rssi};
        } catch (...) {}
    });
    watcher.Start();
    std::this_thread::sleep_for(std::chrono::seconds(4));
    watcher.Stop(); watcher.Received(token);
    Windows::Data::Json::JsonArray rows;
    std::lock_guard lock(found->lock);
    for(auto const& [addr,entry]:found->entries) {
        std::ostringstream id; id << std::hex << std::setw(12) << std::setfill('0') << addr;
        JsonObject row; row.Insert(L"id",Windows::Data::Json::JsonValue::CreateStringValue(to_hstring(id.str())));
        row.Insert(L"name",Windows::Data::Json::JsonValue::CreateStringValue(entry.name));
        if(entry.rssi>=-127 && entry.rssi<=20) row.Insert(L"rssi",Windows::Data::Json::JsonValue::CreateNumberValue(double(entry.rssi)));
        rows.Append(row);
    }
    emit(to_string(rows.Stringify())); return 0;
}

int main(int argc, char** argv) {
    if(GetFileType(GetStdHandle(STD_INPUT_HANDLE))!=FILE_TYPE_PIPE ||
       GetFileType(GetStdHandle(STD_OUTPUT_HANDLE))!=FILE_TYPE_PIPE) return 2;
    try {
        init_apartment(apartment_type::multi_threaded);
        if(argc==2 && std::string(argv[1])=="--select-camera") return listCandidates();
        if(argc!=3 || std::string(argv[1])!="--private-ble") return 2;
        auto selected=address(argv[2]); std::unique_ptr<Lease> lease; uint64_t last=0; char buf[4097];
        while(std::cin.getline(buf,sizeof(buf))) {
            uint64_t id=0; bool ok=false, terminal=false;
            try {
                auto j=JsonObject::Parse(to_hstring(buf)); auto n=j.GetNamedNumber(L"id");
                require(n>double(last) && n<=9007199254740991.0 && n==std::floor(n)); id=last=uint64_t(n);
                auto op=j.GetNamedString(L"op");
                if(op==L"ble.connect") {
                    require(!lease && address(to_string(j.GetNamedString(L"deviceId")))==selected);
                    lease=std::make_unique<Lease>(); lease->connect(selected);
                } else if(op==L"ble.disconnect") { lease.reset(); terminal=true; }
                else {
                    require(lease && lease->alive->load());
                    if(op==L"ble.arm") lease->arm();
                    else if(op==L"ble.write") lease->payload(j.GetNamedString(L"bytes"));
                    else require(false);
                }
                ok=true;
            } catch (...) { lease.reset(); terminal=true; }
            emit("{\"id\":"+std::to_string(id)+",\"ok\":"+(ok?"true}":"false}"));
            if(terminal) break;
        }
        return 0;
    } catch (...) { return 2; }
}
