// @ts-check
// The socket protocol, named once.
//
// Every one of these strings exists twice — once where the server listens or
// emits, once where the client does. A typo in either copy does not raise an
// error anywhere: socket.io simply registers a listener nothing will ever fire,
// or emits an event nothing is listening for. The symptom is a video room that
// silently never connects, with no stack trace to follow.
//
// The client keeps a mirror of this file at src/utilities/socketEvents.js. Both
// sides must be edited together — which is the point: an event added on one side
// only is now visible as a file that was not changed.
export const SOCKET_EVENTS = {
  // Client → server
  JOIN_ROOM: "join-room",
  LEAVE_ROOM: "leave-room",
  END_SESSION: "end-session",

  // Chat, which travels over the signalling socket rather than the peer mesh.
  // A data channel would need a working RTCPeerConnection to each participant,
  // so a message would be lost to anyone whose media had not connected yet — and
  // the socket is already there, already authenticated, and already knows the
  // room. Text is small; this is not the reason the mesh exists.
  CHAT_MESSAGE: "chat-message",

  // Recording (PRD REC-1). The host announces a recording it has started over
  // REST, and its end; every participant answers whether they agree to be
  // recorded; the server tells the room who is being recorded. The host's
  // browser mixes in only the audio of those who said yes.
  RECORDING_STARTED: "recording-started",
  RECORDING_STOPPED: "recording-stopped",
  RECORDING_CONSENT: "recording-consent",

  // A lecture (PRD LIVE-9): a session of the "webinar" type, in which only the
  // host is seen and heard. A listener raises a hand — { raised }, false also
  // gives back the floor — and the host answers: { socketId, allowed }.
  RAISE_HAND: "raise-hand",
  GIVE_FLOOR: "give-floor",

  // Server → client
  USER_JOINED: "user-joined",
  USER_LEFT: "user-left",
  // { mode: "mesh" } or { mode: "sfu", url, token } — to a socket just admitted
  // to a room, before anything else about the room (server lib/liveKit.js).
  MEDIA_ACCESS: "media-access",
  SESSION_ENDED: "session-ended",
  JOIN_ERROR: "join-error",
  SESSION_ERROR: "session-error",
  // { active, recordingId, hostSocketId, consented: [socketId], declined: [socketId] }
  RECORDING_STATE: "recording-state",
  // A lecture's stage: { hosts: [socketId], speakers: [{ socketId, by }],
  // hands: [socketId], full } — and, to a newcomer, people: [{ socketId, displayName }].
  STAGE_STATE: "stage-state",

  // WebRTC signalling, relayed in both directions
  OFFER: "offer",
  ANSWER: "answer",
  ICE_CANDIDATE: "ice-candidate",
};

// Built-in socket.io lifecycle events, listed so call sites can use the same
// vocabulary as the application events above rather than mixing bare strings in.
export const SOCKET_LIFECYCLE = {
  CONNECTION: "connection",
  CONNECT: "connect",
  DISCONNECT: "disconnect",
  DISCONNECTING: "disconnecting",
};
