'use strict';

// ゲームの更新で変わる「場所」を、exe に残るクラス名と、値を使う命令の並びから割り出す。
// v1.15.27 / v1.15.28 / v1.15.33 で同じ探し方が通ることを確認済み（scripts/check-game-layout.js）。
// どれか1つでも決まらない・候補が割れるときは null を返し、呼び出し側は何も表示しない。
const CLASS_NAMES = Object.freeze({
  applicationVtable: 'c_application',
  stateVtable: 'c_application_state_game',
  cameraVtable: 'mm_camera_perspective',
});

// ?? は何でもよいバイト、** は取り出す値（続く4つで u32、1つで u8）。
const OFFSET_PATTERNS = Object.freeze({
  // c_application が今の状態のオブジェクトを差し替える所
  stateOffset: { bytes: '48 89 BB ** ** ** ** EB 07 48 8B BB ?? ?? ?? ?? 48 85 FF', min: 0x1000, max: 0x100000 },
  // 映している視点が自分のプレイヤーかを比べる所
  viewOffset: { bytes: '49 8B 85 ?? ?? ?? ?? 49 39 85 ** ** ** ** 0F 85', min: 8, max: 0x100000 },
  // 視点が持つカメラを描画処理へ渡す所
  cameraOffset: { bytes: '49 8D 86 ?? ?? ?? ?? 49 8D 8E ?? ?? ?? ?? 49 8D 96 ** ** ** ** 4D 8D 85 ?? ?? ?? ?? 48 89 44 24', min: 8, max: 0x100000 },
  // カメラが画面上の点の向きを求める関数
  fovOffset: { bytes: 'F3 0F 10 81 ** ** ** ** 49 8B F0 F3 0F 59 05 ?? ?? ?? ?? 48 8B DA 48 8B F9', min: 0x88, max: 0x1000 },
  positionOffset: { bytes: '48 8B 47 ** 48 8D 4E 18 0F 28 E0 48 89 06', min: 0x68, max: 0x68 },
});

const CHUNK_SIZE = 1024 * 1024;
const MAX_IMAGE_SIZE = 256 * 1024 * 1024;

function parsePattern(text) {
  const tokens = text.split(' ');
  const fixed = tokens.map((token) => (token === '??' || token === '**' ? -1 : parseInt(token, 16)));
  let best = { start: 0, length: 0 };
  for (let start = 0; start < fixed.length; start += 1) {
    let end = start;
    while (end < fixed.length && fixed[end] >= 0) end += 1;
    if (end - start > best.length) best = { start, length: end - start };
  }
  return {
    fixed,
    anchorStart: best.start,
    anchor: Buffer.from(fixed.slice(best.start, best.start + best.length)),
    valueStart: tokens.indexOf('**'),
    valueLength: tokens.filter((token) => token === '**').length,
  };
}

function* occurrences(image, needle) {
  for (let at = image.indexOf(needle); at >= 0; at = image.indexOf(needle, at + 1)) yield at;
}

// 見つかった値がすべて同じで、範囲に収まるときだけ返す。
function findOffset(image, { bytes, min, max }) {
  const pattern = parsePattern(bytes);
  const values = new Set();
  for (const at of occurrences(image, pattern.anchor)) {
    const start = at - pattern.anchorStart;
    if (start < 0 || start + pattern.fixed.length > image.length) continue;
    if (!pattern.fixed.every((byte, index) => byte < 0 || image[start + index] === byte)) continue;
    values.add(image.readUIntLE(start + pattern.valueStart, pattern.valueLength));
  }
  if (values.size !== 1) return 0;
  const [value] = values;
  return value >= min && value <= max ? value : 0;
}

function uint32(value) { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value); return buffer; }
function uint64(value) { const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(value)); return buffer; }

// MSVC の RTTI をたどる: 型名 -> TypeDescriptor -> CompleteObjectLocator -> vtable の直前のポインタ。
function findVtable(image, base, className) {
  const found = new Set();
  for (const nameAt of occurrences(image, Buffer.from(`.?AU${className}@@\0`, 'latin1'))) {
    const descriptor = nameAt - 0x10;
    if (descriptor <= 0) continue;
    for (const at of occurrences(image, uint32(descriptor))) {
      const locator = at - 12;
      if (locator < 0 || locator + 24 > image.length) continue;
      if (image.readUInt32LE(locator) !== 1 || image.readUInt32LE(locator + 4) !== 0 || image.readUInt32LE(locator + 20) !== locator) continue;
      for (const pointer of occurrences(image, uint64(base + locator))) if (pointer % 8 === 0) found.add(pointer + 8);
    }
  }
  return found.size === 1 ? [...found][0] : 0;
}

function findGameLayout(image, base) {
  const layout = {};
  for (const [key, className] of Object.entries(CLASS_NAMES)) layout[key] = findVtable(image, base, className);
  for (const [key, pattern] of Object.entries(OFFSET_PATTERNS)) layout[key] = findOffset(image, pattern);
  const missing = Object.keys(layout).filter((key) => !layout[key]);
  return { layout: missing.length === 0 ? layout : null, missing };
}

// 起動中の exe 本体を読む。読めないときは例外（少し待ってやり直せる失敗）。
function readModuleImage(memory, base) {
  const failed = () => new Error('ゲーム本体を読み取れません。');
  const header = memory.read(base, 0x1000);
  if (!header || header.readUInt16LE(0) !== 0x5a4d) throw failed();
  const pe = header.readUInt32LE(0x3c);
  if (pe + 0x108 > header.length || header.readUInt32LE(pe) !== 0x4550) throw failed();
  const imageSize = header.readUInt32LE(pe + 0x50);
  if (imageSize < header.length || imageSize > MAX_IMAGE_SIZE) throw failed();
  const image = Buffer.alloc(imageSize);
  const sections = pe + 24 + header.readUInt16LE(pe + 20);
  for (let index = 0; index < header.readUInt16LE(pe + 6); index += 1) {
    const at = sections + index * 40;
    if (at + 40 > header.length) throw failed();
    const name = header.toString('latin1', at, at + 8).replace(/\0+$/, '');
    if (!['.text', '.rdata', '.data'].includes(name)) continue;
    const start = header.readUInt32LE(at + 12);
    const end = Math.min(start + header.readUInt32LE(at + 8), imageSize);
    for (let offset = start; offset < end; offset += CHUNK_SIZE) {
      const chunk = memory.read(base + offset, Math.min(CHUNK_SIZE, end - offset));
      if (!chunk) throw failed();
      chunk.copy(image, offset);
    }
  }
  return image;
}

module.exports = { CLASS_NAMES, OFFSET_PATTERNS, findGameLayout, readModuleImage };
