'use strict';

// ほかのプロセスのメモリを「読むだけ」の薄い層。書き込みの権限は要求しない。
const PROCESS_QUERY_INFORMATION = 0x0400;
const PROCESS_VM_READ = 0x0010;
const MEM_COMMIT = 0x1000;
const MEM_PRIVATE = 0x20000;
const PAGE_READWRITE = 0x04;
const PAGE_GUARD = 0x100;
const SMALL_READ_SIZE = 0x400;
const ADDRESS_LIMIT = 0x7fffffff0000;

let api;

function loadApi() {
  if (api) return api;
  const koffi = require('koffi');
  const kernel32 = koffi.load('kernel32.dll');
  const winmm = koffi.load('winmm.dll');
  api = {
    OpenProcess: kernel32.func('void* __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    CloseHandle: kernel32.func('int __stdcall CloseHandle(void* handle)'),
    ReadProcessMemory: kernel32.func('int __stdcall ReadProcessMemory(void* process, uint64_t address, void* buffer, size_t size, void* read)'),
    VirtualQueryEx: kernel32.func('size_t __stdcall VirtualQueryEx(void* process, uint64_t address, void* info, size_t size)'),
    EnumProcessModules: kernel32.func('int __stdcall K32EnumProcessModules(void* process, void* modules, uint32_t size, void* needed)'),
    timeBeginPeriod: winmm.func('uint32_t __stdcall timeBeginPeriod(uint32_t period)'),
    timeEndPeriod: winmm.func('uint32_t __stdcall timeEndPeriod(uint32_t period)'),
  };
  return api;
}

class ProcessMemory {
  constructor(pid) {
    this.api = loadApi();
    this.handle = this.api.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
    if (!this.handle) throw new Error('ゲームのメモリを読む権限がありません。');
    this.readSize = Buffer.alloc(8);
    this.small = Buffer.alloc(SMALL_READ_SIZE);
  }

  // 先頭のモジュールは exe 本体。
  moduleBase() {
    const modules = Buffer.alloc(8);
    const needed = Buffer.alloc(4);
    if (!this.handle || !this.api.EnumProcessModules(this.handle, modules, modules.length, needed)) return 0;
    return Number(modules.readBigUInt64LE(0));
  }

  // 小さい読み取りは同じバッファーを使い回す（Electron ではバッファーの確保が遅い）。
  // 戻り値は次の read() までに使い終えること。
  read(address, size) {
    if (!this.handle || !Number.isSafeInteger(address) || address <= 0) return null;
    const buffer = size <= SMALL_READ_SIZE ? this.small.subarray(0, size) : Buffer.allocUnsafe(size);
    if (!this.api.ReadProcessMemory(this.handle, address, buffer, size, this.readSize)) return null;
    return Number(this.readSize.readBigUInt64LE(0)) === size ? buffer : null;
  }

  // スレッドのスタックのうち、使用中の部分だけを返す。使用中の部分のすぐ下にはガードページがある。
  stackRegions(maxSize) {
    const found = [];
    let guardEnd = 0;
    let guardAllocation = 0;
    const info = Buffer.alloc(48);
    let address = 0x10000;
    while (this.handle && address < ADDRESS_LIMIT) {
      if (!Number(this.api.VirtualQueryEx(this.handle, address, info, info.length))) break;
      const base = Number(info.readBigUInt64LE(0));
      const size = Number(info.readBigUInt64LE(24));
      if (size <= 0) break;
      const allocation = Number(info.readBigUInt64LE(8));
      const committed = info.readUInt32LE(32) === MEM_COMMIT && info.readUInt32LE(40) === MEM_PRIVATE;
      const protection = info.readUInt32LE(36);
      if (committed && protection === PAGE_READWRITE && base === guardEnd && allocation === guardAllocation && size <= maxSize) found.push({ base, size });
      if (committed && protection === (PAGE_READWRITE | PAGE_GUARD)) {
        guardEnd = base + size;
        guardAllocation = allocation;
      }
      address = base + size;
    }
    return found;
  }

  close() {
    if (this.handle) this.api.CloseHandle(this.handle);
    this.handle = null;
  }
}

module.exports = {
  ProcessMemory,
  beginPreciseTimer: () => { loadApi().timeBeginPeriod(1); },
  endPreciseTimer: () => { loadApi().timeEndPeriod(1); },
};
