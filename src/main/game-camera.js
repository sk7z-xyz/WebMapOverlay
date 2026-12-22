'use strict';

const { findGameLayout, readModuleImage } = require('./game-layout');

// Stormworks が「今映しているカメラ」を、プロセスのメモリから読み取る（書き込みは一切しない）。
// 場所はゲームの更新で変わるため、起動ごとに game-layout.js で割り出す。割り出せないときは何も読まない。
//
//   c_application（ゲーム中は動かない） +stateOffset -> c_application_state_game
//   c_application_state_game          +viewOffset  -> 映している視点
//   視点                              +cameraOffset = mm_camera_perspective
//   mm_camera_perspective: +8 f64[16]（行0=右 / 行1=上 / 行2=前 / 行3=位置）、+fovOffset f32 縦の視野角（rad）
const CAMERA_MATRIX_SIZE = 0x88;
const MAX_REGION_SIZE = 4 * 1024 * 1024;
const RESCAN_INTERVAL_MS = 2000;

function readPointer(memory, address) {
  const buffer = memory.read(address, 8);
  if (!buffer) return 0;
  const value = buffer.readBigUInt64LE(0);
  // ユーザー空間のアドレスだけを扱う（Number で正確に表せる範囲）。
  return value >= 0x10000n && value < 0x7fffffff0000n ? Number(value) : 0;
}

function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// 読み取り中にゲームが書き換えると値が混ざることがあるので、カメラとして成り立つ値だけを返す。
function parseCamera(buffer, fovOffset) {
  if (!buffer || buffer.length < Math.max(CAMERA_MATRIX_SIZE, fovOffset + 4)) return null;
  const row = (index) => [0, 1, 2].map((column) => buffer.readDoubleLE(8 + index * 32 + column * 8));
  const right = row(0);
  const up = row(1);
  const forward = row(2);
  const position = row(3);
  const fov = buffer.readFloatLE(fovOffset);
  const axes = [right, up, forward];
  if (![...right, ...up, ...forward, ...position, fov].every(Number.isFinite)) return null;
  if (axes.some((axis) => Math.abs(dot(axis, axis) - 1) > 0.01)) return null;
  if (Math.abs(dot(right, up)) > 0.01 || Math.abs(dot(up, forward)) > 0.01 || Math.abs(dot(right, forward)) > 0.01) return null;
  if (position.some((value) => Math.abs(value) > 1e6)) return null;
  if (fov < 0.005 || fov > 3) return null;
  return { right, up, forward, position, fov };
}

class GameCameraReader {
  constructor(memory, base) {
    this.memory = memory;
    this.base = base;
    const { layout, missing } = findGameLayout(readModuleImage(memory, base), base);
    this.layout = layout;
    this.missing = missing;
    this.application = 0;
    this.nextScanAt = 0;
  }

  get supported() { return Boolean(this.layout); }

  // ゲーム内の描画部品が、描く瞬間に自分でカメラを読むための場所。まだ分かっていなければ null。
  source() {
    if (!this.application) return null;
    const { stateVtable, cameraVtable, stateOffset, viewOffset, cameraOffset, fovOffset } = this.layout;
    return { application: this.application, stateVtable: this.base + stateVtable, cameraVtable: this.base + cameraVtable, stateOffset, viewOffset, cameraOffset, fovOffset };
  }

  stateOf(application) {
    const state = readPointer(this.memory, application + this.layout.stateOffset);
    return state && readPointer(this.memory, state) === this.base + this.layout.stateVtable ? state : 0;
  }

  // c_application はメインスレッドのスタックにある。
  findApplication() {
    const vtable = this.base + this.layout.applicationVtable;
    const needle = Buffer.alloc(8);
    needle.writeBigUInt64LE(BigInt(vtable));
    for (const region of this.memory.stackRegions(MAX_REGION_SIZE)) {
      const data = this.memory.read(region.base, region.size);
      if (!data) continue;
      for (let at = data.indexOf(needle); at >= 0; at = data.indexOf(needle, at + 1)) {
        const address = region.base + at;
        if (address % 8 === 0 && this.stateOf(address)) return address;
      }
    }
    return 0;
  }

  // ワールドに入っていないとき・読めないときは null。
  read(now = Date.now()) {
    if (!this.layout) return null;
    if (!this.application) {
      if (now < this.nextScanAt) return null;
      this.nextScanAt = now + RESCAN_INTERVAL_MS;
      this.application = this.findApplication();
      if (!this.application) return null;
    }
    const state = this.stateOf(this.application);
    if (!state) return null;
    const view = readPointer(this.memory, state + this.layout.viewOffset);
    if (!view) return null;
    const buffer = this.memory.read(view + this.layout.cameraOffset, Math.max(CAMERA_MATRIX_SIZE, this.layout.fovOffset + 4));
    if (!buffer || Number(buffer.readBigUInt64LE(0)) !== this.base + this.layout.cameraVtable) return null;
    return parseCamera(buffer, this.layout.fovOffset);
  }
}

module.exports = { GameCameraReader, parseCamera };
