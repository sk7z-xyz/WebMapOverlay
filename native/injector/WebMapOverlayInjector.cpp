#include <windows.h>
#include <tlhelp32.h>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

#ifndef WEBMAP_OVERLAY_TARGET_PROCESS
#define WEBMAP_OVERLAY_TARGET_PROCESS L"stormworks64.exe"
#endif

static void PrintError(const char* text) {
    std::cout << text << std::endl;
}

static bool IsStormworksProcess(DWORD pid, bool& denied) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    denied = !process && GetLastError() == ERROR_ACCESS_DENIED;
    if (!process) return false;
    wchar_t path[MAX_PATH]{};
    DWORD length = MAX_PATH;
    bool ok = QueryFullProcessImageNameW(process, 0, path, &length) != FALSE;
    CloseHandle(process);
    if (!ok) return false;
    const wchar_t* fileName = wcsrchr(path, L'\\');
    fileName = fileName ? fileName + 1 : path;
    return _wcsicmp(fileName, WEBMAP_OVERLAY_TARGET_PROCESS) == 0;
}

static bool GetAbsolutePath(const std::wstring& input, std::wstring& output) {
    DWORD capacity = MAX_PATH;
    for (int attempt = 0; attempt < 4; ++attempt) {
        std::wstring buffer(capacity, L'\0');
        DWORD written = GetFullPathNameW(input.c_str(), capacity, buffer.data(), nullptr);
        if (!written) return false;
        if (written < capacity) {
            buffer.resize(written);
            output = std::move(buffer);
            return true;
        }
        capacity = written + 1;
    }
    return false;
}

struct RemoteModule {
    uintptr_t base = 0;
    DWORD size = 0;
};

// checked: false when the modules could not be listed, so nothing is known.
static bool FindRemoteModule(DWORD pid, const std::wstring& absolutePath, RemoteModule& result, bool* checked = nullptr) {
    HANDLE snapshot = INVALID_HANDLE_VALUE;
    // The list changes while modules are loaded. Windows asks to try again then.
    for (int attempt = 0; attempt < 20 && snapshot == INVALID_HANDLE_VALUE; ++attempt) {
        if (attempt) Sleep(10);
        snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if (snapshot == INVALID_HANDLE_VALUE && GetLastError() != ERROR_BAD_LENGTH) break;
    }
    if (checked) *checked = snapshot != INVALID_HANDLE_VALUE;
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    MODULEENTRY32W module{};
    module.dwSize = sizeof(module);
    bool found = false;
    if (Module32FirstW(snapshot, &module)) {
        do {
            if (_wcsicmp(module.szExePath, absolutePath.c_str()) == 0) {
                result.base = reinterpret_cast<uintptr_t>(module.modBaseAddr);
                result.size = module.modBaseSize;
                found = result.base != 0 && result.size != 0;
                break;
            }
        } while (Module32NextW(snapshot, &module));
    }
    CloseHandle(snapshot);
    return found;
}

static bool IsLegacyHookLoaded(DWORD pid) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    MODULEENTRY32W module{};
    module.dwSize = sizeof(module);
    bool found = false;
    if (Module32FirstW(snapshot, &module)) {
        do {
            if (_wcsicmp(module.szModule, L"WebMapOverlayHook.dll") == 0) {
                found = true;
                break;
            }
        } while (Module32NextW(snapshot, &module));
    }
    CloseHandle(snapshot);
    return found;
}

template <typename T>
static bool ReadRemote(HANDLE process, const RemoteModule& module, uint64_t rva, T* values, size_t count = 1) {
    const uint64_t bytes = static_cast<uint64_t>(count) * sizeof(T);
    if (rva > module.size || bytes > module.size - rva) return false;
    SIZE_T read = 0;
    return ReadProcessMemory(process, reinterpret_cast<const void*>(module.base + rva), values, static_cast<SIZE_T>(bytes), &read) && read == bytes;
}

// Looked up in the loaded module, never in the file: the file may already be another version.
static LPTHREAD_START_ROUTINE FindRemoteExport(HANDLE process, const RemoteModule& module, const std::wstring& exportName) {
    IMAGE_DOS_HEADER dos{};
    IMAGE_NT_HEADERS64 nt{};
    IMAGE_EXPORT_DIRECTORY exports{};
    if (exportName.empty() || exportName.size() > 200) return nullptr;
    if (!ReadRemote(process, module, 0, &dos) || dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < 0
        || !ReadRemote(process, module, static_cast<uint64_t>(dos.e_lfanew), &nt) || nt.Signature != IMAGE_NT_SIGNATURE
        || nt.OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC) return nullptr;
    const DWORD directory = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT].VirtualAddress;
    if (!directory || !ReadRemote(process, module, directory, &exports) || exports.NumberOfNames == 0
        || exports.NumberOfNames > 4096 || exports.NumberOfFunctions > 4096) return nullptr;
    std::vector<DWORD> names(exports.NumberOfNames), functions(exports.NumberOfFunctions);
    std::vector<WORD> ordinals(exports.NumberOfNames);
    if (!ReadRemote(process, module, exports.AddressOfNames, names.data(), names.size())
        || !ReadRemote(process, module, exports.AddressOfNameOrdinals, ordinals.data(), ordinals.size())
        || !ReadRemote(process, module, exports.AddressOfFunctions, functions.data(), functions.size())) return nullptr;
    std::vector<char> text(exportName.size() + 1);
    for (size_t index = 0; index < names.size(); ++index) {
        if (!ReadRemote(process, module, names[index], text.data(), text.size()) || text.back() != '\0') continue;
        bool same = true;
        for (size_t at = 0; at < exportName.size(); ++at) same = same && exportName[at] == static_cast<unsigned char>(text[at]);
        if (!same) continue;
        if (ordinals[index] >= functions.size()) return nullptr;
        const DWORD rva = functions[ordinals[index]];
        if (rva == 0 || rva >= module.size) return nullptr;
        return reinterpret_cast<LPTHREAD_START_ROUTINE>(module.base + rva);
    }
    return nullptr;
}

static bool WaitForThread(HANDLE thread, DWORD& exitCode) {
    DWORD waitResult = WaitForSingleObject(thread, 5000);
    if (waitResult != WAIT_OBJECT_0) return false;
    return GetExitCodeThread(thread, &exitCode) != FALSE;
}

static bool RunRemote(HANDLE process, LPTHREAD_START_ROUTINE function, void* argument, DWORD& result) {
    HANDLE thread = CreateRemoteThread(process, nullptr, 0, function, argument, 0, nullptr);
    if (!thread) return false;
    const bool completed = WaitForThread(thread, result);
    CloseHandle(thread);
    return completed;
}

// 0: the DLL is not in the game (any more). 16: this version cannot be unloaded. 17: it had to stay, but it is idle.
// 19: nothing is known. Any other code is a failure as well.
static int UnloadHook(DWORD pid, const std::wstring& dllPath) {
    RemoteModule module{};
    bool checked = false;
    if (!FindRemoteModule(pid, dllPath, module, &checked)) {
        std::cout << (checked ? "not loaded" : "modules cannot be listed") << std::endl;
        return checked ? 0 : 19;
    }
    HANDLE process = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION
        | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
    if (!process) {
        PrintError("access denied");
        return 5;
    }
    int code = 16;
    if (auto shutdown = FindRemoteExport(process, module, L"WmoShutdownHook")) {
        code = 17;
        DWORD result = 0;
        HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
        auto freeLibrary = kernel ? reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(kernel, "FreeLibrary")) : nullptr;
        if (freeLibrary && RunRemote(process, shutdown, nullptr, result) && result == 1
            && RunRemote(process, freeLibrary, reinterpret_cast<void*>(module.base), result) && result != 0
            && !FindRemoteModule(pid, dllPath, module, &checked)) code = checked ? 0 : 19;
    }
    CloseHandle(process);
    std::cout << (code == 0 ? "unloaded" : code == 16 ? "cannot be unloaded" : code == 17 ? "left idle" : "modules cannot be listed") << std::endl;
    return code;
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 3 && argc != 4) {
        PrintError("invalid arguments");
        return 2;
    }
    wchar_t* end = nullptr;
    unsigned long parsedPid = wcstoul(argv[1], &end, 10);
    if (!end || *end != L'\0' || parsedPid == 0 || parsedPid > 0xFFFFFFFFu) {
        PrintError("invalid target pid");
        return 2;
    }
    const DWORD pid = static_cast<DWORD>(parsedPid);
    std::wstring dllPath;
    if (!GetAbsolutePath(argv[2], dllPath) || dllPath.empty()
        || GetFileAttributesW(dllPath.c_str()) == INVALID_FILE_ATTRIBUTES) {
        PrintError("hook dll not found");
        return 3;
    }
    const bool callExport = argc == 4;
    const std::wstring exportName = callExport ? argv[3] : L"";
    if (callExport && exportName.empty()) {
        PrintError("invalid export name");
        return 2;
    }
    bool denied = false;
    if (!IsStormworksProcess(pid, denied)) {
        PrintError(denied ? "access denied" : "target is not stormworks64.exe");
        return denied ? 5 : 4;
    }
    // Loading and unloading must never overlap: a quit overlay may still be unloading when the next one starts.
    // The system releases the mutex when this process ends.
    HANDLE turn = CreateMutexW(nullptr, FALSE, (L"Local\\WebMapOverlayInjector-" + std::to_wstring(pid)).c_str());
    const DWORD waited = turn ? WaitForSingleObject(turn, 15000) : WAIT_FAILED;
    if (waited != WAIT_OBJECT_0 && waited != WAIT_ABANDONED) {
        PrintError("another injector is busy");
        return 18;
    }

    if (exportName == L"--unload") return UnloadHook(pid, dllPath);

    RemoteModule remoteModule{};
    bool alreadyLoaded = FindRemoteModule(pid, dllPath, remoteModule);
    if (!alreadyLoaded && !callExport) alreadyLoaded = IsLegacyHookLoaded(pid);
    if (alreadyLoaded && !callExport) {
        std::cout << "already loaded" << std::endl;
        return 0;
    }
    if (alreadyLoaded && callExport && remoteModule.base == 0) {
        PrintError("remote hook module not found");
        return 10;
    }

    HANDLE process = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION
        | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
    if (!process) {
        PrintError("access denied");
        return 5;
    }

    if (!alreadyLoaded) {
        SIZE_T bytes = (dllPath.size() + 1) * sizeof(wchar_t);
        void* remotePath = VirtualAllocEx(process, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if (!remotePath || !WriteProcessMemory(process, remotePath, dllPath.c_str(), bytes, nullptr)) {
            if (remotePath) VirtualFreeEx(process, remotePath, 0, MEM_RELEASE);
            CloseHandle(process);
            PrintError("remote allocation failed");
            return 6;
        }
        HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
        auto loadLibrary = kernel
            ? reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(kernel, "LoadLibraryW")) : nullptr;
        HANDLE thread = loadLibrary
            ? CreateRemoteThread(process, nullptr, 0, loadLibrary, remotePath, 0, nullptr) : nullptr;
        if (!thread) {
            VirtualFreeEx(process, remotePath, 0, MEM_RELEASE);
            CloseHandle(process);
            PrintError("remote thread creation failed");
            return 7;
        }
        DWORD loadResult = 0;
        bool completed = WaitForThread(thread, loadResult);
        CloseHandle(thread);
        if (!completed) {
            CloseHandle(process);
            PrintError("remote load wait failed");
            return 9;
        }
        VirtualFreeEx(process, remotePath, 0, MEM_RELEASE);
        if (loadResult == 0) {
            CloseHandle(process);
            PrintError("hook dll load failed");
            return 8;
        }
        if (callExport && !FindRemoteModule(pid, dllPath, remoteModule)) {
            CloseHandle(process);
            PrintError("remote hook module not found");
            return 10;
        }
    }

    if (!callExport) {
        CloseHandle(process);
        std::cout << "loaded" << std::endl;
        return 0;
    }

    LPTHREAD_START_ROUTINE remoteExport = FindRemoteExport(process, remoteModule, exportName);
    if (!remoteExport) {
        CloseHandle(process);
        PrintError("hook export not found");
        UnloadHook(pid, dllPath);
        return 11;
    }
    HANDLE exportThread = CreateRemoteThread(process, nullptr, 0, remoteExport, nullptr, 0, nullptr);
    if (!exportThread) {
        CloseHandle(process);
        PrintError("hook export thread creation failed");
        UnloadHook(pid, dllPath);
        return 13;
    }
    DWORD exportResult = 0;
    bool exportCompleted = WaitForThread(exportThread, exportResult);
    CloseHandle(exportThread);
    CloseHandle(process);
    if (!exportCompleted) {
        PrintError("hook export wait failed");
        return 14;
    }
    if (exportResult == 0) {
        PrintError("hook export call failed");
        // A failed start is final for a loaded DLL. Without it the next attempt starts from the beginning.
        UnloadHook(pid, dllPath);
        return 15;
    }
    std::cout << "loaded and export called" << std::endl;
    return 0;
}
