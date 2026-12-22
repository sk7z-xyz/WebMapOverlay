#pragma once

// Draws the ally markers. The caller saves and restores the GL state and sets the matrices.
// Uses the function types of WebMapOverlaySharedFrameTest.cpp, so include it after them.

static HANDLE g_markersMapping = nullptr;
static SharedMarkers* g_markersView = nullptr;
static ULONGLONG g_markersNextOpen = 0;
static uint8_t* g_markerPixels = nullptr;
static uint32_t g_markerAtlasWidth = 0;
static uint32_t g_markerAtlasHeight = 0;
static uint32_t g_markerAtlasSerial = 0;
static MarkerPositions g_markerPositions{};
static double g_markerAge = 0.0; // seconds since the positions were written

struct MarkerCamera {
    double right[3];
    double up[3];
    double forward[3];
    double position[3];
    double halfHeight; // tan(vertical field of view / 2)
};
static MarkerCamera g_markerCamera{};

struct MarkerContextTexture {
    HGLRC context;
    GLuint texture;
    uint32_t uploadedSerial;
};
static MarkerContextTexture g_markerTextures[kMaxContextTextures]{};

static bool EnsureMarkersMapping(ULONGLONG now) {
    if (g_markersView) return IsValidMarkersMap(g_markersView);
    if (now < g_markersNextOpen) return false;
    g_markersNextOpen = now + 500;
    constexpr DWORD kAccess = FILE_MAP_READ | FILE_MAP_WRITE;
    if (!g_markersMapping) g_markersMapping = OpenFileMappingW(kAccess, FALSE, kMarkersMappingName);
    if (!g_markersMapping) return false;
    g_markersView = static_cast<SharedMarkers*>(MapViewOfFile(g_markersMapping, kAccess, 0, 0, sizeof(SharedMarkers)));
    if (!g_markersView) {
        CloseHandle(g_markersMapping);
        g_markersMapping = nullptr;
        return false;
    }
    return IsValidMarkersMap(g_markersView);
}

static bool ReadMarkerPositions(MarkerPositions& positions) {
    for (int attempt = 0; attempt < 3; ++attempt) {
        const LONG64 first = InterlockedCompareExchange64(&g_markersView->sequence, 0, 0);
        if (first & 1) continue;
        CopyMemory(&positions, &g_markersView->positions, sizeof(positions));
        MemoryBarrier();
        if (InterlockedCompareExchange64(&g_markersView->sequence, 0, 0) == first) return positions.count <= kMaxMarkers;
    }
    return false;
}

static bool ReadMarkerAtlas(uint32_t serial) {
    if (!g_markerPixels) {
        g_markerPixels = static_cast<uint8_t*>(VirtualAlloc(nullptr, kMarkerAtlasBytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE));
        if (!g_markerPixels) return false;
    }
    for (MarkerAtlas& atlas : g_markersView->atlases) {
        if (static_cast<uint32_t>(InterlockedCompareExchange(&atlas.serial, 0, 0)) != serial) continue;
        const uint32_t width = atlas.width;
        const uint32_t height = atlas.height;
        if (!IsValidMarkerAtlas(width, height)) return false;
        // If it changes while copying, the copy is not used.
        g_markerAtlasSerial = 0;
        CopyMemory(g_markerPixels, atlas.pixels, static_cast<size_t>(width) * height * 4);
        MemoryBarrier();
        if (static_cast<uint32_t>(InterlockedCompareExchange(&atlas.serial, 0, 0)) != serial) return false;
        g_markerAtlasWidth = width;
        g_markerAtlasHeight = height;
        g_markerAtlasSerial = serial;
        return true;
    }
    return false;
}

static double Dot(const double* a, const double* b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// mm_camera_perspective: +8 double[4][4] (right, up, forward, position), +fovOffset float (radians, vertical).
// The game updates, renders and swaps on this thread, in this order. So at the swap this is exactly the camera
// that the frame was rendered with.
static bool ReadMarkerCameraUnsafe(const MarkerCameraSource& source, MarkerCamera& camera) {
    const uint8_t* state = *reinterpret_cast<const uint8_t* const*>(source.application + source.stateOffset);
    if (!state || *reinterpret_cast<const uint64_t*>(state) != source.stateVtable) return false;
    const uint8_t* view = *reinterpret_cast<const uint8_t* const*>(state + source.viewOffset);
    if (!view) return false;
    const uint8_t* object = view + source.cameraOffset;
    if (*reinterpret_cast<const uint64_t*>(object) != source.cameraVtable) return false;
    double matrix[4][4];
    CopyMemory(matrix, object + 8, sizeof(matrix));
    CopyMemory(camera.right, matrix[0], sizeof(camera.right));
    CopyMemory(camera.up, matrix[1], sizeof(camera.up));
    CopyMemory(camera.forward, matrix[2], sizeof(camera.forward));
    CopyMemory(camera.position, matrix[3], sizeof(camera.position));
    const float fov = *reinterpret_cast<const float*>(object + source.fovOffset);
    if (!(fov >= 0.005f && fov <= 3.0f)) return false;
    camera.halfHeight = tan(fov / 2.0);
    // Written so that NaN is refused as well.
    const double* axes[3] = { camera.right, camera.up, camera.forward };
    for (int index = 0; index < 3; ++index) {
        if (!(fabs(Dot(axes[index], axes[index]) - 1.0) <= 0.01)) return false;
        if (!(fabs(Dot(axes[index], axes[(index + 1) % 3])) <= 0.01)) return false;
        if (!(fabs(camera.position[index]) <= 1e6)) return false;
    }
    return true;
}

static bool ReadMarkerCamera(const MarkerCameraSource& source, MarkerCamera& camera) {
    if (source.processId != GetCurrentProcessId() || !source.application) return false;
    __try {
        return ReadMarkerCameraUnsafe(source, camera);
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return false;
    }
}

// Position on the screen as a fraction, 0,0 is the top left. False if it is behind the camera or off the screen.
static bool ProjectMarker(const MarkerEntry& entry, double aspect, double& x, double& y) {
    constexpr double kMinDepth = 0.5;
    constexpr double kMargin = 0.02;
    double offset[3];
    for (int axis = 0; axis < 3; ++axis) {
        offset[axis] = entry.position[axis] + entry.velocity[axis] * g_markerAge - g_markerCamera.position[axis];
    }
    const double depth = Dot(offset, g_markerCamera.forward);
    if (!(depth > kMinDepth)) return false;
    const double scale = g_markerCamera.halfHeight * depth;
    x = 0.5 + Dot(offset, g_markerCamera.right) / (scale * aspect) / 2.0;
    y = 0.5 - Dot(offset, g_markerCamera.up) / scale / 2.0;
    return x >= -kMargin && x <= 1.0 + kMargin && y >= -kMargin && y <= 1.0 + kMargin;
}

// True if there is something to draw. Positions and pixels are only used as a pair with the same serial.
static bool PrepareMarkers() {
    const ULONGLONG now = GetTickCount64();
    if (!EnsureMarkersMapping(now)) return false;
    InterlockedExchange64(&g_markersView->hookTick, static_cast<LONG64>(now));
    static MarkerPositions next;
    if (ReadMarkerPositions(next)
        && (next.count == 0 || next.atlasSerial == g_markerAtlasSerial || (next.atlasSerial != 0 && ReadMarkerAtlas(next.atlasSerial)))) {
        g_markerPositions = next;
    }
    if (g_markerPositions.count == 0 || g_markerAtlasSerial == 0 || g_markerPositions.atlasSerial != g_markerAtlasSerial) return false;
    LARGE_INTEGER counter, frequency;
    QueryPerformanceCounter(&counter);
    QueryPerformanceFrequency(&frequency);
    const double age = static_cast<double>(counter.QuadPart - g_markerPositions.updatedAt) / static_cast<double>(frequency.QuadPart);
    if (!(age >= -0.1 && age * 1000.0 <= static_cast<double>(kMarkersTimeoutMs))) return false;
    // Do not run away with the last speed if the overlay is late.
    constexpr double kMaxPrediction = 0.1;
    g_markerAge = age < 0.0 ? 0.0 : (age > kMaxPrediction ? kMaxPrediction : age);
    return ReadMarkerCamera(g_markerPositions.camera, g_markerCamera);
}

static void ReleaseMarkerMemory() {
    if (g_markersView) UnmapViewOfFile(g_markersView);
    if (g_markersMapping) CloseHandle(g_markersMapping);
    if (g_markerPixels) VirtualFree(g_markerPixels, 0, MEM_RELEASE);
    g_markersView = nullptr;
    g_markersMapping = nullptr;
    g_markerPixels = nullptr;
    g_markersNextOpen = 0;
    g_markerAtlasSerial = 0;
    g_markerPositions.count = 0;
}

static MarkerContextTexture* FindMarkerTexture(HGLRC context) {
    for (MarkerContextTexture& item : g_markerTextures) if (item.context == context) return &item;
    for (MarkerContextTexture& item : g_markerTextures) {
        if (!item.context) {
            item.context = context;
            return &item;
        }
    }
    return nullptr;
}

struct MarkerGl {
    GlGenTextures genTextures;
    GlBindTexture bindTexture;
    GlTexParameteri texParameteri;
    GlTexImage2D texImage;
    GlTexSubImage2D texSubImage;
    GlBlendFunc blendFunc;
    GlColor4f color;
    GlBegin begin;
    GlEnd end;
    GlTexCoord2f texCoord;
    GlVertex2f vertex;
};

static void DrawMarkers(const MarkerGl& gl, HGLRC context, const GLint viewport[4]) {
    MarkerContextTexture* target = FindMarkerTexture(context);
    if (!target) return;
    if (!target->texture) {
        gl.genTextures(1, &target->texture);
        if (!target->texture) return;
        gl.bindTexture(GL_TEXTURE_2D, target->texture);
        // Pixels are copied 1:1, so no filtering.
        gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        gl.texImage(GL_TEXTURE_2D, 0, GL_RGBA, kMarkerAtlasSize, kMarkerAtlasSize, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
    } else {
        gl.bindTexture(GL_TEXTURE_2D, target->texture);
    }
    if (target->uploadedSerial != g_markerAtlasSerial) {
        gl.texSubImage(GL_TEXTURE_2D, 0, 0, 0, static_cast<GLsizei>(g_markerAtlasWidth), static_cast<GLsizei>(g_markerAtlasHeight),
            GL_RGBA, GL_UNSIGNED_BYTE, g_markerPixels);
        target->uploadedSerial = g_markerAtlasSerial;
    }
    gl.blendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
    gl.color(1.0f, 1.0f, 1.0f, 1.0f);
    constexpr GLfloat kTexel = 1.0f / static_cast<GLfloat>(kMarkerAtlasSize);
    gl.begin(GL_QUADS);
    for (uint32_t index = 0; index < g_markerPositions.count; ++index) {
        const MarkerEntry& entry = g_markerPositions.entries[index];
        double x = 0.0, y = 0.0;
        if (!ProjectMarker(entry, static_cast<double>(viewport[2]) / viewport[3], x, y)) continue;
        // NaN also fails these comparisons.
        if (!(entry.anchorX >= 0.0f && entry.anchorX <= kMarkerAtlasSize && entry.anchorY >= 0.0f && entry.anchorY <= kMarkerAtlasSize)) continue;
        if (entry.width == 0 || entry.height == 0 || entry.width > g_markerAtlasWidth || entry.height > g_markerAtlasHeight
            || entry.left > g_markerAtlasWidth - entry.width || entry.top > g_markerAtlasHeight - entry.height) continue;
        // Snap to whole pixels to keep the text sharp.
        const GLint fromLeft = static_cast<GLint>(floor(x * viewport[2] - entry.anchorX + 0.5));
        const GLint fromTop = static_cast<GLint>(floor(y * viewport[3] - entry.anchorY + 0.5));
        const GLfloat left = static_cast<GLfloat>(viewport[0] + fromLeft);
        const GLfloat top = static_cast<GLfloat>(viewport[1] + viewport[3] - fromTop);
        const GLfloat right = left + entry.width;
        const GLfloat bottom = top - entry.height;
        const GLfloat u0 = entry.left * kTexel;
        const GLfloat v0 = entry.top * kTexel;
        const GLfloat u1 = (entry.left + entry.width) * kTexel;
        const GLfloat v1 = (entry.top + entry.height) * kTexel;
        gl.texCoord(u0, v1); gl.vertex(left, bottom);
        gl.texCoord(u1, v1); gl.vertex(right, bottom);
        gl.texCoord(u1, v0); gl.vertex(right, top);
        gl.texCoord(u0, v0); gl.vertex(left, top);
    }
    gl.end();
}
