'use strict';

const { VehicleHealth } = require('./vehicle-health');

// WebMap の配信には敵も含まれる。さらに徒歩の人のチームはサーバーの推定（近くの車両など）なので、
// 「RED / BLUE の乗り物に乗っているのを見た人」だけを、そのチームの人として扱う。
const PLAYING_TEAMS = new Set(['RED', 'BLUE']);
// 弾には撃ったときの搭乗者が載っているので、乗っている場所にも、乗っている証拠にも使わない。
const NOT_RIDDEN = new Set(['Human', 'Bullet', 'Missile']);
const SAME_VEHICLE_M = 50;
const DESTROYED_MS = 5000;
const FRAME_TIMEOUT_MS = 3000;
const MAX_PREDICTION_S = 0.4;
const VELOCITY_STEP_MS = 16;
const TICKS_PER_SECOND = 60;
const CORRECTION_MS = 120;
const TELEPORT_M = 100;
const MAX_NAME_LENGTH = 32;

function steamIdOf(item) {
  const id = item.steam_id64 != null ? item.steam_id64 : item.name;
  return id == null ? '' : String(id);
}

function isGone(item) { return item.df === true || item.df === 1; }

// WebMap の座標は x=東西, y=南北, z=高さ。ゲームは y が高さなので並べ替える。
function gamePosition(item) {
  const position = [Number(item.x), Number(item.z), Number(item.y)];
  if ([item.x, item.y, item.z].some((value) => value == null) || !position.every(Number.isFinite)) return null;
  return position;
}

// 乗っている人ごとの、印を付ける行。部品に分かれた乗り物は本体（p_id の行）にまとめる。
// 射出座席のように本体から離れた部品なら、その部品の位置を使う。
function findVehicles(items) {
  const rows = new Map();
  for (const item of items) {
    if (!item || NOT_RIDDEN.has(item.type) || isGone(item)) continue;
    const position = gamePosition(item);
    if (position) rows.set(String(item.id), { item, position });
  }
  const ridden = new Map();
  for (const row of rows.values()) {
    if (!Array.isArray(row.item.player_list_steamid64)) continue;
    const root = rows.get(String(row.item.p_id));
    const isPart = Boolean(root) && root !== row;
    const near = isPart && Math.hypot(...row.position.map((value, axis) => value - root.position[axis])) <= SAME_VEHICLE_M;
    for (const id of row.item.player_list_steamid64) {
      if (id == null || String(id) === '') continue;
      // 本体の行には部品に乗る人も写されるので、実際に座っている部品の行を優先する。
      if (isPart || !ridden.has(String(id))) ridden.set(String(id), near ? root : row);
    }
  }
  return { rows, ridden };
}

function cleanName(value) {
  const name = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return Array.from(name || 'Unknown').slice(0, MAX_NAME_LENGTH).join('');
}

class AllyTracker {
  constructor(ownSteamId, ownUserName) {
    this.ownSteamId = String(ownSteamId || '');
    this.ownUserName = String(ownUserName || '');
    this.ownTeam = null;
    this.confirmedTeams = new Map();
    this.motions = new Map();
    this.allies = [];
    this.lastFrameAt = -Infinity;
    this.health = new VehicleHealth();
    this.battleId = null;
    this.recentRides = new Map();
    this.wrecks = new Map();
  }

  handleMessage(message, now) {
    if (!message || typeof message !== 'object') return;
    // 新しい試合ではチームが入れ替わるので、前の試合で見たチームは使わない。
    if (message.type === 'battle_start') {
      this.startBattle(message.battle_id);
      return;
    }
    // 接続のたびに届く今の試合の状態。切れている間に次の試合が始まっていたら、開始として扱う。
    if (message.type === 'battle_state') {
      if (!message.active || message.battle_id == null) return;
      if (this.battleId !== null && this.battleId !== message.battle_id) this.startBattle(message.battle_id);
      this.battleId = message.battle_id;
      return;
    }
    if (message.type === 'battle_kill') {
      this.destroy(message.kill?.victim?.id, now);
      return;
    }
    // 位置のフレームは type が 'vehicle'。ほかのイベントには data の配列がない。
    if (!Array.isArray(message.data)) return;
    for (const id of this.health.update(message.data, now)) this.destroy(id, now);
    this.confirmSeats(message.data);
    this.updateAllies(message, now);
    this.lastFrameAt = now;
  }

  startBattle(battleId) {
    this.battleId = battleId ?? null;
    this.confirmedTeams.clear();
    this.allies = [];
    this.health.startBattle();
    this.recentRides.clear();
    this.wrecks.clear();
  }

  // 直前まで味方が乗っていた乗り物だけを、撃破として数秒表示する。撃破の通知は消えた後に届くことがある。
  destroy(vehicleId, now) {
    const id = String(vehicleId);
    const ride = this.recentRides.get(id);
    if (!ride || this.wrecks.has(id) || now - ride.at > DESTROYED_MS) return;
    this.wrecks.set(id, { name: ride.names.join('、'), motion: ride.motion, until: now + DESTROYED_MS });
  }

  confirmSeats(items) {
    const seats = new Map();
    for (const item of items) {
      if (!item || NOT_RIDDEN.has(item.type) || isGone(item) || !Array.isArray(item.player_list_steamid64)) continue;
      for (const id of item.player_list_steamid64) {
        if (id == null || String(id) === '') continue;
        const key = String(id);
        const team = PLAYING_TEAMS.has(item.team) ? item.team : null;
        // 複数の乗り物に載っていて食い違うときは、確かではないので使わない。
        seats.set(key, seats.has(key) && seats.get(key) !== team ? null : team);
      }
    }
    for (const [id, team] of seats) {
      if (team) this.confirmedTeams.set(id, team);
      else this.confirmedTeams.delete(id);
    }
  }

  teamOf(id, human) {
    const confirmed = this.confirmedTeams.get(id);
    if (!confirmed) return null;
    // サーバーの判定が別のチームを指しているときは、どちらとも決めない。
    if (PLAYING_TEAMS.has(human.team) && human.team !== confirmed) return null;
    return confirmed;
  }

  // 自分がまだ乗っていないときは、自分が出したビークルと、WebMap で選んでいるチームから決める。
  // どちらも RED / BLUE で食い違わないときだけ使う。味方かどうかの判定には使わない。
  findOwnTeam(message, human) {
    if (this.confirmedTeams.has(this.ownSteamId)) return this.teamOf(this.ownSteamId, human);
    const teams = new Set();
    for (const item of message.data) {
      if (!item || NOT_RIDDEN.has(item.type) || isGone(item) || item.author == null) continue;
      if (String(item.author) === this.ownSteamId && PLAYING_TEAMS.has(item.team)) teams.add(item.team);
    }
    for (const team of PLAYING_TEAMS) {
      const selected = message.selectTeamPlayerList?.[team];
      if (this.ownUserName && Array.isArray(selected) && selected.includes(this.ownUserName)) teams.add(team);
    }
    if (teams.size !== 1) return null;
    const [team] = teams;
    return PLAYING_TEAMS.has(human.team) && human.team !== team ? null : team;
  }

  updateAllies(message, now) {
    const humans = new Map();
    for (const item of message.data) {
      if (!item || item.type !== 'Human' || isGone(item)) continue;
      const id = steamIdOf(item);
      const position = gamePosition(item);
      if (id && position) humans.set(id, { item, position });
    }
    const own = humans.get(this.ownSteamId);
    const ownTeam = own ? this.findOwnTeam(message, own.item) : null;
    this.ownTeam = ownTeam;
    const { rows, ridden } = findVehicles(message.data);
    const ownVehicle = ridden.get(this.ownSteamId);
    const motions = new Map();
    const allies = new Map();
    for (const [id, human] of humans) {
      if (id === this.ownSteamId) continue;
      // 乗っていればビークルの位置、徒歩なら本人の位置。
      const vehicle = ridden.get(id);
      const { item, position } = vehicle || human;
      const key = `${vehicle ? 'vehicle' : 'human'}:${vehicle ? item.id : id}`;
      if (!motions.has(key)) motions.set(key, this.advance(this.motions.get(key), position, item, message.tick_count, now));
      if (!ownTeam || this.teamOf(id, human.item) !== ownTeam) continue;
      // 自分と同じビークルの味方は、自分のビークルに印が重なるだけなので出さない。
      if (vehicle && vehicle === ownVehicle) continue;
      const name = cleanName(human.item.vehicle_name);
      const ally = allies.get(key);
      if (ally) ally.names.push(name);
      // HPは本体の値だけを使う（離れた部品のHPは、乗り物のHPではない）。
      else allies.set(key, { key, names: [name], motion: motions.get(key), vehicleId: vehicle ? String(item.id) : null, hasHealth: Boolean(vehicle) && String(item.p_id) === String(item.id) });
    }
    for (const [id, wreck] of this.wrecks) {
      const row = rows.get(id);
      if (row && now < wreck.until) wreck.motion = this.advance(wreck.motion, row.position, row.item, message.tick_count, now);
    }
    this.motions = motions;
    this.allies = [...allies.values()];
    for (const { vehicleId, names, motion } of this.allies) if (vehicleId) this.recentRides.set(vehicleId, { names, motion, at: now });
    for (const [id, ride] of this.recentRides) if (now - ride.at > DESTROYED_MS) this.recentRides.delete(id);
  }

  advance(previous, position, item, tickCount, now) {
    const poseAge = Number.isFinite(item.pa) && item.pa >= 0 ? item.pa : 0;
    const tick = tickCount != null && Number.isFinite(Number(tickCount)) ? Number(tickCount) - poseAge : null;
    const fresh = { position, velocity: [0, 0, 0], error: [0, 0, 0], at: now - (poseAge * 1000) / TICKS_PER_SECOND, receivedAt: now, tick };
    if (!previous) return fresh;
    if (tick !== null && tick === previous.tick) return previous;
    const elapsed = tick !== null && previous.tick !== null ? (tick - previous.tick) / TICKS_PER_SECOND : (now - previous.receivedAt) / 1000;
    const step = position.map((value, axis) => value - previous.position[axis]);
    if (elapsed <= 0 || elapsed > 2 || Math.hypot(...step) > TELEPORT_M) return fresh;
    fresh.velocity = step.map((value) => value / elapsed);
    // 表示していた場所から新しい予測へ、飛ばずに寄せる。
    const shown = predict(previous, now);
    const target = predict(fresh, now);
    const error = shown.map((value, axis) => value - target[axis]);
    if (Math.hypot(...error) <= TELEPORT_M) fresh.error = error;
    return fresh;
  }

  isReceiving(now) {
    return now - this.lastFrameAt <= FRAME_TIMEOUT_MS;
  }

  // 今の時刻での味方の位置。配信が途切れたら、古い位置は出さない。
  current(now) {
    if (!this.isReceiving(now)) return [];
    const shown = [];
    for (const [id, { name, motion, until }] of this.wrecks) {
      if (now < until) shown.push({ key: `wreck:${id}`, name, players: 0, ...placeAt(motion, now), health: null, destroyed: true, onVehicle: true });
    }
    for (const { key, names, motion, vehicleId, hasHealth } of this.allies) {
      if (vehicleId && now < this.wrecks.get(vehicleId)?.until) continue;
      const health = hasHealth ? this.health.of(vehicleId, now) : null;
      shown.push({ key, name: names.join('、'), players: names.length, ...placeAt(motion, now), health, destroyed: false, onVehicle: Boolean(vehicleId) });
    }
    return shown;
  }
}

function predict(motion, now) {
  const ahead = Math.max(0, Math.min(MAX_PREDICTION_S, (now - motion.at) / 1000));
  const fade = Math.exp(-Math.max(0, now - motion.receivedAt) / CORRECTION_MS);
  return motion.position.map((value, axis) => value + motion.velocity[axis] * ahead + motion.error[axis] * fade);
}

// 今の位置と、次の描画までの間に進む速さ（ずれを寄せる動きも含む）。
function placeAt(motion, now) {
  const position = predict(motion, now);
  const next = predict(motion, now + VELOCITY_STEP_MS);
  return { position, velocity: next.map((value, axis) => ((value - position[axis]) * 1000) / VELOCITY_STEP_MS) };
}

module.exports = { AllyTracker, FRAME_TIMEOUT_MS, cleanName, gamePosition };
