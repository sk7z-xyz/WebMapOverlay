#include "TestMappings.h"
#define DllMain WriterDllMain
#include "../writer/WebMapOverlayWriter.cpp"
#include <GL/gl.h>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <limits>
#include <thread>
#include <vector>

bool InstallHookForTest(void (*beforeSwap)());
extern "C" int WmoShutdownHook();

static constexpr int kWidth = 800;
static constexpr int kHeight = 600;
static std::vector<uint8_t> g_screen(kWidth * kHeight * 4);
static int g_failures = 0;

static void Check(bool ok, const char* name) {
    std::printf("%s: %s\n", ok ? "ok" : "FAILED", name);
    if (!ok) ++g_failures;
}

static void Capture() {
    glPushClientAttrib(GL_CLIENT_PIXEL_STORE_BIT);
    glReadBuffer(GL_BACK);
    glReadPixels(0, 0, kWidth, kHeight, GL_RGBA, GL_UNSIGNED_BYTE, g_screen.data());
    glPopClientAttrib();
}

// x, y from the top left of the window.
static bool PixelIs(int x, int y, int red, int green, int blue, int tolerance = 2) {
    const uint8_t* pixel = &g_screen[static_cast<size_t>((kHeight - 1 - y) * kWidth + x) * 4];
    const bool ok = abs(pixel[0] - red) <= tolerance && abs(pixel[1] - green) <= tolerance && abs(pixel[2] - blue) <= tolerance;
    if (!ok) std::printf("  pixel %d,%d is %d,%d,%d instead of %d,%d,%d\n", x, y, pixel[0], pixel[1], pixel[2], red, green, blue);
    return ok;
}

static int CountColored() {
    int count = 0;
    for (size_t at = 0; at < g_screen.size(); at += 4) if (g_screen[at] || g_screen[at + 1] || g_screen[at + 2] != 51) ++count;
    return count;
}

static void Frame(HDC dc) {
    glDisable(GL_SCISSOR_TEST);
    glClearColor(0.0f, 0.0f, 0.2f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    SwapBuffers(dc);
}

struct Rgba { uint8_t red, green, blue, alpha; };

// Two sprites side by side: 20x10 with a different top half, and 30x40.
static uint32_t WriteAtlas(Rgba top, Rgba bottom, Rgba second) {
    constexpr uint32_t kAtlasWidth = 50, kAtlasHeight = 40;
    std::vector<Rgba> pixels(kAtlasWidth * kAtlasHeight, Rgba{ 255, 0, 255, 255 });
    for (uint32_t y = 0; y < kAtlasHeight; ++y) for (uint32_t x = 0; x < kAtlasWidth; ++x) {
        if (x >= 20) pixels[y * kAtlasWidth + x] = second;
        else if (y < 10) pixels[y * kAtlasWidth + x] = y < 5 ? top : bottom;
    }
    return WmoWriteMarkerAtlas(pixels.data(), kAtlasWidth * kAtlasHeight * 4, kAtlasWidth, kAtlasHeight);
}

// The same chain of objects as in the game: application -> state -> view, which contains the camera.
static uint64_t g_application[4], g_state[4], g_view[64];
static constexpr uint64_t kStateVtable = 0x1111, kCameraVtable = 0x2222;
static MarkerCameraSource g_source{};

static void SetCamera(double x, double y, double z, double turned = 0.0, float fov = 1.5707963f) {
    g_application[2] = reinterpret_cast<uint64_t>(g_state);
    g_state[0] = kStateVtable;
    g_state[3] = reinterpret_cast<uint64_t>(g_view);
    uint64_t* camera = g_view + 4;
    camera[0] = kCameraVtable;
    const double matrix[16] = { cos(turned), 0, -sin(turned), 0, 0, 1, 0, 0, sin(turned), 0, cos(turned), 0, x, y, z, 1 };
    std::memcpy(camera + 1, matrix, sizeof(matrix));
    std::memcpy(camera + 20, &fov, sizeof(fov));
    g_source = { GetCurrentProcessId(), 0, reinterpret_cast<uint64_t>(g_application), kStateVtable, kCameraVtable, 16, 24, 32, 160 };
}

// An entry 100 m in front of a camera at 0,0,0, at this fraction of the screen.
static MarkerEntry At(double x, double y, float anchorX, float anchorY, uint32_t left, uint32_t top, uint32_t width, uint32_t height) {
    return { { (x - 0.5) * 200.0 * kWidth / kHeight, (0.5 - y) * 200.0, 100.0 }, {}, anchorX, anchorY, left, top, width, height, 0 };
}

static void WritePositions(uint32_t serial, const std::vector<MarkerEntry>& entries) {
    WmoWriteMarkers(serial, &g_source, entries.data(), static_cast<uint32_t>(entries.size() * sizeof(MarkerEntry)), static_cast<uint32_t>(entries.size()));
}

struct GlState {
    GLint viewport[4], scissor[4], matrixMode, blendSource, blendDestination, blendSourceAlpha, blendDestinationAlpha, texture, envMode, projectionDepth, modelviewDepth;
    GLfloat color[4], projection[16], modelview[16];
    GLboolean blend, depth, scissorOn, cull, textureOn, depthMask, colorMask[4];
};

static GlState ReadState() {
    GlState state;
    ZeroMemory(&state, sizeof(state));
    glGetIntegerv(GL_VIEWPORT, state.viewport);
    glGetIntegerv(GL_SCISSOR_BOX, state.scissor);
    glGetIntegerv(GL_MATRIX_MODE, &state.matrixMode);
    glGetIntegerv(GL_BLEND_SRC, &state.blendSource);
    glGetIntegerv(GL_BLEND_DST, &state.blendDestination);
    glGetIntegerv(0x80CB, &state.blendSourceAlpha); // GL_BLEND_SRC_ALPHA
    glGetIntegerv(0x80CA, &state.blendDestinationAlpha); // GL_BLEND_DST_ALPHA
    glGetIntegerv(GL_TEXTURE_BINDING_2D, &state.texture);
    glGetTexEnviv(GL_TEXTURE_ENV, GL_TEXTURE_ENV_MODE, &state.envMode);
    glGetIntegerv(GL_PROJECTION_STACK_DEPTH, &state.projectionDepth);
    glGetIntegerv(GL_MODELVIEW_STACK_DEPTH, &state.modelviewDepth);
    glGetFloatv(GL_CURRENT_COLOR, state.color);
    glGetFloatv(GL_PROJECTION_MATRIX, state.projection);
    glGetFloatv(GL_MODELVIEW_MATRIX, state.modelview);
    glGetBooleanv(GL_BLEND, &state.blend);
    glGetBooleanv(GL_DEPTH_TEST, &state.depth);
    glGetBooleanv(GL_SCISSOR_TEST, &state.scissorOn);
    glGetBooleanv(GL_CULL_FACE, &state.cull);
    glGetBooleanv(GL_TEXTURE_2D, &state.textureOn);
    glGetBooleanv(GL_DEPTH_WRITEMASK, &state.depthMask);
    glGetBooleanv(GL_COLOR_WRITEMASK, state.colorMask);
    return state;
}

int main() {
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    WNDCLASSW windowClass{};
    windowClass.style = CS_OWNDC;
    windowClass.lpfnWndProc = DefWindowProcW;
    windowClass.hInstance = GetModuleHandleW(nullptr);
    windowClass.lpszClassName = L"WebMapOverlayMarkersTest";
    RegisterClassW(&windowClass);
    // Never shown, so it does not disturb what the user is doing.
    HWND window = CreateWindowExW(0, windowClass.lpszClassName, L"", WS_POPUP, 0, 0, kWidth, kHeight, nullptr, nullptr, windowClass.hInstance, nullptr);
    HDC dc = GetDC(window);
    PIXELFORMATDESCRIPTOR format{};
    format.nSize = sizeof(format);
    format.nVersion = 1;
    format.dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
    format.cColorBits = 32;
    format.cDepthBits = 24;
    SetPixelFormat(dc, ChoosePixelFormat(dc, &format), &format);
    HGLRC context = wglCreateContext(dc);
    if (!context || !wglMakeCurrent(dc, context)) { std::printf("FAILED: no OpenGL context\n"); return 1; }
    std::printf("renderer: %s\n", reinterpret_cast<const char*>(glGetString(GL_RENDERER)));

    Check(InstallHookForTest(Capture), "hook installs");
    Frame(dc);
    Check(CountColored() == 0, "without an overlay nothing is drawn");

    Check(WmoInitializeMarkers() == 1 && WmoMarkersHookAge() == -1, "no hook seen yet");
    Sleep(600);
    Frame(dc);
    Check(CountColored() == 0 && WmoMarkersHookAge() >= 0 && WmoMarkersHookAge() < 1000, "the hook reports that it runs");

    const uint32_t first = WriteAtlas({ 255, 0, 0, 255 }, { 0, 255, 0, 255 }, { 255, 255, 255, 128 });
    SetCamera(0, 0, 0);
    const std::vector<MarkerEntry> two{ At(0.5, 0.5, 10, 10, 0, 0, 20, 10), At(0.25, 0.75, 0, 0, 20, 0, 30, 40) };
    WritePositions(first, two);
    Frame(dc);
    Check(PixelIs(390, 290, 255, 0, 0) && PixelIs(409, 294, 255, 0, 0) && PixelIs(390, 295, 0, 255, 0) && PixelIs(409, 299, 0, 255, 0), "sprite is upright and pixel exact");
    Check(PixelIs(389, 290, 0, 0, 51) && PixelIs(410, 294, 0, 0, 51) && PixelIs(400, 289, 0, 0, 51) && PixelIs(400, 300, 0, 0, 51), "nothing leaks around the sprite");
    Check(PixelIs(200, 450, 128, 128, 153) && PixelIs(229, 489, 128, 128, 153) && PixelIs(230, 489, 0, 0, 51), "half transparent sprite is blended");
    Check(CountColored() == 20 * 10 + 30 * 40, "exactly the two sprites are drawn");

    GLuint texture = 0;
    glGenTextures(1, &texture);
    glBindTexture(GL_TEXTURE_2D, texture);
    glEnable(GL_TEXTURE_2D);
    glTexEnvi(GL_TEXTURE_ENV, GL_TEXTURE_ENV_MODE, GL_DECAL);
    glEnable(GL_DEPTH_TEST);
    glEnable(GL_CULL_FACE);
    glEnable(GL_BLEND);
    using BlendFuncSeparate = void(APIENTRY*)(GLenum, GLenum, GLenum, GLenum);
    const auto blendFuncSeparate = reinterpret_cast<BlendFuncSeparate>(wglGetProcAddress("glBlendFuncSeparate"));
    Check(blendFuncSeparate != nullptr, "colour and alpha can be blended differently");
    if (blendFuncSeparate) blendFuncSeparate(GL_ONE, GL_ONE, GL_ZERO, GL_ONE_MINUS_SRC_ALPHA);
    glColor4f(0.1f, 0.2f, 0.3f, 0.4f);
    glScissor(1, 2, 3, 4);
    glMatrixMode(GL_PROJECTION);
    glLoadIdentity();
    glScalef(0.5f, 2.0f, 1.0f);
    glMatrixMode(GL_MODELVIEW);
    glTranslatef(1.0f, 2.0f, 3.0f);
    glMatrixMode(GL_TEXTURE);
    glViewport(100, 50, 400, 300);
    glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
    const GlState before = ReadState();
    WritePositions(first, two);
    Frame(dc);
    const GlState after = ReadState();
    Check(std::memcmp(&before, &after, sizeof(before)) == 0 && glGetError() == GL_NO_ERROR, "the GL state of the game is restored");
    Check(PixelIs(290, 390, 255, 0, 0) && CountColored() == 20 * 10 + 30 * 40, "positions follow the viewport");
    glViewport(0, 0, kWidth, kHeight);

    const uint32_t second = WriteAtlas({ 1, 2, 3, 255 }, { 4, 5, 6, 255 }, { 7, 8, 9, 255 });
    WritePositions(first, two);
    Frame(dc);
    Check(second != first && PixelIs(400, 292, 255, 0, 0), "a new atlas does not change the old positions");
    WritePositions(second, two);
    Frame(dc);
    Check(PixelIs(400, 292, 1, 2, 3) && PixelIs(210, 460, 7, 8, 9), "the new atlas is used with its own positions");
    WritePositions(second + 100, { At(0.1, 0.1, 0, 0, 0, 0, 20, 10) });
    Frame(dc);
    Check(PixelIs(400, 292, 1, 2, 3) && PixelIs(85, 62, 0, 0, 51), "positions without their atlas are not used");

    const float nan = std::numeric_limits<float>::quiet_NaN();
    WritePositions(second, { At(nan, 0.5, 0, 0, 0, 0, 20, 10), At(0.5, 0.5, 0, 0, 40, 0, 20, 10), At(0.5, 0.5, 0, 0, 0, 0, 0xFFFFFFFF, 10),
        At(0.5, 0.5, 0, 0, 0xFFFFFFF0, 0, 20, 10), At(0.5, 0.5, 1e30f, 0, 0, 0, 20, 10) });
    Frame(dc);
    Check(CountColored() == 0, "broken entries are skipped");
    WritePositions(second, { At(0.0, 0.0, 10, 5, 0, 0, 20, 10) });
    Frame(dc);
    Check(PixelIs(0, 0, 4, 5, 6) && PixelIs(9, 4, 4, 5, 6) && CountColored() == 50, "a sprite over the edge is cut off");

    // The camera is read when the frame is drawn, without new data from the overlay.
    const std::vector<MarkerEntry> centre{ At(0.5, 0.5, 0, 0, 0, 0, 20, 10) };
    WritePositions(second, centre);
    SetCamera(0, 0, 0);
    Frame(dc);
    const bool before1 = PixelIs(400, 300, 1, 2, 3) && CountColored() == 200;
    SetCamera(0, 0, 0, atan(0.5 * kWidth / kHeight));
    Frame(dc);
    Check(before1 && PixelIs(200, 300, 1, 2, 3) && PixelIs(199, 300, 0, 0, 51) && CountColored() == 200, "turning the camera moves the marker in the same frame");
    SetCamera(0, 25, 0);
    Frame(dc);
    Check(PixelIs(400, 375, 1, 2, 3) && PixelIs(400, 374, 0, 0, 51), "moving the camera moves the marker in the same frame");
    SetCamera(0, 25, 0, 0.0, 2.0f * static_cast<float>(atan(0.5)));
    Frame(dc);
    Check(PixelIs(400, 450, 1, 2, 3) && PixelIs(400, 449, 0, 0, 51), "zoom is followed in the same frame");
    SetCamera(0, 0, 0, 3.14159265358979);
    Frame(dc);
    Check(CountColored() == 0, "nothing behind the camera");
    SetCamera(0, 0, 0);
    std::vector<MarkerEntry> moving = centre;
    moving[0].velocity[0] = 500.0f / 3.0f; // 800 pixels are 266.7 m here, so 50 pixels in 0.1 s
    WritePositions(second, moving);
    Sleep(150);
    Frame(dc);
    Check(PixelIs(450, 300, 1, 2, 3) && PixelIs(449, 300, 0, 0, 51), "a moving ally is predicted, for 0.1 s at most");

    WritePositions(second, centre);
    g_view[4] = 1;
    Frame(dc);
    bool refused = CountColored() == 0;
    SetCamera(0, 0, 0);
    g_state[0] = 1;
    Frame(dc);
    refused = refused && CountColored() == 0;
    SetCamera(0, 0, 0);
    g_state[3] = 0x10;
    Frame(dc);
    refused = refused && CountColored() == 0;
    SetCamera(0, 0, 0);
    g_application[2] = 0;
    Frame(dc);
    refused = refused && CountColored() == 0;
    SetCamera(nan, 0, 0);
    Frame(dc);
    refused = refused && CountColored() == 0;
    SetCamera(0, 0, 0);
    g_source.processId += 4;
    WritePositions(second, centre);
    Frame(dc);
    refused = refused && CountColored() == 0;
    SetCamera(0, 0, 0);
    WritePositions(second, centre);
    Frame(dc);
    Check(refused && CountColored() == 200, "a missing or changed camera is not used and does not crash");

    // The map, with its bottom left corner and size as computed by the hook.
    std::vector<uint8_t> map(64 * 64 * 4, 200);
    Check(WmoInitialize() == 1 && WmoWriteFrame(map.data(), static_cast<uint32_t>(map.size()), 64, 64, 256) == 1, "map frame is written");
    WmoWriteControl(1, 0.5f, 1.0f, 0, 1);
    WritePositions(second, { At(0.1, 0.9, 0, 0, 20, 0, 30, 40), At(0.9, 0.1, 0, 0, 20, 0, 30, 40) });
    Frame(dc);
    Check(PixelIs(100, 545, 200, 200, 200) && PixelIs(730, 70, 7, 8, 9), "map and markers together, the map is in front");
    WritePositions(second, {});
    Frame(dc);
    Check(PixelIs(100, 545, 200, 200, 200) && PixelIs(730, 70, 0, 0, 51), "the map alone, and cleared markers disappear");
    WmoResetControl();

    WritePositions(second, two);
    Frame(dc);
    Check(PixelIs(400, 292, 1, 2, 3), "markers without the map");
    Sleep(700);
    Frame(dc);
    Check(CountColored() == 0, "markers disappear when the overlay has stopped");

    std::vector<uint8_t> large(kMarkerAtlasBytes, 128);
    const uint32_t full = WmoWriteMarkerAtlas(large.data(), kMarkerAtlasBytes, kMarkerAtlasSize, kMarkerAtlasSize);
    WritePositions(full, std::vector<MarkerEntry>(kMaxMarkers, At(0.5, 0.5, 0, 0, 0, 0, 160, 90)));
    Frame(dc);
    Check(full != 0 && PixelIs(500, 320, 128, 128, 128), "largest atlas and all markers");
    Check(WmoWriteMarkerAtlas(large.data(), kMarkerAtlasBytes, kMarkerAtlasSize + 1, 1) == 0 && WmoWriteMarkers(full, &g_source, large.data(), 64, 2) == 0
        && WmoWriteMarkers(full, &g_source, large.data(), kMarkerAtlasBytes, kMaxMarkers + 1) == 0, "sizes out of range are refused");

    int textures = 0, left = 0;
    for (GLuint name = 1; name < 1000; ++name) if (name != texture && glIsTexture(name)) ++textures;
    std::atomic<int> result{ 0 };
    std::thread shutdown([&] { result = WmoShutdownHook(); });
    while (result == 0) { Frame(dc); Sleep(1); }
    shutdown.join();
    for (GLuint name = 1; name < 1000; ++name) if (name != texture && glIsTexture(name)) ++left;
    Check(result == 1 && textures == 2 && left == 0, "the shutdown deletes both textures");

    std::printf(g_failures ? "RESULT: %d failed\n" : "RESULT: ok\n", g_failures);
    return g_failures ? 1 : 0;
}
