'use strict';

const { MAX_MARKERS } = require('./marker-writer');

const SPRITE_INTERVAL_MS = 100;
const SPRITE_TIMEOUT_MS = 1000;
const HOOK_TIMEOUT_MS = 3000;

// ゲーム内描画のときの味方の印。見た目は中身が変わったときだけ作り直し、位置は毎回書く。
class IngameMarkers {
  constructor(writer, requestSprites) {
    this.writer = writer;
    this.requestSprites = requestSprites;
    this.requestId = 0;
    this.requestedAt = -Infinity;
    this.waiting = false;
    this.contentKey = '';
    this.serial = 0;
    this.sprites = new Map();
    this.startedAt = null;
  }

  // markers は遠い順（近い味方を手前に描く）。source はゲーム内のカメラの場所。
  update(markers, { scale, pid, source }, now) {
    this.startedAt ??= now;
    const near = markers.slice(-MAX_MARKERS);
    this.refreshSprites(near, scale, now);
    const shown = [];
    for (const { key, position, velocity } of near) {
      const sprite = this.sprites.get(key);
      if (sprite) shown.push({ position, velocity, sprite });
    }
    this.writer.positions(this.serial, shown, pid, source);
  }

  refreshSprites(markers, scale, now) {
    if (markers.length === 0) return;
    if (now - this.requestedAt < (this.waiting ? SPRITE_TIMEOUT_MS : SPRITE_INTERVAL_MS)) return;
    // 近い順に並べ、画像に入りきらないときは遠い味方を省く。
    const contents = markers.map(({ key, name, distance, health, destroyed, spot }) => ({ key, name, distance, health, destroyed, spot })).reverse();
    // 並び順だけが変わったときは作り直さない。
    const contentKey = JSON.stringify([scale, [...contents].sort((a, b) => (a.key < b.key ? -1 : 1))]);
    if (!this.waiting && contentKey === this.contentKey) return;
    this.contentKey = contentKey;
    this.requestedAt = now;
    this.waiting = true;
    this.requestId += 1;
    this.requestSprites({ id: this.requestId, scale, markers: contents });
  }

  // 描画用のページが作った画像。古い依頼への返事は使わない。
  receive({ id, width, height, pixels, sprites }) {
    if (id !== this.requestId || !this.waiting) return;
    this.waiting = false;
    const serial = this.writer.atlas(pixels, width, height);
    if (!serial) { this.contentKey = ''; return; }
    this.serial = serial;
    this.sprites = new Map(sprites.map((sprite) => [sprite.key, sprite]));
  }

  // ゲームに入っている描画部品が、印に対応していない（更新前のもの）か、動いていない。
  hookMissing(now) {
    if (this.startedAt === null || now - this.startedAt < HOOK_TIMEOUT_MS) return false;
    const age = this.writer.hookAge();
    return age < 0 || age > HOOK_TIMEOUT_MS;
  }

  clear() {
    this.startedAt = null;
    this.writer.positions(this.serial, [], 0, null);
  }
}

module.exports = { IngameMarkers };
