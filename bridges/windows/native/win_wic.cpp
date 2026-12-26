#include "win_wic.hpp"

#include <objidl.h>
#include <oaidl.h>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>

namespace pocket_use {
namespace {

constexpr size_t kMaxJpegBytes = 1048576u;
constexpr size_t kMaxPhotoBytes = 25u * 1024u * 1024u;
constexpr uint64_t kMaxPixels = 2359296ULL;

inline uint8_t clampByte(int v) noexcept {
    return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

bool parseStrictDouble(const char* text, double& out) {
    if (!text || !*text) return false;
    char* end = nullptr;
    double val = std::strtod(text, &end);
    if (!end || *end != '\0' || !std::isfinite(val)) return false;
    out = val;
    return true;
}

bool readIStreamBytes(IStream* stream, std::vector<uint8_t>& out, size_t maxBytes) {
    out.clear();
    if (!stream) return false;
    LARGE_INTEGER zero{};
    ULARGE_INTEGER endPos{};
    if (FAILED(stream->Seek(zero, STREAM_SEEK_CUR, &endPos))) return false;
    if (endPos.QuadPart == 0 || endPos.QuadPart > maxBytes) return false;
    const size_t total = static_cast<size_t>(endPos.QuadPart);
    if (FAILED(stream->Seek(zero, STREAM_SEEK_SET, nullptr))) return false;
    out.resize(total);
    size_t offset = 0;
    while (offset < total) {
        ULONG toRead = static_cast<ULONG>(std::min<size_t>(total - offset, 65536u));
        ULONG got = 0;
        if (FAILED(stream->Read(out.data() + offset, toRead, &got)) || got == 0) {
            out.clear();
            return false;
        }
        offset += got;
    }
    return true;
}

}  // namespace

bool WicEncoder::init() {
    if (factory_) return true;
    HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                  __uuidof(IWICImagingFactory), factory_.putVoid());
    return SUCCEEDED(hr) && static_cast<bool>(factory_);
}

void WicEncoder::reset() {
    factory_.reset();
    bgrScratch_.clear();
}

bool WicEncoder::encodeBgr24ToJpeg(const uint8_t* bgr,
                                   uint32_t width,
                                   uint32_t height,
                                   uint32_t stride,
                                   float quality,
                                   std::vector<uint8_t>& outJpeg) {
    outJpeg.clear();
    if (!factory_ && !init()) return false;
    if (!bgr || width < 16 || height < 16 || stride < width * 3u) return false;

    ComPtr<IStream> stream;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put()))) return false;

    ComPtr<IWICBitmapEncoder> encoder;
    if (FAILED(factory_->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, encoder.put()))) return false;
    if (FAILED(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache))) return false;

    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> props;
    if (FAILED(encoder->CreateNewFrame(frame.put(), props.put()))) return false;

    if (props) {
        PROPBAG2 option{};
        option.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
        VARIANT var{};
        var.vt = VT_R4;
        var.fltVal = quality;
        (void)props->Write(1, &option, &var);
    }

    if (FAILED(frame->Initialize(props.get()))) return false;
    if (FAILED(frame->SetSize(width, height))) return false;

    WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat24bppBGR;
    if (FAILED(frame->SetPixelFormat(&pixelFormat))) return false;
    if (!IsEqualGUID(pixelFormat, GUID_WICPixelFormat24bppBGR)) return false;

    const UINT bufSize = stride * height;
    if (FAILED(frame->WritePixels(height, stride, bufSize, const_cast<BYTE*>(bgr)))) return false;
    if (FAILED(frame->Commit())) return false;
    if (FAILED(encoder->Commit())) return false;

    if (!readIStreamBytes(stream.get(), outJpeg, kMaxJpegBytes)) return false;
    if (outJpeg.size() < 4u || outJpeg[0] != 0xFFu || outJpeg[1] != 0xD8u ||
        outJpeg[outJpeg.size() - 2u] != 0xFFu || outJpeg[outJpeg.size() - 1u] != 0xD9u) {
        outJpeg.clear();
        return false;
    }
    return true;
}

bool WicEncoder::encodeNv12(const uint8_t* yPlane,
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
                            uint8_t outLumaGrid[144]) {
    if (!yPlane || !uvPlane || srcWidth < 16 || srcHeight < 16) return false;
    if (yStride < srcWidth || uvStride < srcWidth) return false;
    if (cropX >= srcWidth || cropY >= srcHeight) return false;
    const uint32_t w = std::min(cropW, srcWidth - cropX);
    const uint32_t h = std::min(cropH, srcHeight - cropY);
    if (w < 16 || h < 16 || static_cast<uint64_t>(w) * h > kMaxPixels) return false;

    // 1. Compute 16x9 area-averaged luma grid directly from the Y plane.
    for (uint32_t gy = 0; gy < 9u; ++gy) {
        const uint32_t y0 = cropY + (gy * h) / 9u;
        const uint32_t y1 = std::max(y0 + 1u, cropY + ((gy + 1u) * h) / 9u);
        for (uint32_t gx = 0; gx < 16u; ++gx) {
            const uint32_t x0 = cropX + (gx * w) / 16u;
            const uint32_t x1 = std::max(x0 + 1u, cropX + ((gx + 1u) * w) / 16u);
            uint64_t sum = 0;
            uint64_t count = 0;
            for (uint32_t py = y0; py < y1; ++py) {
                const uint8_t* row = yPlane + static_cast<size_t>(py) * yStride;
                for (uint32_t px = x0; px < x1; ++px) {
                    sum += row[px];
                }
                count += (x1 - x0);
            }
            outLumaGrid[gy * 16u + gx] = static_cast<uint8_t>(count > 0 ? (sum / count) : 0);
        }
    }

    // 2. Determine target dimensions (longest edge capped at maxEdge, even dimensions).
    uint32_t dstW = w;
    uint32_t dstH = h;
    const uint32_t longest = std::max(w, h);
    if (maxEdge >= 16 && longest > maxEdge) {
        const double scale = static_cast<double>(maxEdge) / static_cast<double>(longest);
        dstW = std::max<uint32_t>(16u, static_cast<uint32_t>(std::lround(w * scale)) & ~1u);
        dstH = std::max<uint32_t>(16u, static_cast<uint32_t>(std::lround(h * scale)) & ~1u);
    }

    const uint32_t dstStride = (dstW * 3u + 3u) & ~3u;
    bgrScratch_.resize(static_cast<size_t>(dstStride) * dstH);

    // BT.709 coefficients for HD (>= 720p), BT.601 for SD.
    const bool hd = (w >= 1280u || h >= 720u);
    const int kRV = hd ? 459 : 409;
    const int kGU = hd ? 55 : 100;
    const int kGV = hd ? 136 : 208;
    const int kBU = hd ? 541 : 516;

    const uint32_t maxSrcX = cropX + w - 1u;
    const uint32_t maxSrcY = cropY + h - 1u;
    const uint32_t uvMaxX = (srcWidth / 2u) - 1u;
    const uint32_t uvMaxY = (srcHeight / 2u) - 1u;

    for (uint32_t dy = 0; dy < dstH; ++dy) {
        const double fy = static_cast<double>(cropY) + ((static_cast<double>(dy) + 0.5) * h) / dstH - 0.5;
        const uint32_t sy0 = static_cast<uint32_t>(std::clamp(static_cast<int>(std::floor(fy)),
                                                              static_cast<int>(cropY), static_cast<int>(maxSrcY)));
        const uint32_t sy1 = std::min(sy0 + 1u, maxSrcY);
        const int wy = static_cast<int>(std::clamp((fy - static_cast<double>(sy0)) * 256.0, 0.0, 256.0));
        const int wy0 = 256 - wy;

        const uint8_t* yRow0 = yPlane + static_cast<size_t>(sy0) * yStride;
        const uint8_t* yRow1 = yPlane + static_cast<size_t>(sy1) * yStride;
        const uint32_t uvy = std::min(sy0 >> 1, uvMaxY);
        const uint8_t* uvRow = uvPlane + static_cast<size_t>(uvy) * uvStride;
        uint8_t* dstRow = bgrScratch_.data() + static_cast<size_t>(dy) * dstStride;

        for (uint32_t dx = 0; dx < dstW; ++dx) {
            const double fx = static_cast<double>(cropX) + ((static_cast<double>(dx) + 0.5) * w) / dstW - 0.5;
            const uint32_t sx0 = static_cast<uint32_t>(std::clamp(static_cast<int>(std::floor(fx)),
                                                                  static_cast<int>(cropX), static_cast<int>(maxSrcX)));
            const uint32_t sx1 = std::min(sx0 + 1u, maxSrcX);
            const int wx = static_cast<int>(std::clamp((fx - static_cast<double>(sx0)) * 256.0, 0.0, 256.0));
            const int wx0 = 256 - wx;

            const int y00 = yRow0[sx0];
            const int y01 = yRow0[sx1];
            const int y10 = yRow1[sx0];
            const int y11 = yRow1[sx1];
            const int yVal = ((y00 * wx0 + y01 * wx) * wy0 + (y10 * wx0 + y11 * wx) * wy + 32768) >> 16;

            const uint32_t uvx = std::min(sx0 >> 1, uvMaxX);
            const int uVal = uvRow[uvx * 2u];
            const int vVal = uvRow[uvx * 2u + 1u];

            const int c = std::max(0, yVal - 16);
            const int d = uVal - 128;
            const int e = vVal - 128;

            const int r = (298 * c + kRV * e + 128) >> 8;
            const int g = (298 * c - kGU * d - kGV * e + 128) >> 8;
            const int b = (298 * c + kBU * d + 128) >> 8;

            dstRow[dx * 3u + 0u] = clampByte(b);
            dstRow[dx * 3u + 1u] = clampByte(g);
            dstRow[dx * 3u + 2u] = clampByte(r);
        }
    }

    return encodeBgr24ToJpeg(bgrScratch_.data(), dstW, dstH, dstStride, quality, outJpeg);
}

bool WicEncoder::cropJpeg(const uint8_t* jpegData,
                          size_t jpegSize,
                          double x,
                          double y,
                          double width,
                          double height,
                          float quality,
                          std::vector<uint8_t>& outJpeg,
                          bool photo) {
    outJpeg.clear();
    if (!jpegData || jpegSize < 4u || jpegSize > (photo ? kMaxPhotoBytes : kMaxJpegBytes)) return false;
    const bool jpeg = jpegData[0] == 0xFFu && jpegData[1] == 0xD8u;
    const bool tiff = (jpegData[0] == 73u && jpegData[1] == 73u && jpegData[2] == 42u && jpegData[3] == 0u) ||
                      (jpegData[0] == 77u && jpegData[1] == 77u && jpegData[2] == 0u && jpegData[3] == 42u);
    if (!jpeg && !(photo && tiff)) return false;
    if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(width) || !std::isfinite(height) ||
        x < 0.0 || y < 0.0 || width < 0.05 || height < 0.05 || width > 1.0 || height > 1.0 ||
        x + width > 1.001 || y + height > 1.001) {
        return false;
    }
    if (!factory_ && !init()) return false;

    ComPtr<IWICStream> inStream;
    if (FAILED(factory_->CreateStream(inStream.put()))) return false;
    if (FAILED(inStream->InitializeFromMemory(const_cast<BYTE*>(jpegData), static_cast<DWORD>(jpegSize)))) {
        return false;
    }

    ComPtr<IWICBitmapDecoder> decoder;
    if (FAILED(factory_->CreateDecoderFromStream(inStream.get(), nullptr,
                                                 WICDecodeMetadataCacheOnDemand, decoder.put()))) {
        return false;
    }
    ComPtr<IWICBitmapFrameDecode> frame;
    if (FAILED(decoder->GetFrame(0, frame.put()))) return false;

    UINT iw = 0, ih = 0;
    if (FAILED(frame->GetSize(&iw, &ih))) return false;
    if (iw < 16u || ih < 16u || iw > 16384u || ih > 16384u ||
        static_cast<uint64_t>(iw) * ih > (photo ? 100000000ULL : kMaxPixels)) return false;

    const int px = std::clamp(static_cast<int>(std::floor(x * static_cast<double>(iw))), 0, static_cast<int>(iw) - 16);
    const int py = std::clamp(static_cast<int>(std::floor(y * static_cast<double>(ih))), 0, static_cast<int>(ih) - 16);
    const int pw = std::clamp(static_cast<int>(std::ceil(width * static_cast<double>(iw))), 16, static_cast<int>(iw) - px);
    const int ph = std::clamp(static_cast<int>(std::ceil(height * static_cast<double>(ih))), 16, static_cast<int>(ih) - py);

    ComPtr<IWICBitmapClipper> clipper;
    if (FAILED(factory_->CreateBitmapClipper(clipper.put()))) return false;
    WICRect clipRect{px, py, pw, ph};
    if (FAILED(clipper->Initialize(frame.get(), &clipRect))) return false;

    ComPtr<IWICBitmapSource> source;
    UINT outW = static_cast<UINT>(pw);
    UINT outH = static_cast<UINT>(ph);

    const UINT maxEdge = photo ? 2048u : 960u;
    if (std::max(outW, outH) > maxEdge) {
        const double scale = static_cast<double>(maxEdge) / static_cast<double>(std::max(outW, outH));
        outW = std::max<UINT>(16u, static_cast<UINT>(std::lround(outW * scale)));
        outH = std::max<UINT>(16u, static_cast<UINT>(std::lround(outH * scale)));
        ComPtr<IWICBitmapScaler> scaler;
        if (FAILED(factory_->CreateBitmapScaler(scaler.put()))) return false;
        if (FAILED(scaler->Initialize(clipper.get(), outW, outH, WICBitmapInterpolationModeFant))) return false;
        if (FAILED(scaler.as(source))) return false;
    } else {
        if (FAILED(clipper.as(source))) return false;
    }

    ComPtr<IWICFormatConverter> converter;
    if (FAILED(factory_->CreateFormatConverter(converter.put()))) return false;
    if (FAILED(converter->Initialize(source.get(), GUID_WICPixelFormat24bppBGR,
                                     WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom))) {
        return false;
    }

    const uint32_t stride = (outW * 3u + 3u) & ~3u;
    bgrScratch_.resize(static_cast<size_t>(stride) * outH);
    if (FAILED(converter->CopyPixels(nullptr, stride, static_cast<UINT>(bgrScratch_.size()), bgrScratch_.data()))) {
        return false;
    }
    if (encodeBgr24ToJpeg(bgrScratch_.data(), outW, outH, stride, quality, outJpeg)) return true;
    if (photo) {
        for (float q : {0.72f, 0.52f, 0.35f, 0.20f}) {
            if (encodeBgr24ToJpeg(bgrScratch_.data(), outW, outH, stride, q, outJpeg)) return true;
        }
    }
    return false;
}

int runCropCli(const char* sx, const char* sy, const char* sw, const char* sh, bool photo) {
    if (!isPipeStdio()) return 2;
    double x = 0, y = 0, w = 0, h = 0;
    if (!parseStrictDouble(sx, x) || !parseStrictDouble(sy, y) ||
        !parseStrictDouble(sw, w) || !parseStrictDouble(sh, h)) {
        return 2;
    }

    std::vector<uint8_t> input;
    if (!readStdinAllBounded(input, photo ? kMaxPhotoBytes : kMaxJpegBytes) || input.size() < 4u) return 1;

    HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);
    int code = 1;
    {
        WicEncoder wic;
        std::vector<uint8_t> output;
        if (wic.cropJpeg(input.data(), input.size(), x, y, w, h, 0.88f, output, photo)) {
            if (writeAllHandle(GetStdHandle(STD_OUTPUT_HANDLE), output.data(), output.size())) {
                code = 0;
            }
        }
    }
    if (comInit) CoUninitialize();
    return code;
}

}  // namespace pocket_use
