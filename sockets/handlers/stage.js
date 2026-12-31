// @ts-check
// Raised hands and the floor in a lecture (PRD LIVE-9; the rules are
// lectureStages.js). Registered per connection by initSockets.
import { logger } from "../../lib/logger.js";
import { SOCKET_EVENTS } from "../socketEvents.js";
import { onEvent, sessionRoomsOf } from "../socketShared.js";
import { broadcastStage, giveFloor, setHand } from "../lectureStages.js";
import { createChatBucket } from "./chat.js";

export const registerStageHandlers = (io, socket) => {
  // Each change is told to everyone, so it is limited like a chat message.
  const allowHand = createChatBucket();

  // The room is the server's own record of where this socket is, never the
  // payload's — the rule chat and recording follow.
  onEvent(socket, SOCKET_EVENTS.RAISE_HAND, (/** @type {{ raised?: boolean }} */ { raised } = {}) => {
    const [room] = sessionRoomsOf(socket);
    if (!room || !allowHand()) return;
    if (setHand(room, socket.id, raised === true)) broadcastStage(io, room);
  });

  onEvent(socket, SOCKET_EVENTS.GIVE_FLOOR, async (/** @type {{ socketId?: string, allowed?: boolean }} */ { socketId, allowed } = {}) => {
    const [room] = sessionRoomsOf(socket);
    if (!room || typeof socketId !== "string") return;
    if (await giveFloor(room, socket.id, socketId, allowed === true)) broadcastStage(io, room);
    else logger.debug(`[socket] give-floor from ${socket.id} refused`);
  });
};
