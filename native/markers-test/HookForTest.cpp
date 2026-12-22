#include <windows.h>
#include "TestMappings.h"

// Lets the test hold the render thread in the last instructions of the hook, after its counter.
static volatile LONG g_testHoldMs = 0;
static void HoldForTest() {
    const LONG hold = InterlockedExchange(&g_testHoldMs, 0);
    if (hold <= 0) return;
    // The clock is read without leaving this DLL for long.
    for (const ULONGLONG end = GetTickCount64() + hold; GetTickCount64() < end;)
        for (int step = 0; step < 100000; ++step) YieldProcessor();
}
extern "C" __declspec(dllexport) void WmoTestHold(LONG milliseconds) { InterlockedExchange(&g_testHoldMs, milliseconds); }
#define WEBMAP_OVERLAY_TEST_BEFORE_RETURN() HoldForTest()

// Lets the test start the hook as if the game had not loaded OpenGL yet.
static HMODULE ModuleForTest(LPCWSTR name) {
    return GetEnvironmentVariableW(L"WEBMAP_OVERLAY_TEST_NO_OPENGL", nullptr, 0) ? nullptr : GetModuleHandleW(name);
}
#define GetModuleHandleW ModuleForTest

#include "../hook/WebMapOverlayHook.cpp"
