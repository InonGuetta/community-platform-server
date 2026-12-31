// @ts-check
// Who may be seen and heard in a lecture (PRD LIVE-9), room by room.
//
// A session of the "webinar" type is a lecture: only the host is seen and
// heard. A listener who wants to speak raises a hand, and the host gives them
// the floor — or offers it to someone who did not ask, which is harmless: a
// microphone opens only when its owner opens it, in their own browser.
//
// In memory, like recordingRooms: it describes sockets, which exist only in
// this process. Someone is in it from joining until their departure is
// announced (departures.js), so whoever drops for a moment keeps their place,
// their raised hand and the floor.
import { SOCKET_EVENTS } from "./socketEvents.js";
import { traceOut } from "./socketShared.js";
import { changeSending } from "../lib/liveKit.js";

// Besides the host. Each voice is one more for the host's browser to pass on,
// and more than a few people talking at once is a group session.
export const MAX_SPEAKERS = 3;

/**
 * @typedef {object} Stage
 * @property {Map<string, { displayName: string | null, isHost: boolean }>} people  by socket id, in order of
 *   arrival. A host may be there twice, from two devices.
 * @property {Set<string>} hands  in the order they were raised
 * @property {Map<string, string>} speakers  who has the floor → the host socket that gave it. With
 *   no media server that is the browser passing their voice on to everybody.
 */

/** @type {Map<string, Stage>} */
const stages = new Map();

const isLecture = (session) => session.session_type === "webinar";
export const isHostOf = (session, user) => Number(session.host_id) === Number(user.id);

/** What the room is told of its stage. Exported for the tests. @param {Stage} stage */
export const stagePayload = (stage) => ({
  hosts: [...stage.people].filter(([, person]) => person.isHost).map(([socketId]) => socketId),
  speakers: [...stage.speakers].map(([socketId, by]) => ({ socketId, by })),
  hands: [...stage.hands],
  full: stage.speakers.size >= MAX_SPEAKERS,
});

/** Everyone there, for a newcomer: nobody else introduces listeners to each other. @param {Stage} stage */
export const peopleOn = (stage) =>
  [...stage.people].map(([socketId, { displayName }]) => ({ socketId, displayName }));

export const broadcastStage = (io, room) => {
  const stage = stages.get(room);
  if (!stage) return;
  traceOut("room", SOCKET_EVENTS.STAGE_STATE);
  io.to(room).emit(SOCKET_EVENTS.STAGE_STATE, stagePayload(stage));
};

/**
 * What this socket may send to the room's media server, if there is one.
 * @returns {import("../lib/liveKit.js").Sends}
 */
export const sendsIn = (room, session, socket) => {
  if (!isLecture(session) || isHostOf(session, socket.user)) return "all";
  return stages.get(room)?.speakers.has(socket.id) ? "voice" : "nothing";
};

/** A socket just admitted to a room. Null when its session is not a lecture. */
export const enterStage = (room, session, socket) => {
  if (!isLecture(session)) return null;
  const stage = stages.get(room) ?? { people: new Map(), hands: new Set(), speakers: new Map() };
  stages.set(room, stage);
  stage.people.set(socket.id, { displayName: socket.user.displayName ?? null, isHost: isHostOf(session, socket.user) });
  return stage;
};

// Their microphone on the media server closes with their turn, whatever their
// browser does.
const silence = (room, socketId) => { void changeSending(room, socketId, "nothing"); };

/** Out of the room: off the list, with their hand and their turn. */
export const leaveStage = (io, socket, room) => {
  const stage = stages.get(room);
  const person = stage?.people.get(socket.id);
  if (!stage || !person) return;
  stage.people.delete(socket.id);
  if (stage.people.size === 0) {
    stages.delete(room);
    return;
  }
  const waited = stage.hands.delete(socket.id);
  const spoke = stage.speakers.delete(socket.id);
  // The voices this host was passing on have nobody to pass them on.
  for (const [speaker, by] of stage.speakers) {
    if (by !== socket.id) continue;
    stage.speakers.delete(speaker);
    silence(room, speaker);
  }
  if (person.isHost || waited || spoke) broadcastStage(io, room);
};

/** @param {string} room */
export const closeStage = (room) => { stages.delete(room); };

/**
 * A listener raises a hand, or lowers it — which also gives back the floor.
 * Answers whether anything changed.
 */
export const setHand = (room, socketId, raised) => {
  const stage = stages.get(room);
  const person = stage?.people.get(socketId);
  if (!stage || !person || person.isHost) return false;
  if (raised) {
    if (stage.hands.has(socketId) || stage.speakers.has(socketId)) return false;
    stage.hands.add(socketId);
    return true;
  }
  const waited = stage.hands.delete(socketId);
  const spoke = stage.speakers.delete(socketId);
  if (spoke) silence(room, socketId);
  return waited || spoke;
};

/**
 * The host gives someone the floor, takes it back, or passes over their hand.
 * Answers whether it was done: only a host may, only for someone in the room
 * who is not one, and not past MAX_SPEAKERS.
 */
export const giveFloor = async (room, by, socketId, allowed) => {
  const stage = stages.get(room);
  const person = stage?.people.get(socketId);
  if (!stage?.people.get(by)?.isHost || !person || person.isHost) return false;
  if (!allowed) return setHand(room, socketId, false);
  if (stage.speakers.has(socketId) || stage.speakers.size >= MAX_SPEAKERS) return false;
  stage.hands.delete(socketId);
  stage.speakers.set(socketId, by);
  // Before the room is told, so the media server already takes their voice.
  await changeSending(room, socketId, "voice");
  return true;
};

/**
 * Whether two people in a room connect to each other directly. In a lecture
 * only to a host: listeners have nothing to send one another.
 */
export const mayConnect = (room, a, b) => {
  const stage = stages.get(room);
  return !stage || Boolean(stage.people.get(a)?.isHost || stage.people.get(b)?.isHost);
};
