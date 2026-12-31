// @ts-check
// Joining and leaving a session's room, and what a dropped socket leaves
// behind. Registered per connection by initSockets (socketManager.js).
import { getSessionByRoomToken } from "../../services/servicesSessions.js";
import { getActiveUserById } from "../../services/servicesAuth.js";
import { mediaAccessFor } from "../../lib/liveKit.js";
import { logger } from "../../lib/logger.js";
import { SOCKET_EVENTS, SOCKET_LIFECYCLE } from "../socketEvents.js";
import { onEvent, traceOut, sessionRoomsOf } from "../socketShared.js";
import { recordingRooms, recordingStatePayload, broadcastRecording, seedAnswers } from "../recordingRooms.js";
import { announceLeft, cancelDeparture, depart, replaceDeparted } from "../departures.js";
import { broadcastStage, enterStage, isHostOf, peopleOn, sendsIn, stagePayload } from "../lectureStages.js";

// Whether admitting one more socket puts the room over its limit.
//
// Pulled out as its own function because the comparison is `>` and not `>=`, and
// that is only correct given WHERE it is called: the join now happens first, so
// `occupants` already counts the socket being admitted. Inlined, the next person
// to read it has every reason to "fix" it back to `>=` and quietly make every
// room one seat short.
export const exceedsCapacity = (occupants, maxParticipants) =>
  Boolean(maxParticipants) && occupants > maxParticipants;

export const registerRoomHandlers = (io, socket) => {
  // Each connection is identified by socket.id — the stable key for every
  // peer in the mesh. Existing members are notified of a newcomer and are the
  // ones who initiate the offer toward it (socket.to() excludes the sender),
  // which keeps the handshake glare-free. The userId/role we broadcast come
  // from the verified token, not from the client payload.
  // A valid token alone used to be enough to join any string as a room, so a
  // client could sit in a room for a session that had ended or never existed.
  // The room token stays the capability — knowing it is what grants access —
  // but the session behind it now has to be real and still running.
  onEvent(socket, SOCKET_EVENTS.JOIN_ROOM, async ({ roomToken, previousId }) => {
    try {
      // The handshake checked the account once; a socket can outlive that by
      // hours. Re-asked on every join (which is also every reconnect), so a
      // deactivated user's open connection cannot enter another room.
      const stillActive = await getActiveUserById(socket.user.id);
      if (!stillActive) {
        logger.debug(`[socket] join refused for ${socket.id}: account no longer active`);
        socket.emit(SOCKET_EVENTS.JOIN_ERROR, { message: "Unauthorized" });
        return socket.disconnect(true);
      }

      const session = await getSessionByRoomToken(roomToken);
      if (!session || !session.is_active) {
        socket.leave(roomToken);
        logger.debug(`[socket] join refused for ${socket.id}: session missing or ended`);
        traceOut(socket.id, SOCKET_EVENTS.JOIN_ERROR);
        return socket.emit(SOCKET_EVENTS.JOIN_ERROR, { message: "Session not found or has ended" });
      }

      // A scheduled session exists before it begins, and its room must not.
      // Otherwise the first person to try the link ten minutes early sits alone
      // in a room the host has not opened, and the host arrives to find people
      // already "in" a session that never started.
      if (!session.started_at) {
        logger.debug(`[socket] join refused for ${socket.id}: session ${session.id} has not started`);
        traceOut(socket.id, SOCKET_EVENTS.JOIN_ERROR);
        return socket.emit(SOCKET_EVENTS.JOIN_ERROR, { message: "This session has not started yet" });
      }

      // Prepared before the join: nothing may be awaited between joining and
      // counting (below).
      const access = await mediaAccessFor({
        roomToken, socketId: socket.id, displayName: socket.user.displayName, sends: sendsIn(roomToken, session, socket),
      });

      // max_participants has been stored since the first migration and never
      // enforced anywhere.
      //
      // Join FIRST, then count, then step back out if that put the room over.
      // Counting before joining reads a number that the await above has already
      // made stale: two clients arriving together both see the room one short of
      // full and both proceed. Joining and counting sit next to each other with
      // no await between them, so on a single event loop no other join can
      // interleave — the count each one reads already includes itself and every
      // socket that got in first.
      //
      // One room per socket. Chat sends to "the room this socket is in", and
      // with two of them it picked one arbitrarily. Joining a new room leaves
      // the previous one, announced the same way a disconnect is. Re-joining
      // the room it is already in changes nothing.
      if (socket.rooms.has(roomToken)) {
        logger.debug(`[socket] ${socket.id} already in session ${session.id}`);
        // Asked again by a browser that lost the media server: a new admission.
        socket.emit(SOCKET_EVENTS.MEDIA_ACCESS, access);
        return;
      }
      for (const previous of sessionRoomsOf(socket)) {
        socket.leave(previous);
        announceLeft(io, socket, previous);
      }
      replaceDeparted(previousId, socket.user.id);
      socket.join(roomToken);
      // Gone while we were asking: a closed socket joins nothing, and its
      // departure has been and gone.
      if (!socket.rooms.has(roomToken)) return;
      const occupants = io.sockets.adapter.rooms.get(roomToken)?.size ?? 0;
      // Never the host: a room its listeners filled first would be a lecture
      // with nobody to give it.
      if (exceedsCapacity(occupants, session.max_participants) && !isHostOf(session, socket.user)) {
        socket.leave(roomToken);
        logger.debug(`[socket] join refused for ${socket.id}: room full (${occupants - 1})`);
        traceOut(socket.id, SOCKET_EVENTS.JOIN_ERROR);
        return socket.emit(SOCKET_EVENTS.JOIN_ERROR, { message: "Session is full" });
      }

      logger.info(`[socket] ${socket.id} joined session ${session.id} (${occupants} in room)`);
      // First, so the browser knows how this room's media travels before any
      // offer reaches it.
      traceOut(socket.id, SOCKET_EVENTS.MEDIA_ACCESS);
      socket.emit(SOCKET_EVENTS.MEDIA_ACCESS, access);
      const stage = enterStage(roomToken, session, socket);
      if (stage) {
        traceOut(socket.id, SOCKET_EVENTS.STAGE_STATE);
        socket.emit(SOCKET_EVENTS.STAGE_STATE, { ...stagePayload(stage), people: peopleOn(stage) });
      }
      // Whether the room is being recorded, told to every newcomer — also
      // when it is not, which is how a host whose connection dropped learns
      // the room has forgotten its recording and announces it again.
      // Someone arriving mid-recording is asked like everyone else, and is
      // not recorded until they say yes — unless they already answered
      // before a dropped connection.
      const recording = recordingRooms.get(roomToken);
      if (recording) {
        await seedAnswers(io, roomToken, recording);
        broadcastRecording(io, roomToken);
      } else {
        traceOut(socket.id, SOCKET_EVENTS.RECORDING_STATE);
        socket.emit(SOCKET_EVENTS.RECORDING_STATE, recordingStatePayload(null));
      }
      traceOut(`room ${session.id}`, SOCKET_EVENTS.USER_JOINED);
      socket.to(roomToken).emit(SOCKET_EVENTS.USER_JOINED, {
        socketId: socket.id,
        userId: socket.user.id,
        role: socket.user.role,
        displayName: socket.user.displayName,
      });
      // The lecturer has arrived.
      if (stage && isHostOf(session, socket.user)) broadcastStage(io, roomToken);
    } catch (err) {
      logger.error(`[socket] join-room failed: ${err.message}`);
      socket.emit(SOCKET_EVENTS.JOIN_ERROR, { message: "Could not join the session" });
    }
  });

  // Leaving is only meaningful for a room this socket is actually in. Without
  // the guard the token alone was enough to announce somebody else's departure
  // into any room whose token was known — and the tokens are not secret from a
  // signed-in user, since the sessions list hands them out.
  onEvent(socket, SOCKET_EVENTS.LEAVE_ROOM, ({ roomToken }) => {
    if (!socket.rooms.has(roomToken)) {
      logger.debug(`[socket] leave-room from ${socket.id} ignored: not in ${roomToken}`);
      return;
    }
    socket.leave(roomToken);
    announceLeft(io, socket, roomToken);
  });
};

// A dropped connection restored with its rooms. The session may have ended
// meanwhile: closeRoom empties a room of the sockets in it, and this one was
// not, so it is asked here — otherwise it could go on talking in a room that
// is over.
export const resumeRooms = async (socket) => {
  cancelDeparture(socket.id);
  for (const room of sessionRoomsOf(socket)) {
    try {
      const session = await getSessionByRoomToken(room);
      if (session?.is_active) continue;
    } catch (err) {
      // The database not answering is no reason to throw anyone out.
      logger.error(`[socket] could not re-check a restored room: ${err.message}`);
      continue;
    }
    socket.leave(room);
    socket.emit(SOCKET_EVENTS.SESSION_ENDED);
  }
};

export const registerDisconnectHandlers = (io, socket) => {
  // Use `disconnecting`, not `disconnect`: rooms are still populated here, so
  // we can tell the room which peer is leaving.
  // Whether it is told now or after a wait is departures.js's.
  socket.on(SOCKET_LIFECYCLE.DISCONNECTING, (reason) => depart(io, socket, sessionRoomsOf(socket), reason));

  socket.on(SOCKET_LIFECYCLE.DISCONNECT, (reason) =>
    logger.info(`[socket] disconnected ${socket.id} (${reason})`)
  );
};
