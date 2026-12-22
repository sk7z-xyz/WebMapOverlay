'use strict';

const { FRAME_TIMEOUT_MS, cleanName, gamePosition } = require('./ally-tracker');

const DEFAULT_LIFETIME_MS = 30000;
const MAX_LIFETIME_MS = 10 * 60 * 1000;
// 通知と位置のフレームは前後して届くことがある。通知の直後は、一覧に載っていなくても消さない。
const LIST_DELAY_MS = 1000;
const FADE_MS = 10000;
const FADE_STEPS = 4;
const MIN_OPACITY = 0.4;

// WebMap のスポット（視線が地形に当たった地点）。敵のチームの分も届く。
// 期限はサーバーの時計なので、この PC の時計とは比べず、受け取ってからの時間とサーバーの一覧で決める。
class SpotTracker {
  constructor(ownSteamId) {
    this.ownSteamId = String(ownSteamId || '');
    this.spots = new Map();
    this.removed = new Set();
    this.lastFrameAt = -Infinity;
    this.battleId = null;
  }

  handleMessage(message, now, wallClock = Date.now()) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'unknown_tank_spot') {
      this.add(message, now, lifetimeOf(message));
    } else if (message.type === 'unknown_tank_spot_removed') {
      const id = String(message.spot_id);
      this.spots.delete(id);
      this.removed.add(id);
    } else if (message.type === 'battle_start') {
      this.startBattle(message.battle_id);
    } else if (message.type === 'battle_end') {
      this.battleId = null;
    } else if (message.type === 'battle_state') {
      const battleId = message.active ? message.battle_id ?? null : null;
      if (battleId !== null && battleId !== this.battleId) this.startBattle(battleId);
      this.battleId = battleId;
    } else if (Array.isArray(message.data) && Array.isArray(message.unknown_tank_spots)) {
      this.updateList(message.unknown_tank_spots, now, wallClock);
    }
  }

  // サーバーは前の試合のスポットを期限まで配り続ける。試合ごとにチームが変わるので、ここで捨てる。
  startBattle(battleId) {
    this.battleId = battleId ?? null;
    for (const [id, spot] of this.spots) {
      if (this.isCurrentBattle(spot.battleId)) continue;
      this.spots.delete(id);
      this.removed.add(id);
    }
  }

  isCurrentBattle(battleId) {
    return this.battleId === null || battleId === undefined || battleId === this.battleId;
  }

  updateList(list, now, wallClock) {
    // つないだ直後の一覧だけは、いつスポットされたか分からないので、時計から見積もる。
    const continued = now - this.lastFrameAt <= FRAME_TIMEOUT_MS;
    this.lastFrameAt = now;
    const listed = new Set();
    for (const item of list) {
      if (!item || item.id == null) continue;
      const id = String(item.id);
      listed.add(id);
      if (this.removed.has(id) || this.spots.has(id)) continue;
      const lifetime = lifetimeOf(item);
      const rest = continued ? lifetime : Math.max(0, Math.min(lifetime, Number(item.expires_at) - wallClock));
      this.add(item, now, Number.isFinite(rest) ? rest : lifetime);
    }
    for (const [id, spot] of this.spots) {
      spot.listed = listed.has(id);
      if (!spot.listed && now - spot.receivedAt > LIST_DELAY_MS) this.spots.delete(id);
    }
    for (const id of this.removed) if (!listed.has(id)) this.removed.delete(id);
  }

  add(item, now, rest) {
    const position = gamePosition(item);
    if (item.id == null || !position || !this.isCurrentBattle(item.battle_id)) return;
    const detector = String(item.detector_steam_id64 ?? '');
    // 1人につき1か所だけ。
    for (const [id, spot] of this.spots) if (detector && spot.detector === detector) this.spots.delete(id);
    this.spots.set(String(item.id), { position, detector, team: item.team, name: cleanName(item.detector_name), battleId: item.battle_id, receivedAt: now, until: now + rest, listed: false });
  }

  // allies は AllyTracker。自分のスポットと、味方と確かめられた人のスポットだけを返す。
  current(now, allies) {
    const shown = [];
    const fresh = now - this.lastFrameAt <= FRAME_TIMEOUT_MS;
    for (const [id, spot] of this.spots) {
      if (now >= spot.until && !(spot.listed && fresh)) continue;
      if (spot.detector !== this.ownSteamId && !isAllySpot(spot, allies)) continue;
      const step = Math.ceil(((spot.until - now) / FADE_MS) * FADE_STEPS) / FADE_STEPS;
      const opacity = Math.max(MIN_OPACITY, Math.min(1, step));
      shown.push({ key: `spot:${id}`, name: spot.name, position: spot.position, velocity: [0, 0, 0], spot: { opacity } });
    }
    return shown;
  }
}

// スポットのチームは、乗ったことのない人ではサーバーの推定。味方の印と同じく、
// そのチームの乗り物に乗っているのを見た人だけを味方とする。
function isAllySpot(spot, { ownTeam, confirmedTeams }) {
  return Boolean(ownTeam) && spot.team === ownTeam && confirmedTeams.get(spot.detector) === ownTeam;
}

function lifetimeOf(item) {
  const lifetime = Number(item.expires_at) - Number(item.detected_at);
  return lifetime > 0 && lifetime <= MAX_LIFETIME_MS ? lifetime : DEFAULT_LIFETIME_MS;
}

module.exports = { SpotTracker };
