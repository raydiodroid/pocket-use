#pragma once

#include "win_common.hpp"

#include <wincodec.h>

#include <cstdint>
#include <vector>

namespace pocket_use {

class WicEncoder {
public:
    WicEncoder() = default;
    ~WicEncoder() = default;

    WicEncoder(const WicEncoder&) = delete;
    WicEncoder& operator=(const WicEncoder&) = delete;

    bool init();
    void reset();

    // Convert decoded NV12 frame (with optional display crop rect) into:
    //  - 144-byte 16x9 area-averaged luma grid (from Y plane)
    //  - JPEG capped at maxEdge longest side (even dims) in memory (<= 1 MiB)
    bool encodeNv12(const uint8_t* yPlane,
                    size_t yStride,
                    const uint8_t* uvPlane,
                    size_t uvStride,
                    uint32_t srcWidth,
                    uint32_t srcHeight,
                    uint32_t cropX,
                    uint32_t cropY,
                    uint32_t cropW,
                    uint32_t cropH,
                    uint32_t maxEdge,
                    float quality,
                    std::vector<uint8_t>& outJpeg,
                    uint8_t outLumaGrid[144]);

    // Decode raw JPEG from memory, crop normalized [x, y, width, height], and re-encode JPEG.
    bool cropJpeg(const uint8_t* jpegData,
                  size_t jpegSize,
                  double x,
                  double y,
                  double width,
                  double height,
                  float quality,
                  std::vector<uint8_t>& outJpeg,
                  bool photo = false);

private:
    bool encodeBgr24ToJpeg(const uint8_t* bgr,
                           uint32_t width,
                           uint32_t height,
                           uint32_t stride,
                           float quality,
                           std::vector<uint8_t>& outJpeg);

    ComPtr<IWICImagingFactory> factory_;
    std::vector<uint8_t> bgrScratch_;
};

// --crop <x> <y> <width> <height>: read raw JPEG on stdin pipe, write cropped JPEG to stdout pipe.
int runCropCli(const char* sx, const char* sy, const char* sw, const char* sh, bool photo = false);

}  // namespace pocket_use
