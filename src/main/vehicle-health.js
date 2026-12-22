'use strict';

// 残りHP = max_hp - 受けたダメージの合計（tdmg）。BattleMatchMaker と同じ値になるように、
// 試合開始より前のダメージは引かない（tdmg は試合が変わっても 0 に戻らない）。
const RECENT_DAMAGE_MS = 3000;
const FORGET_MS = 60000;

class VehicleHealth {
  constructor() { this.vehicles = new Map(); }

  // 今回のフレームで残りHPが 0 になった乗り物の id を返す。
  update(items, now) {
    const emptied = [];
    for (const item of items) {
      if (!item || item.id == null || item.tdmg == null) continue;
      const id = String(item.id);
      if (item.df === true || item.df === 1) { this.vehicles.delete(id); continue; }
      const total = Number(item.tdmg);
      if (!Number.isFinite(total)) continue;
      // 最大HPが未設定のとき、サーバーは 0 か項目なしで送る。後で設定されることがあるので、ダメージは覚えておく。
      const max = Number(item.max_hp) > 0 && Number.isFinite(Number(item.max_hp)) ? Number(item.max_hp) : 0;
      let vehicle = this.vehicles.get(id);
      if (!vehicle || vehicle.group !== String(item.g_id)) {
        vehicle = { group: String(item.g_id), max, total, before: 0, recent: 0, hitAt: -Infinity, seenAt: now };
        this.vehicles.set(id, vehicle);
        continue;
      }
      const wasAlive = remaining(vehicle) > 0;
      const damage = total - vehicle.total;
      if (damage > 0) {
        vehicle.recent = now - vehicle.hitAt < RECENT_DAMAGE_MS ? vehicle.recent + damage : damage;
        vehicle.hitAt = now;
      }
      Object.assign(vehicle, { max, total, before: Math.min(vehicle.before, total), seenAt: now });
      if (max > 0 && wasAlive && remaining(vehicle) === 0) emptied.push(id);
    }
    for (const [id, vehicle] of this.vehicles) if (now - vehicle.seenAt > FORGET_MS) this.vehicles.delete(id);
    return emptied;
  }

  startBattle() {
    for (const vehicle of this.vehicles.values()) Object.assign(vehicle, { before: vehicle.total, recent: 0, hitAt: -Infinity });
  }

  of(id, now) {
    const vehicle = this.vehicles.get(String(id));
    if (!vehicle || vehicle.max === 0) return null;
    const hp = remaining(vehicle);
    const recent = now - vehicle.hitAt < RECENT_DAMAGE_MS ? vehicle.recent : 0;
    return {
      // 少しでも残っていれば 0% にはしない。
      percent: hp > 0 ? Math.max(1, Math.floor((hp / vehicle.max) * 100)) : 0,
      recent: Math.round(recent),
      recentPercent: (Math.min(recent, vehicle.max - hp) / vehicle.max) * 100,
    };
  }
}

function remaining({ max, total, before }) { return Math.min(max, Math.max(0, max - (total - before))); }

module.exports = { VehicleHealth };
