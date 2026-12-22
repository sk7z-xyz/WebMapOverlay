#include <windows.h>
#include <GL/gl.h>
#include <atomic>
#include <cstdio>
#include <string>
#include <thread>
#include "MinHook.h"

using SwapBuffersFunction = BOOL(WINAPI*)(HDC);
static std::atomic<bool> g_stop{ false };
static std::atomic<int> g_frames{ 0 };
static std::atomic<int> g_foreignCalls{ 0 };
static SwapBuffersFunction g_foreignOriginal = nullptr;
static int g_failures = 0;

static void Check(bool ok, const char* name) {
    std::printf("%s: %s\n", ok ? "ok" : "FAILED", name);
    if (!ok) ++g_failures;
}

static void Render() {
    WNDCLASSW windowClass{};
    windowClass.style = CS_OWNDC;
    windowClass.lpfnWndProc = DefWindowProcW;
    windowClass.hInstance = GetModuleHandleW(nullptr);
    windowClass.lpszClassName = L"WebMapOverlayUnloadTest";
    RegisterClassW(&windowClass);
    HWND window = CreateWindowExW(0, windowClass.lpszClassName, L"", WS_POPUP, 0, 0, 640, 480, nullptr, nullptr, windowClass.hInstance, nullptr);
    HDC dc = GetDC(window);
    PIXELFORMATDESCRIPTOR format{};
    format.nSize = sizeof(format);
    format.nVersion = 1;
    format.dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
    format.cColorBits = 32;
    SetPixelFormat(dc, ChoosePixelFormat(dc, &format), &format);
    HGLRC context = wglCreateContext(dc);
    wglMakeCurrent(dc, context);
    while (!g_stop) {
        glClear(GL_COLOR_BUFFER_BIT);
        SwapBuffers(dc);
        ++g_frames;
        if (g_frames % 4 == 0) Sleep(1);
    }
    wglMakeCurrent(nullptr, nullptr);
    wglDeleteContext(context);
}

static bool StillDrawing() {
    const int before = g_frames;
    for (int waited = 0; waited < 2000; waited += 10) {
        Sleep(10);
        if (g_frames > before + 3) return true;
    }
    return false;
}

static BOOL WINAPI ForeignSwapBuffers(HDC dc) {
    ++g_foreignCalls;
    return g_foreignOriginal(dc);
}

static PROCESS_INFORMATION StartInjector(const std::wstring& folder, const wchar_t* action) {
    std::wstring command = L"\"" + folder + L"WebMapOverlayInjectorForTest.exe\" " + std::to_wstring(GetCurrentProcessId())
        + L" \"" + folder + L"WebMapOverlayHookForTest.dll\" " + action;
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) process = {};
    return process;
}

static int Finish(PROCESS_INFORMATION process) {
    if (!process.hProcess) return -1;
    WaitForSingleObject(process.hProcess, 15000);
    DWORD code = 0;
    GetExitCodeProcess(process.hProcess, &code);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return static_cast<int>(code);
}

static int Injector(const std::wstring& folder, const wchar_t* action) { return Finish(StartInjector(folder, action)); }

// Holds the render thread inside the DLL, where only its code address tells that it is still there.
static void HoldRenderThread(const wchar_t* dll, LONG milliseconds) {
    using Hold = void (*)(LONG);
    if (auto hold = reinterpret_cast<Hold>(GetProcAddress(GetModuleHandleW(dll), "WmoTestHold"))) hold(milliseconds);
    Sleep(100);
}

int main() {
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    wchar_t path[MAX_PATH]{};
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    std::wstring folder(path);
    folder.resize(folder.find_last_of(L'\\') + 1);
    const wchar_t* dll = L"WebMapOverlayHookForTest.dll";
    std::thread render(Render);
    Check(StillDrawing(), "drawing without the hook");
    auto* swap = reinterpret_cast<uint8_t*>(GetProcAddress(GetModuleHandleW(L"opengl32.dll"), "wglSwapBuffers"));
    uint8_t original[16];
    CopyMemory(original, swap - 5, sizeof(original));

    Check(Injector(folder, L"--unload") == 0, "nothing to unload");
    SetEnvironmentVariableW(L"WEBMAP_OVERLAY_TEST_NO_OPENGL", L"1");
    bool ok = Injector(folder, L"WmoInitializeHook") == 15 && !GetModuleHandleW(dll);
    SetEnvironmentVariableW(L"WEBMAP_OVERLAY_TEST_NO_OPENGL", nullptr);
    Check(ok && StillDrawing(), "a DLL that cannot start is not left behind");
    Check(Injector(folder, L"WmoInitializeHook") == 0 && StillDrawing() && Injector(folder, L"--unload") == 0, "and the next attempt works");

    ok = true;
    for (int round = 0; round < 25 && ok; ++round) {
        ok = Injector(folder, L"WmoInitializeHook") == 0 && GetModuleHandleW(dll) && memcmp(original, swap - 5, sizeof(original)) != 0;
        Sleep(round * 3);
        ok = ok && StillDrawing() && Injector(folder, L"--unload") == 0 && !GetModuleHandleW(dll)
            && memcmp(original, swap - 5, sizeof(original)) == 0 && StillDrawing();
    }
    Check(ok, "loaded and unloaded 25 times while drawing");

    ok = Injector(folder, L"WmoInitializeHook") == 0;
    HoldRenderThread(dll, 1200);
    Check(ok && Injector(folder, L"--unload") == 0 && !GetModuleHandleW(dll) && StillDrawing(), "a slow thread leaves the DLL before it is unloaded");
    ok = Injector(folder, L"WmoInitializeHook") == 0;
    HoldRenderThread(dll, 4000);
    ok = ok && Injector(folder, L"--unload") == 17 && GetModuleHandleW(dll);
    Sleep(2500);
    Check(ok && StillDrawing(), "a thread that does not leave keeps the DLL loaded");
    Check(Injector(folder, L"--unload") == 0 && !GetModuleHandleW(dll) && StillDrawing(), "and it can be unloaded later");

    ok = true;
    for (int round = 0; round < 16 && ok; ++round) {
        ok = Injector(folder, L"WmoInitializeHook") == 0;
        PROCESS_INFORMATION unload = StartInjector(folder, L"--unload");
        Sleep(60 + round * 25);
        const int loaded = Injector(folder, L"WmoInitializeHook");
        ok = ok && Finish(unload) == 0 && loaded == 0 && GetModuleHandleW(dll) && StillDrawing();
    }
    Check(ok && Injector(folder, L"--unload") == 0, "loading during an unload waits and really loads");

    Check(Injector(folder, L"WmoInitializeHook") == 0 && MH_Initialize() == MH_OK
        && MH_CreateHook(swap, reinterpret_cast<void*>(&ForeignSwapBuffers), reinterpret_cast<void**>(&g_foreignOriginal)) == MH_OK
        && MH_EnableHook(swap) == MH_OK, "another program hooks after us");
    Check(Injector(folder, L"--unload") == 17 && GetModuleHandleW(dll), "then the DLL stays loaded");
    g_foreignCalls = 0;
    Check(StillDrawing() && g_foreignCalls > 0, "and both keep working");
    Check(Injector(folder, L"WmoInitializeHook") == 0 && StillDrawing(), "it can be started again");
    Check(MH_DisableHook(swap) == MH_OK && MH_Uninitialize() == MH_OK && Injector(folder, L"--unload") == 0 && !GetModuleHandleW(dll)
        && memcmp(original, swap - 5, sizeof(original)) == 0 && StillDrawing(), "and unloaded when the other program is gone");

    g_stop = true;
    render.join();
    std::printf(g_failures ? "RESULT: %d failed\n" : "RESULT: ok\n", g_failures);
    return g_failures ? 1 : 0;
}
