const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('allyMarkers', {
  onMarkers: (callback) => { ipcRenderer.on('ally-markers', (_event, markers) => callback(markers)); },
  // ゲーム内描画のとき: 印の見た目を1枚の画像にまとめて返す。
  onSprites: (callback) => { ipcRenderer.on('ally-marker-sprites', (_event, request) => ipcRenderer.send('ally-marker-sprites', callback(request))); },
});
