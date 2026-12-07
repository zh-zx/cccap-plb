const { contextBridge, ipcRenderer } = require('electron');

// 最小权限桥接：渲染进程禁用 nodeIntegration，仅能被动接收主进程推送的只读状态与日志。
contextBridge.exposeInMainWorld('printAgentUI', {
  onInit: (cb) => ipcRenderer.on('agent:init', (_e, data) => cb(data)),
  onConfig: (cb) => ipcRenderer.on('agent:config', (_e, data) => cb(data)),
  onStatus: (cb) => ipcRenderer.on('agent:status', (_e, data) => cb(data)),
  onPrinters: (cb) => ipcRenderer.on('agent:printers', (_e, list) => cb(list)),
  onLog: (cb) => ipcRenderer.on('agent:log', (_e, line) => cb(line)),
});
