#include "TestMappings.h"
#define DllMain HookDllMain
#include "../hook/WebMapOverlayHook.cpp"

static WglSwapBuffers g_realSwapBuffers = nullptr;
static void (*g_beforeSwap)() = nullptr;

static BOOL WINAPI SwapAfterCapture(HDC dc) {
    g_beforeSwap();
    return g_realSwapBuffers(dc);
}

// Installs the real hook and calls beforeSwap after the hook has drawn, before the real swap.
bool InstallHookForTest(void (*beforeSwap)()) {
    if (!WmoInitializeHook()) return false;
    g_beforeSwap = beforeSwap;
    g_realSwapBuffers = g_originalSwapBuffers;
    g_originalSwapBuffers = SwapAfterCapture;
    return true;
}
