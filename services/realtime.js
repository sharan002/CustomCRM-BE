// Holds the Socket.IO instance so any service can push events without importing server.js.
// SaaS: every room is prefixed with the workspace id ("t:<id>:…"), so events never cross workspaces.
const tenancy = require("./tenancy");

let io = null;
const room = (suffix = "") => {
  const t = tenancy.currentTenant();
  return t ? `t:${t.id}${suffix ? `:${suffix}` : ""}` : null;
};

// Drop-in for code that used `io.emit(...)` / `io.to(...)`: always scoped to the current workspace.
const scoped = {
  emit(event, payload) { const r = room(); if (io && r) io.to(r).emit(event, payload); return true; },
  to(suffix) { const r = room(suffix); return io && r ? io.to(r) : { emit: () => false }; },
};

module.exports = {
  setIo(instance) { io = instance; },
  getIo() { return io ? scoped : null; },
  raw() { return io; },
  room,
  scoped,
  toUser(username, event, payload) { const r = room(`user:${username}`); if (io && username && r) io.to(r).emit(event, payload); },
  toAdmins(event, payload) { const r = room("role:admin"); if (io && r) io.to(r).emit(event, payload); },
  toAll(event, payload) { const r = room(); if (io && r) io.to(r).emit(event, payload); },
};
