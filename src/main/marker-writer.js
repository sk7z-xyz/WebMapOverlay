'use strict';

const { assertNoSymlinkPath } = require('./path-safety');

const MAX_MARKERS = 64;
// WebMapOverlayShared.h の MarkerEntry と MarkerCameraSource
const ENTRY_SIZE = 64;
const CAMERA_SIZE = 48;

// ゲーム内の描画部品へ、味方の印を渡す共有メモリ。1つのスレッドからだけ使う。
class MarkerWriter {
  constructor(dllPath) {
    assertNoSymlinkPath(dllPath);
    const library = require('koffi').load(dllPath);
    this.writeAtlas = library.func('uint32_t WmoWriteMarkerAtlas(const void *pixels, uint32_t size, uint32_t width, uint32_t height)');
    this.writeMarkers = library.func('int WmoWriteMarkers(uint32_t atlasSerial, const void *camera, const void *entries, uint32_t size, uint32_t count)');
    this.hookAgeMs = library.func('int WmoMarkersHookAge()');
    this.entries = Buffer.alloc(MAX_MARKERS * ENTRY_SIZE);
    this.camera = Buffer.alloc(CAMERA_SIZE);
    if (!library.func('int WmoInitializeMarkers()')()) throw new Error('味方の印の共有メモリを初期化できません。');
  }

  // 戻り値は、positions() に渡す番号。0 は失敗。
  atlas(pixels, width, height) {
    return this.writeAtlas(pixels, pixels.byteLength, width, height);
  }

  // markers の position はゲームの座標（m）、velocity は m/s。画面のどこに出るかは、描く瞬間にゲーム側が計算する。
  positions(serial, markers, pid, source) {
    this.camera.fill(0);
    if (source) {
      this.camera.writeUInt32LE(pid, 0);
      [source.application, source.stateVtable, source.cameraVtable].forEach((value, index) => this.camera.writeBigUInt64LE(BigInt(value), 8 + index * 8));
      [source.stateOffset, source.viewOffset, source.cameraOffset, source.fovOffset].forEach((value, index) => this.camera.writeUInt32LE(value, 32 + index * 4));
    }
    markers.forEach(({ position, velocity, sprite }, index) => {
      const at = index * ENTRY_SIZE;
      position.forEach((value, axis) => this.entries.writeDoubleLE(value, at + axis * 8));
      [...velocity, sprite.anchorX, sprite.anchorY].forEach((value, field) => this.entries.writeFloatLE(value, at + 24 + field * 4));
      [sprite.x, sprite.y, sprite.width, sprite.height].forEach((value, field) => this.entries.writeUInt32LE(value, at + 44 + field * 4));
    });
    return Boolean(this.writeMarkers(serial, this.camera, this.entries, this.entries.length, markers.length));
  }

  // ゲーム側の描画部品が最後に動いてからの時間（ミリ秒）。まだ動いていなければ -1。
  hookAge() { return this.hookAgeMs(); }
}

module.exports = { MarkerWriter, MAX_MARKERS };
