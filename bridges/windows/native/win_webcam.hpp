#pragma once

#include <cstdint>
#include <optional>
#include <string_view>

// These predicates are shared by the capture worker and the offline contract
// tests. No system headers, permissions or USB devices are needed to run them.
namespace pocket_use::webcam {

struct Profile {
    std::uint32_t shortEdge;
    std::uint32_t fps;
    bool audio;

    constexpr bool accepts(std::uint32_t width, std::uint32_t height,
                           std::uint32_t numerator, std::uint32_t denominator) const {
        const auto longEdge = shortEdge == 720u ? 1280u : 1920u;
        // UVC advertises frame intervals in whole 100 ns ticks. Allow at
        // most one tick of error around 1/30 s, without accepting 29.97 fps.
        const auto n = static_cast<std::uint64_t>(numerator);
        const auto d = static_cast<std::uint64_t>(denominator);
        const auto a = 10000000u * d * 30u;
        const auto b = 10000000u * n;
        const auto delta = a > b ? a - b : b - a;
        return (shortEdge == 720u || shortEdge == 1080u) && (fps == 25u || fps == 30u) &&
               ((width == longEdge && height == shortEdge) ||
                (height == longEdge && width == shortEdge)) &&
               d != 0u && (fps * d == n || (fps == 30u && delta <= n * 30u));
    }
};

inline std::optional<Profile> parseProfile(std::string_view resolution,
                                           std::string_view rate,
                                           std::string_view audio) {
    if ((resolution != "720p" && resolution != "1080p") ||
        (rate != "25" && rate != "30") || (audio != "silent" && audio != "audio"))
        return std::nullopt;
    return Profile{resolution == "720p" ? 720u : 1080u, rate == "25" ? 25u : 30u, audio == "audio"};
}

inline bool startsWithAscii(std::wstring_view value, std::wstring_view prefix) {
    if (value.size() <= prefix.size() || value.find(L'\0') != std::wstring_view::npos) return false;
    for (std::size_t i = 0; i < prefix.size(); ++i) {
        wchar_t c = value[i];
        if (c >= L'A' && c <= L'Z') c = static_cast<wchar_t>(c - L'A' + L'a');
        if (c != prefix[i]) return false;
    }
    return true;
}

// Reject RNDIS (0020), virtual cameras and adjacent IDs. Also check the
// configuration manager's instance ID before activating any media source.
inline bool isPocketVideoLink(std::wstring_view link) {
    return startsWithAscii(link, L"\\\\?\\usb#vid_2ca3&pid_0023&mi_00#") ||
           startsWithAscii(link, L"\\\\?\\usb#vid_2ca3&pid_0023#");
}

inline bool isPocketVideoInstance(std::wstring_view id) {
    return startsWithAscii(id, L"usb\\vid_2ca3&pid_0023&mi_00\\") ||
           startsWithAscii(id, L"usb\\vid_2ca3&pid_0023\\");
}

enum class Axis { Pan, Tilt, Roll, Zoom };

inline constexpr bool allowed(Axis axis, std::int64_t value) {
    switch (axis) {
        case Axis::Pan: return value >= -35 && value <= 215;
        case Axis::Tilt: return value >= -90 && value <= 90;
        case Axis::Roll: return value >= -30 && value <= 30;
        case Axis::Zoom: return value >= 100 && value <= 400;
    }
    return false;
}

// Camera control drivers normally expose degrees. Some expose the UVC raw
// arc-second values for pan/tilt. Never guess a scale from a target alone.
struct Range {
    std::int32_t low;
    std::int32_t high;
    std::int32_t step;

    constexpr int scale(Axis axis) const {
        if (step < 1 || low >= high) return 0;
        if (axis == Axis::Zoom) return low == 100 && high == 400 ? 1 : 0;
        if (axis == Axis::Pan && low == -126000 && high == 774000) return 3600;
        if (axis == Axis::Tilt && low == -324000 && high == 324000) return 3600;
        return low >= -360 && high <= 360 && low <= 0 && high >= 0 ? 1 : 0;
    }

    constexpr std::optional<std::int32_t> encode(Axis axis, std::int64_t value) const {
        const int factor = scale(axis);
        if (!factor || !allowed(axis, value)) return std::nullopt;
        const auto raw = value * factor;
        if (raw < low || raw > high || (raw - low) % step != 0) return std::nullopt;
        return static_cast<std::int32_t>(raw);
    }

    // Readings can fall between command steps. Preserve fractional degrees
    // from raw UVC drivers and normalize degree-based drivers to arcseconds.
    constexpr std::optional<std::int32_t> readback(Axis axis, std::int32_t raw) const {
        const int factor = scale(axis);
        if (!factor || raw < low || raw > high) return std::nullopt;
        if (factor == 3600) return raw;  // scale() requires the exact Pocket 3 limits
        if (!allowed(axis, raw)) return std::nullopt;
        if (axis == Axis::Pan || axis == Axis::Tilt) return raw * 3600;
        return raw;
    }
};

// Device timestamps and WASAPI position timestamps are in 100 ns QPC units.
// A fresh media source is created after each pause. Samples carrying a
// pre-open timestamp may still be returned by a shared system capture stack.
constexpr bool currentCapture(std::uint64_t stamp, std::uint64_t fence, std::uint64_t now) {
    return stamp > fence && stamp <= now && (now - stamp) <= 30000000u;
}

// A decoder may strip the camera timestamp and rebase PTS to zero. Arrival
// time is usable on initial acquisition only. At a privacy boundary require
// a native timestamp in the trusted clock domain, even on a reopened source.
constexpr std::uint64_t videoStamp(std::optional<std::uint64_t> device, std::int64_t pts,
                                   unsigned generation, std::uint64_t fence,
                                   std::uint64_t now, std::uint64_t last) {
    std::uint64_t stamp = 0;
    if (device) stamp = *device;
    else if (pts > 0 && currentCapture(static_cast<std::uint64_t>(pts), fence, now))
        stamp = static_cast<std::uint64_t>(pts);
    else if (generation == 0u) stamp = now;
    // Wire timestamps are rounded to the nearest microsecond.
    return currentCapture(stamp, fence, now) && stamp > last && stamp - last >= 10u ? stamp : 0u;
}

inline bool policySelfTest() {
    const auto profile = parseProfile("1080p", "30", "silent");
    const Range pan{-126000, 774000, 3600};
    const Range tilt{-60, 60, 2};
    const Range zoom{100, 400, 1};
    return profile && !profile->audio && profile->accepts(1080, 1920, 30000, 1000) &&
           profile->accepts(1920, 1080, 10000000, 333333) &&
           profile->accepts(1920, 1080, 10000000, 333334) &&
           !profile->accepts(1920, 1080, 10000000, 333332) &&
           !profile->accepts(1920, 1080, 10000000, 333335) &&
           !profile->accepts(1920, 1080, 30000, 1001) &&
           !profile->accepts(1280, 720, 30, 1) && !profile->accepts(1920, 1080, 30, 0) &&
           !profile->accepts(1920, 1080, 60, 1) &&
           !parseProfile("4K", "30", "audio") && !parseProfile("720p", "25", "default") &&
           isPocketVideoLink(L"\\\\?\\USB#VID_2CA3&PID_0023&MI_00#test") &&
           isPocketVideoInstance(L"USB\\VID_2CA3&PID_0023&MI_00\\test") &&
           !isPocketVideoLink(L"\\\\?\\USB#VID_2CA3&PID_0020&MI_00#test") &&
           !isPocketVideoLink(L"\\\\?\\USB#VID_2CA3&PID_00230#test") &&
           !isPocketVideoInstance(L"SWD\\VID_2CA3&PID_0023\\test") &&
           pan.encode(Axis::Pan, -35) == -126000 && pan.encode(Axis::Pan, 215) == 774000 &&
           !pan.encode(Axis::Pan, -36) && !tilt.encode(Axis::Tilt, 61) &&
           !tilt.encode(Axis::Tilt, 1) && tilt.encode(Axis::Tilt, 2) == 2 &&
           !allowed(Axis::Roll, 31) && !allowed(Axis::Roll, -31) &&
           zoom.encode(Axis::Zoom, 400) == 400 && !zoom.encode(Axis::Zoom, 401) &&
           pan.readback(Axis::Pan, -360) == -360 && !pan.readback(Axis::Pan, 774001) &&
           Range{-324000, 324000, 3600}.readback(Axis::Tilt, -31680) == -31680 &&
           tilt.readback(Axis::Tilt, -7) == -25200 && !tilt.readback(Axis::Tilt, 61) &&
           Range{-35, 215, 1}.readback(Axis::Pan, 215) == 774000 &&
           !Range{-360, 360, 1}.readback(Axis::Pan, -36) &&
           Range{-30, 30, 1}.readback(Axis::Roll, -1) == -1 &&
           !Range{-90, 90, 1}.readback(Axis::Roll, 31) &&
           zoom.readback(Axis::Zoom, 104) == 104 && !zoom.readback(Axis::Zoom, 99) &&
           !Range{100, 400, 0}.readback(Axis::Zoom, 100) &&
           currentCapture(101, 100, 105) && !currentCapture(99, 100, 105) &&
           !currentCapture(100, 100, 105) && !currentCapture(106, 100, 105) &&
           videoStamp(std::nullopt, 0, 0, 100, 150, 0) == 150 &&
           videoStamp(std::nullopt, 0, 2, 100, 150, 0) == 0 &&
           videoStamp(std::nullopt, 99, 2, 100, 150, 0) == 0 &&
           videoStamp(99, 140, 2, 100, 150, 0) == 0 &&
           videoStamp(140, 0, 2, 100, 150, 135) == 0 &&
           videoStamp(140, 0, 2, 100, 150, 110) == 140 &&
           videoStamp(std::nullopt, 140, 2, 100, 150, 110) == 140;
}

}  // namespace pocket_use::webcam

namespace pocket_use {
int runWebcam(const char* resolution, const char* rate, const char* audio);
int runWebcamSelfTest();
}  // namespace pocket_use
