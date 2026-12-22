'use strict';

// ゲームの更新後の確認用: node scripts/check-game-layout.js <stormworks64.exe のパス>...
// exe のファイルを読むだけで、必要な場所が割り出せるかを表示する。
const fs = require('node:fs');
const { findGameLayout } = require('../src/main/game-layout');

function loadImage(file) {
  const raw = fs.readFileSync(file);
  const pe = raw.readUInt32LE(0x3c);
  const image = Buffer.alloc(raw.readUInt32LE(pe + 0x50));
  const sections = pe + 24 + raw.readUInt16LE(pe + 20);
  for (let index = 0; index < raw.readUInt16LE(pe + 6); index += 1) {
    const at = sections + index * 40;
    const [size, address, rawSize, rawAt] = [8, 12, 16, 20].map((offset) => raw.readUInt32LE(at + offset));
    raw.copy(image, address, rawAt, rawAt + Math.min(size, rawSize));
  }
  return { image, base: Number(raw.readBigUInt64LE(pe + 0x30)), version: /v1\.\d+\.\d+/.exec(raw.toString('latin1'))?.[0] || '不明' };
}

for (const file of process.argv.slice(2)) {
  const { image, base, version } = loadImage(file);
  const startedAt = performance.now();
  const { layout, missing } = findGameLayout(image, base);
  console.log(`${layout ? 'OK' : 'NG'} ${version} ${file} (${Math.round(performance.now() - startedAt)} ms)`);
  if (layout) console.log(`   ${Object.entries(layout).map(([key, value]) => `${key}=0x${value.toString(16)}`).join(' ')}`);
  else { console.log(`   見つからない: ${missing.join(', ')}`); process.exitCode = 1; }
}
