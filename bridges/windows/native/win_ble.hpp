#pragma once

#include <string>

namespace pocket_use {

// --select-camera: active 4-second WinRT BLE advertisement scan for Pocket candidates.
int runSelectCamera();

// --private-ble <12-hex-addr>: JSON-line GATT RPC worker on stdin/stdout pipes.
int runPrivateBle(const std::string& macHex);

}  // namespace pocket_use
