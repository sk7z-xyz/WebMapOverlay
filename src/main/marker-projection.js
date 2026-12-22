'use strict';

const MIN_DEPTH_M = 0.5;
const MARGIN = 0.02;
// ビークルの印は、機体に重ならないように少し上へ出す（ゲームの y が高さ）。
const VEHICLE_MARKER_HEIGHT_M = 3;

// ゲームの座標を、画面内の割合（左上 0,0 / 右下 1,1）にする。画面の外と後ろは null。
function projectToScreen(camera, position, aspect) {
  const offset = position.map((value, axis) => value - camera.position[axis]);
  const along = (axis) => offset[0] * axis[0] + offset[1] * axis[1] + offset[2] * axis[2];
  const depth = along(camera.forward);
  if (!(depth > MIN_DEPTH_M) || !(aspect > 0)) return null;
  const scale = Math.tan(camera.fov / 2) * depth;
  const x = 0.5 + along(camera.right) / (scale * aspect) / 2;
  const y = 0.5 - along(camera.up) / scale / 2;
  if (x < -MARGIN || x > 1 + MARGIN || y < -MARGIN || y > 1 + MARGIN) return null;
  return { x, y };
}

// 印を出す場所。
function markerPosition({ position: [x, y, z], onVehicle }) {
  return [x, y + (onVehicle ? VEHICLE_MARKER_HEIGHT_M : 0), z];
}

// 距離は、印ではなく味方（またはスポットした地点）までの距離。
function markerContent(camera, { key, name, position, health, destroyed, spot }) {
  const distance = Math.round(Math.hypot(...position.map((value, axis) => value - camera.position[axis])));
  return { key, name, distance, health: health || null, destroyed: Boolean(destroyed), spot: spot || null };
}

// 遠い順に描いて、近い味方を手前にする。
const farthestFirst = (a, b) => b.distance - a.distance;

function buildMarkers(camera, allies, aspect) {
  const markers = [];
  for (const ally of allies) {
    const point = projectToScreen(camera, markerPosition(ally), aspect);
    if (point) markers.push({ ...markerContent(camera, ally), x: point.x, y: point.y });
  }
  return markers.sort(farthestFirst);
}

// ゲーム内描画用。画面のどこに出るかは、描く瞬間にゲーム側が計算する（画面の外の味方も渡す）。
function buildWorldMarkers(camera, allies) {
  return allies.map((ally) => ({ ...markerContent(camera, ally), position: markerPosition(ally), velocity: ally.velocity })).sort(farthestFirst);
}

module.exports = { buildMarkers, buildWorldMarkers, projectToScreen };
