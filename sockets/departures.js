// @ts-check
// Leaving a room, and the wait before a dropped connection counts as leaving.
//
// The socket carries signalling, not media: when it drops for a moment, the
// people in the room usually still hear each other. Announcing USER_LEFT at
// once made everyone hang up on someone whose voice was still arriving. So a
// connection that dropped by itself is given GRACE_MS to come back — socket.io
// restores it with the same id and rooms (connectionStateRecovery, in
// socketManager.js) — and only then is the room told. Leaving on purpose is
// announced at once, as before.
import { removeFromMediaRoom } from "../lib/liveKit.js";
import { logger } from "../lib/logger.js";
import { SOCKET_EVENTS } from "./socketEvents.js";
import { traceOut } from "./socketShared.js";
import { leaveRecording } from "./recordingRooms.js";
import { leaveStage } from "./lectureStages.js";

export const RECOVERY_MS = 20_000;
// Longer than socket.io will still restore a connection, so nobody can come
// back to a room that was already told they left.
const GRACE_MS = RECOVERY_MS + 2_000;

// The reasons for a disconnect that nobody chose.
const DROPPED = new Set(["transport close", "transport error", "ping timeout"]);

/** @type {Map<string, { userId: number, rooms: string[], timer: NodeJS.Timeout, announce: () => void }>} */
const pending = new Map();

/** The room hears that this socket left, and what the room kept of it goes with it. */
export const announceLeft = (io, socket, room) => {
  leaveRecording(io, socket, room);
  traceOut("room", SOCKET_EVENTS.USER_LEFT);
  // The socket is out of the room, or being closed, so this reaches the others.
  socket.to(room).emit(SOCKET_EVENTS.USER_LEFT, { socketId: socket.id });
  leaveStage(io, socket, room);
  void removeFromMediaRoom(room, socket.id);
};

/** A disconnecting socket: announced now, or once the grace has passed. */
export const depart = (io, socket, rooms, reason) => {
  if (rooms.length === 0) return;
  const announce = () => {
    pending.delete(socket.id);
    for (const room of rooms) announceLeft(io, socket, room);
  };
  if (!DROPPED.has(reason)) return announce();
  logger.debug(`[socket] ${socket.id} dropped (${reason}) — waiting for it to come back`);
  const timer = setTimeout(announce, GRACE_MS);
  timer.unref();
  pending.set(socket.id, { userId: socket.user.id, rooms, timer, announce });
};

/**
 * Dropped, and may still come back to this room. socket.io keeps what is sent
 * to it meanwhile and delivers it then, so the room goes on speaking to it.
 */
export const isAwaited = (socketId, room) => pending.get(socketId)?.rooms.includes(room) ?? false;

/** It came back in time: nobody was told anything, and nobody will be. */
export const cancelDeparture = (socketId) => {
  const waiting = pending.get(socketId);
  if (!waiting) return;
  clearTimeout(waiting.timer);
  pending.delete(socketId);
};

/**
 * It came back as a NEW socket (the recovery did not succeed) and names the
 * one it was: that one is announced now rather than left as a second, frozen
 * tile of the same person. Only a socket of the same user is.
 */
export const replaceDeparted = (previousId, userId) => {
  const waiting = typeof previousId === "string" ? pending.get(previousId) : undefined;
  if (!waiting || waiting.userId !== userId) return;
  clearTimeout(waiting.timer);
  waiting.announce();
};
