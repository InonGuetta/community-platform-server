// @ts-check
// The live sessions' media server (PRD LIVE-7): LiveKit, an SFU. Each
// participant sends their audio and video once, to it, and it sends everyone
// only what their connection and their screen can take. Without it — any of
// the three LIVEKIT_* values unset — a room is a mesh: every browser sends a
// copy to every other, which holds for a few people and no more.
//
// The server only hands out admission and closes rooms. Media never passes
// through this process either way.
import { createHash } from "node:crypto";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { env } from "./env.js";
import { logger } from "./logger.js";

// The admission is used within seconds of being issued; LiveKit renews it
// itself for whoever is connected. Short, so one kept from a session that has
// ended does not open its room again.
const TOKEN_TTL = "5m";

// Named after a hash of the room token: the token is the capability to enter
// a session and must not travel to a third party, and an id alone would put
// two environments sharing one LiveKit project into the same room.
/** @param {string} roomToken */
export const mediaRoomName = (roomToken) =>
  `session-${createHash("sha256").update(roomToken).digest("hex").slice(0, 32)}`;

// What someone may send. In a lecture (PRD LIVE-9) a listener sends nothing,
// and whoever was given the floor sends their voice alone.
/** @typedef {"all" | "voice" | "nothing"} Sends */
const SOURCES = {
  all: [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE],
  voice: [TrackSource.MICROPHONE],
  nothing: [],
};
/** @param {Sends} sends */
const permissionTo = (sends) => ({
  canPublish: sends !== "nothing", // said apart: an empty list of sources means any
  canPublishSources: SOURCES[sends],
  canSubscribe: true,
  canPublishData: false,
});

/**
 * What a socket admitted to a room is told about the room's media. The
 * participant's identity is the socket's own id — the id by which consent to
 * recording is given (RECORDING_STATE), so the host's mix matches the two.
 * @param {{ roomToken: string, socketId: string, displayName: string | null, sends?: Sends }} who
 * @returns {Promise<{ mode: "mesh" } | { mode: "sfu", url: string, token: string }>}
 */
export const mediaAccessFor = async ({ roomToken, socketId, displayName, sends = "all" }) => {
  const { liveKit } = env;
  if (!liveKit) return { mode: "mesh" };
  const token = new AccessToken(liveKit.apiKey, liveKit.apiSecret, {
    identity: socketId,
    name: displayName ?? undefined,
    ttl: TOKEN_TTL,
  });
  token.addGrant({ roomJoin: true, room: mediaRoomName(roomToken), ...permissionTo(sends) });
  return { mode: "sfu", url: liveKit.url, token: await token.toJwt() };
};

// The calls below follow something already decided — a session ended, a person
// left, the floor was given — so they never throw. "Not found" is the ordinary answer: LiveKit
// closes an empty room itself, and a browser that leaves says so first.
/** @param {string} what @param {(client: RoomServiceClient) => Promise<unknown>} call */
const tellLiveKit = async (what, call) => {
  const { liveKit } = env;
  if (!liveKit) return;
  try {
    // The management API is the same address over http(s).
    await call(new RoomServiceClient(liveKit.url.replace(/^ws/, "http"), liveKit.apiKey, liveKit.apiSecret));
  } catch (err) {
    if (err?.status === 404 || err?.code === "not_found") return;
    // Asked about a room nobody is in any more, it answers that no server has it.
    const log = err?.code === "unavailable" ? logger.debug : logger.warn;
    log(`[livekit] ${what} failed: ${err?.message}`);
  }
};

/** Disconnect everyone from an ended session's media. @param {string} roomToken */
export const closeMediaRoom = (roomToken) =>
  tellLiveKit("closing a room", (client) => client.deleteRoom(mediaRoomName(roomToken)));

/** Whoever is out of the room is out of its media. @param {string} roomToken @param {string} socketId */
export const removeFromMediaRoom = (roomToken, socketId) =>
  tellLiveKit("removing a participant", (client) => client.removeParticipant(mediaRoomName(roomToken), socketId));

/** Someone already in the room may from now on send this. @param {string} roomToken @param {string} socketId @param {Sends} sends */
export const changeSending = (roomToken, socketId, sends) =>
  tellLiveKit("changing what a participant sends", (client) =>
    client.updateParticipant(mediaRoomName(roomToken), socketId, { permission: permissionTo(sends) }));
