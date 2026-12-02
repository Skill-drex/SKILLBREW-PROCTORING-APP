// Preload script of the app's own windows (status, timeline): they can send messages to the engine, nothing else.
const { contextBridge, ipcRenderer } = require("electron");
if (location.protocol === "skillbrew-proctor-ui:") contextBridge.exposeInMainWorld("sbHost", { sendMessage: (msg) => ipcRenderer.invoke("sb:message", msg) });
