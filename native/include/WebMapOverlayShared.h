#pragma once

#include <windows.h>
#include <cstdint>

namespace webmap_overlay {

constexpr uint32_t kFrameMagic = 0x314F4D57;   // WMO1
constexpr uint32_t kControlMagic = 0x31434D57; // WMC1
constexpr uint32_t kSharedVersion = 1;
constexpr uint32_t kSlotCount = 2;
constexpr uint32_t kMaxCaptureWidth = 1024;
constexpr uint32_t kMaxCaptureHeight = 1024;
constexpr uint32_t kMaxCaptureStride = kMaxCaptureWidth * 4;
constexpr uint32_t kMaxFrameBytes = kMaxCaptureStride * kMaxCaptureHeight;

constexpr wchar_t kFrameMappingName[] = L"Local\\WebMapOverlayFrameV1";
constexpr wchar_t kControlMappingName[] = L"Local\\WebMapOverlayControlV1";

struct SharedFrameSlot {
    volatile LONG64 sequence;
    uint32_t width;
    uint32_t height;
    uint32_t stride;
    uint32_t size;
    uint8_t pixels[kMaxFrameBytes];
};

struct SharedFrameHeader {
    uint32_t magic;
    uint32_t version;
    uint32_t headerSize;
    uint32_t slotSize;
    volatile LONG publishedSlot;
    volatile LONG64 latestSequence;
};

struct SharedFrameMap {
    SharedFrameHeader header;
    SharedFrameSlot slots[kSlotCount];
};

enum class OverlayAnchor : uint32_t {
    BottomLeft = 0,
    TopLeft = 1,
    TopRight = 2,
    BottomRight = 3,
};

struct SharedControl {
    uint32_t magic;
    uint32_t version;
    uint32_t size;
    volatile LONG sequence;
    uint32_t visible;
    uint32_t gameActive;
    uint32_t anchor;
    float ratio;
    float opacity;
};

// Ally markers. The atlas (looks) is written only when it changes, the positions every time.
constexpr uint32_t kMarkersMagic = 0x314D4D57; // WMM1
constexpr uint32_t kMarkersVersion = 1;
constexpr uint32_t kMaxMarkers = 64;
constexpr uint32_t kMarkerAtlasSize = 1024;
constexpr uint32_t kMarkerAtlasBytes = kMarkerAtlasSize * kMarkerAtlasSize * 4;
// Never leave old markers in the game after the overlay has stopped.
constexpr LONG64 kMarkersTimeoutMs = 500;
#ifndef WEBMAP_OVERLAY_MARKERS_MAPPING
#define WEBMAP_OVERLAY_MARKERS_MAPPING L"Local\\WebMapOverlayMarkersV1"
#endif
constexpr wchar_t kMarkersMappingName[] = WEBMAP_OVERLAY_MARKERS_MAPPING;

// Where the hook finds the camera of the game. The overlay looks these up, see game-camera.js.
struct MarkerCameraSource {
    uint32_t processId; // the addresses are only valid in this process
    uint32_t reserved;
    uint64_t application;
    uint64_t stateVtable;
    uint64_t cameraVtable;
    uint32_t stateOffset;
    uint32_t viewOffset;
    uint32_t cameraOffset;
    uint32_t fovOffset;
};

struct MarkerEntry {
    double position[3]; // game coordinates (metres) at updatedAt
    float velocity[3];  // metres per second
    float anchorX;      // the point of the image that is put on the position (pixels)
    float anchorY;
    uint32_t left;      // place in the atlas (pixels)
    uint32_t top;
    uint32_t width;
    uint32_t height;
    uint32_t reserved;
};

struct MarkerPositions {
    LONG64 updatedAt;     // QueryPerformanceCounter
    MarkerCameraSource camera;
    uint32_t atlasSerial; // the atlas these positions belong to
    uint32_t count;
    MarkerEntry entries[kMaxMarkers];
};
static_assert(sizeof(MarkerCameraSource) == 48 && sizeof(MarkerEntry) == 64, "marker-writer.js writes these by hand");

struct MarkerAtlas {
    volatile LONG serial; // 0 while it is being written
    uint32_t width;
    uint32_t height;
    uint32_t reserved;
    uint8_t pixels[kMarkerAtlasBytes]; // RGBA, straight alpha, rows are width * 4 bytes
};

struct SharedMarkers {
    uint32_t magic;
    uint32_t version;
    uint32_t size;
    uint32_t lastSerial;        // never reused, also after the overlay restarts
    volatile LONG64 hookTick;   // GetTickCount64 of the last frame seen by the hook
    volatile LONG64 sequence;   // odd while the positions are being written
    MarkerPositions positions;
    MarkerAtlas atlases[2];
};

inline bool IsValidMarkersMap(const SharedMarkers* map) {
    return map && map->magic == kMarkersMagic && map->version == kMarkersVersion && map->size == sizeof(SharedMarkers);
}

inline bool IsValidMarkerAtlas(uint32_t width, uint32_t height) {
    return width != 0 && height != 0 && width <= kMarkerAtlasSize && height <= kMarkerAtlasSize;
}

inline bool IsValidFrame(uint32_t width, uint32_t height, uint32_t stride, uint32_t size) {
    if (width == 0 || height == 0 || width > kMaxCaptureWidth || height > kMaxCaptureHeight) return false;
    if (stride < width * 4 || stride > kMaxCaptureStride) return false;
    if (size == 0 || size > kMaxFrameBytes || size != stride * height) return false;
    return true;
}

} // namespace webmap_overlay
