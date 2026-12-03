// Holds the Socket.IO instance so any service can push events without importing server.js.
let io = null;
module.exports = {
  setIo(instance) { io = instance; },
  getIo() { return io; },
  toUser(username, event, payload) { if (io && username) io.to(`user:${username}`).emit(event, payload); },
  toAdmins(event, payload) { if (io) io.to("role:admin").emit(event, payload); },
  toAll(event, payload) { if (io) io.emit(event, payload); },
};
