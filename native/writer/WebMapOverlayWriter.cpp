#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <algorithm>
#include <cstdint>
#include <cstring>
#include "../include/WebMapOverlayShared.h"

using namespace webmap_overlay;

static HANDLE g_frameMapping = nullptr;
static SharedFrameMap* g_frameView = nullptr;
static HANDLE g_controlMapping = nullptr;
static SharedControl* g_controlView = nullptr;
static HANDLE g_markersMapping = nullptr;
static SharedMarkers* g_markersView = nullptr;

static bool EnsureFrameMapping() {
    if (!g_frameMapping) {
        g_frameMapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0,
            static_cast<DWORD>(sizeof(SharedFrameMap)), kFrameMappingName);
    }
    if (!g_frameView && g_frameMapping) {
        g_frameView = static_cast<SharedFrameMap*>(MapViewOfFile(g_frameMapping, FILE_MAP_ALL_ACCESS, 0, 0, 0));
    }
    if (!g_frameView) return false;
    if (g_frameView->header.magic != kFrameMagic || g_frameView->header.version != kSharedVersion) {
        ZeroMemory(g_frameView, sizeof(SharedFrameMap));
        g_frameView->header.magic = kFrameMagic;
        g_frameView->header.version = kSharedVersion;
        g_frameView->header.headerSize = sizeof(SharedFrameHeader);
        g_frameView->header.slotSize = sizeof(SharedFrameSlot);
        InterlockedExchange(&g_frameView->header.publishedSlot, -1);
    }
    return true;
}

static bool EnsureControlMapping() {
    if (!g_controlMapping) {
        g_controlMapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0,
            static_cast<DWORD>(sizeof(SharedControl)), kControlMappingName);
    }
    if (!g_controlView && g_controlMapping) {
        g_controlView = static_cast<SharedControl*>(MapViewOfFile(g_controlMapping, FILE_MAP_ALL_ACCESS, 0, 0, 0));
    }
    if (!g_controlView) return false;
    if (g_controlView->magic != kControlMagic || g_controlView->version != kSharedVersion) {
        ZeroMemory(g_controlView, sizeof(SharedControl));
        g_controlView->magic = kControlMagic;
        g_controlView->version = kSharedVersion;
        g_controlView->size = sizeof(SharedControl);
        InterlockedExchange(&g_controlView->sequence, 1);
    }
    return true;
}

static bool EnsureMarkersMapping() {
    if (!g_markersMapping) {
        g_markersMapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0,
            static_cast<DWORD>(sizeof(SharedMarkers)), kMarkersMappingName);
    }
    if (!g_markersView && g_markersMapping) {
        g_markersView = static_cast<SharedMarkers*>(MapViewOfFile(g_markersMapping, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(SharedMarkers)));
    }
    if (!g_markersView) return false;
    if (!IsValidMarkersMap(g_markersView)) {
        ZeroMemory(g_markersView, sizeof(SharedMarkers));
        g_markersView->version = kMarkersVersion;
        g_markersView->size = sizeof(SharedMarkers);
        MemoryBarrier();
        g_markersView->magic = kMarkersMagic;
    }
    return true;
}

extern "C" __declspec(dllexport) int WmoInitialize() {
    return EnsureFrameMapping() && EnsureControlMapping() ? 1 : 0;
}

extern "C" __declspec(dllexport) int WmoWriteFrame(const void* data, uint32_t size, uint32_t width, uint32_t height, uint32_t stride) {
    if (!data || !IsValidFrame(width, height, stride, size) || !EnsureFrameMapping()) return 0;
    LONG published = InterlockedCompareExchange(&g_frameView->header.publishedSlot, 0, 0);
    int slotIndex = published == 0 ? 1 : 0;
    if (published < 0 || published >= static_cast<LONG>(kSlotCount)) slotIndex = 0;
    SharedFrameSlot& slot = g_frameView->slots[slotIndex];
    LONG64 sequence = InterlockedIncrement64(&slot.sequence);
    if ((sequence & 1) == 0) sequence = InterlockedIncrement64(&slot.sequence);
    for (uint32_t row = 0; row < height; ++row) {
        std::memcpy(slot.pixels + static_cast<size_t>(row) * stride,
            static_cast<const uint8_t*>(data) + static_cast<size_t>(row) * stride, stride);
    }
    slot.width = width;
    slot.height = height;
    slot.stride = stride;
    slot.size = size;
    MemoryBarrier();
    InterlockedIncrement64(&slot.sequence);
    InterlockedExchange64(&g_frameView->header.latestSequence, sequence + 1);
    InterlockedExchange(&g_frameView->header.publishedSlot, slotIndex);
    return 1;
}

extern "C" __declspec(dllexport) int WmoWriteControl(uint32_t visible, float ratio, float opacity, uint32_t anchor, uint32_t gameActive) {
    if (!EnsureControlMapping()) return 0;
    g_controlView->visible = visible ? 1u : 0u;
    g_controlView->gameActive = gameActive ? 1u : 0u;
    g_controlView->anchor = anchor <= 3 ? anchor : 0;
    g_controlView->ratio = std::clamp(ratio, 0.10f, 0.80f);
    g_controlView->opacity = std::clamp(opacity, 0.0f, 1.0f);
    MemoryBarrier();
    InterlockedIncrement(&g_controlView->sequence);
    return 1;
}

extern "C" __declspec(dllexport) int WmoResetControl() {
    return WmoWriteControl(0, 0.30f, 0.90f, 0, 0);
}

// Call the marker functions from one thread only.
extern "C" __declspec(dllexport) int WmoInitializeMarkers() {
    return EnsureMarkersMapping() ? 1 : 0;
}

// Returns the serial to pass to WmoWriteMarkers, 0 on failure.
extern "C" __declspec(dllexport) uint32_t WmoWriteMarkerAtlas(const void* pixels, uint32_t size, uint32_t width, uint32_t height) {
    if (!pixels || !IsValidMarkerAtlas(width, height) || size != width * height * 4 || !EnsureMarkersMapping()) return 0;
    // Never write to the atlas that the published positions use.
    const LONG current = static_cast<LONG>(g_markersView->positions.atlasSerial);
    MarkerAtlas& atlas = g_markersView->atlases[current != 0 && g_markersView->atlases[0].serial == current ? 1 : 0];
    uint32_t serial = (g_markersView->lastSerial + 1) & 0x7FFFFFFF;
    if (serial == 0) serial = 1;
    InterlockedExchange(&atlas.serial, 0);
    atlas.width = width;
    atlas.height = height;
    std::memcpy(atlas.pixels, pixels, size);
    g_markersView->lastSerial = serial;
    InterlockedExchange(&atlas.serial, static_cast<LONG>(serial));
    return serial;
}

extern "C" __declspec(dllexport) int WmoWriteMarkers(uint32_t atlasSerial, const void* camera, const void* entries, uint32_t size, uint32_t count) {
    if (!camera || count > kMaxMarkers || size < count * sizeof(MarkerEntry) || (count && !entries) || !EnsureMarkersMapping()) return 0;
    LONG64 sequence = InterlockedIncrement64(&g_markersView->sequence);
    // Keep odd = writing even if a previous overlay died in the middle of a write.
    if ((sequence & 1) == 0) InterlockedIncrement64(&g_markersView->sequence);
    MarkerPositions& positions = g_markersView->positions;
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    positions.updatedAt = now.QuadPart;
    std::memcpy(&positions.camera, camera, sizeof(positions.camera));
    positions.atlasSerial = atlasSerial;
    positions.count = count;
    if (count) std::memcpy(positions.entries, entries, count * sizeof(MarkerEntry));
    InterlockedIncrement64(&g_markersView->sequence);
    return 1;
}

// Milliseconds since the hook last ran, -1 if it never ran.
extern "C" __declspec(dllexport) int WmoMarkersHookAge() {
    if (!EnsureMarkersMapping()) return -1;
    const LONG64 tick = InterlockedCompareExchange64(&g_markersView->hookTick, 0, 0);
    if (tick == 0) return -1;
    return static_cast<int>(std::clamp<LONG64>(static_cast<LONG64>(GetTickCount64()) - tick, 0, 0x7FFFFFFF));
}

BOOL APIENTRY DllMain(HMODULE, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_DETACH) {
        if (g_frameView) UnmapViewOfFile(g_frameView);
        if (g_frameMapping) CloseHandle(g_frameMapping);
        if (g_controlView) UnmapViewOfFile(g_controlView);
        if (g_controlMapping) CloseHandle(g_controlMapping);
        if (g_markersView) UnmapViewOfFile(g_markersView);
        if (g_markersMapping) CloseHandle(g_markersMapping);
    }
    return TRUE;
}
