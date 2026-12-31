import "./setup.js";
import test, { afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { SOCKET_EVENTS as E } from "../sockets/socketEvents.js";
import { registerDisconnectHandlers, registerRoomHandlers } from "../sockets/handlers/room.js";
import { registerSignallingHandlers } from "../sockets/handlers/signalling.js";
import { registerStageHandlers } from "../sockets/handlers/stage.js";
import { MAX_SPEAKERS } from "../sockets/lectureStages.js";
import { RECOVERY_MS } from "../sockets/departures.js";

// A lecture (PRD LIVE-9): only the host is seen and heard, a listener raises a
// hand, and the host gives them the floor. The real handlers, over an
// in-memory stand-in for socket.io's rooms.

let roomNumber = 0;
const restores = [];
afterEach(() => {
  while (restores.length) restores.pop()();
  mock.timers.reset();
  mock.restoreAll();
});

// A room of a session of this type, hosted by user 1. Everything a socket is
// sent is kept in its `got`, in order, as [event, payload].
const openRoom = (session = {}) => {
  const room = `room-${++roomNumber}`; // the stages outlive a test
  const db = stubPoolQuery(pool, (text, params) => ({
    rows: /FROM live_sessions/.test(text)
      ? [{ id: 1, host_id: 1, session_type: "webinar", is_active: true, started_at: new Date(), max_participants: null, ...session }]
      : [{ id: params[0], role: "student" }],
  }));
  restores.push(db.restore);

  const members = new Map([[room, new Set()]]);
  const sockets = new Map();
  const send = (to, event, payload, except) => {
    for (const id of members.get(to) ?? [to]) if (id !== except) sockets.get(id)?.got.push([event, payload]);
  };
  const io = {
    sockets: { adapter: { rooms: members }, sockets },
    to: (to) => ({ emit: (event, payload) => send(to, event, payload) }),
  };

  const enter = async (id, userId) => {
    const handlers = new Map();
    const socket = {
      id, got: [], user: { id: userId, role: "student", displayName: `name of ${id}` }, rooms: new Set([id]),
      on: (event, handler) => handlers.set(event, handler),
      emit: (event, payload) => socket.got.push([event, payload]),
      join: (name) => { socket.rooms.add(name); members.get(name).add(id); },
      leave: (name) => { socket.rooms.delete(name); members.get(name)?.delete(id); },
      to: (name) => ({ emit: (event, payload) => send(name, event, payload, id) }),
      disconnect: () => {},
      do: (event, payload) => handlers.get(event)(payload),
      last: (event) => socket.got.filter(([name]) => name === event).at(-1)?.[1],
      drop: (reason) => { handlers.get("disconnecting")(reason); socket.leave(room); },
    };
    sockets.set(id, socket);
    registerRoomHandlers(io, socket);
    registerStageHandlers(io, socket);
    registerSignallingHandlers(io, socket);
    registerDisconnectHandlers(io, socket);
    await socket.do(E.JOIN_ROOM, { roomToken: room });
    return socket;
  };
  return { room, enter };
};

const stageSeenBy = ({ last }) => {
  const { hosts, speakers, hands } = last(E.STAGE_STATE);
  return { hosts, speakers: speakers.map((s) => s.socketId), hands };
};

test("whoever comes in is told who is there and who the host is", async () => {
  const { enter } = openRoom();
  await enter("early", 2);
  const host = await enter("host", 1);
  assert.deepEqual(host.last(E.STAGE_STATE), { hosts: ["host"], speakers: [], hands: [], full: false });
  const late = await enter("late", 3);
  assert.deepEqual(late.last(E.STAGE_STATE).people.map((p) => p.socketId), ["early", "host", "late"]);
  assert.equal(late.last(E.STAGE_STATE).people[0].displayName, "name of early");
});

test("someone already waiting hears that the lecturer has arrived", async () => {
  const { enter } = openRoom();
  const listener = await enter("a", 2);
  assert.deepEqual(stageSeenBy(listener).hosts, []);
  await enter("host", 1);
  assert.deepEqual(stageSeenBy(listener).hosts, ["host"]);
});

test("any other session has no stage, and raising a hand there does nothing", async () => {
  const { enter } = openRoom({ session_type: "group" });
  const someone = await enter("a", 2);
  await someone.do(E.RAISE_HAND, { raised: true });
  assert.equal(someone.last(E.STAGE_STATE), undefined);
});

test("a raised hand, the floor, and giving it back", async () => {
  const { enter } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  const b = await enter("b", 3);
  await b.do(E.RAISE_HAND, { raised: true });
  await a.do(E.RAISE_HAND, { raised: true });
  assert.deepEqual(stageSeenBy(host).hands, ["b", "a"], "in the order they were raised");

  await host.do(E.GIVE_FLOOR, { socketId: "a", allowed: true });
  assert.deepEqual(stageSeenBy(b), { hosts: ["host"], speakers: ["a"], hands: ["b"] });
  assert.deepEqual(b.last(E.STAGE_STATE).speakers, [{ socketId: "a", by: "host" }]);

  await host.do(E.GIVE_FLOOR, { socketId: "b", allowed: false });
  assert.deepEqual(stageSeenBy(b).hands, [], "passed over");
  await a.do(E.RAISE_HAND, { raised: false });
  assert.deepEqual(stageSeenBy(b).speakers, [], "finished");
});

test("only the host gives the floor — to someone in the room who is not a host", async () => {
  const { enter } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  await a.do(E.RAISE_HAND, { raised: true });
  await a.do(E.GIVE_FLOOR, { socketId: "a", allowed: true });
  await host.do(E.GIVE_FLOOR, { socketId: "host", allowed: true });
  await host.do(E.GIVE_FLOOR, { socketId: "elsewhere", allowed: true });
  await host.do(E.RAISE_HAND, { raised: true });
  assert.deepEqual(stageSeenBy(host), { hosts: ["host"], speakers: [], hands: ["a"] });
});

test("the floor holds a few people, and says when it is full", async () => {
  const { enter } = openRoom();
  const host = await enter("host", 1);
  for (let i = 0; i <= MAX_SPEAKERS; i++) {
    await enter(`s${i}`, 10 + i);
    await host.do(E.GIVE_FLOOR, { socketId: `s${i}`, allowed: true });
    assert.equal(host.last(E.STAGE_STATE).full, i >= MAX_SPEAKERS - 1);
  }
  assert.equal(stageSeenBy(host).speakers.length, MAX_SPEAKERS);
});

test("a listener cannot flood the room by waving", async () => {
  const { enter } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  const before = host.got.length;
  for (let i = 0; i < 40; i++) await a.do(E.RAISE_HAND, { raised: i % 2 === 0 });
  assert.ok(host.got.length - before <= 6, `${host.got.length - before} notices`);
});

test("whoever leaves takes their hand and their turn along", async () => {
  const { enter } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  const b = await enter("b", 3);
  await a.do(E.RAISE_HAND, { raised: true });
  await host.do(E.GIVE_FLOOR, { socketId: "b", allowed: true });
  a.drop("client namespace disconnect");
  b.drop("client namespace disconnect");
  assert.deepEqual(stageSeenBy(host), { hosts: ["host"], speakers: [], hands: [] });
});

// The host's browser is what passes a speaker's voice on.
test("a host who leaves ends the turns they gave, and not another device's", async () => {
  const { enter } = openRoom();
  const laptop = await enter("laptop", 1);
  const phone = await enter("phone", 1);
  await enter("a", 2);
  const b = await enter("b", 3);
  await laptop.do(E.GIVE_FLOOR, { socketId: "a", allowed: true });
  await phone.do(E.GIVE_FLOOR, { socketId: "b", allowed: true });
  laptop.drop("client namespace disconnect");
  assert.deepEqual(stageSeenBy(b), { hosts: ["phone"], speakers: ["b"], hands: [] });
});

test("a connection that dropped keeps its place until it can no longer come back", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { enter } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  await host.do(E.GIVE_FLOOR, { socketId: "a", allowed: true });
  host.drop("ping timeout");
  const late = await enter("late", 3);
  assert.deepEqual(stageSeenBy(late), { hosts: ["host"], speakers: ["a"], hands: [] });
  mock.timers.tick(RECOVERY_MS * 2);
  assert.deepEqual(stageSeenBy(a), { hosts: [], speakers: [], hands: [] });
});

test("the lecturer always gets in, however full the room", async () => {
  const { enter } = openRoom({ max_participants: 2 });
  await enter("a", 2);
  await enter("b", 3);
  const third = await enter("c", 4);
  assert.ok(third.last(E.JOIN_ERROR));
  const host = await enter("host", 1);
  assert.equal(host.last(E.JOIN_ERROR), undefined);
  assert.deepEqual(stageSeenBy(host).hosts, ["host"]);
});

test("someone gone before they were let in is not listed", async () => {
  const { enter, room } = openRoom();
  const host = await enter("host", 1);
  const gone = await enter("gone", 2);
  gone.drop("client namespace disconnect");
  gone.join = () => {}; // what a closed socket's is
  await gone.do(E.JOIN_ROOM, { roomToken: room });
  const late = await enter("late", 3);
  assert.deepEqual(late.last(E.STAGE_STATE).people.map((p) => p.socketId), ["host", "late"]);
  assert.equal(host.got.filter(([event]) => event === E.USER_JOINED).length, 2);
});

// ── Who connects to whom ────────────────────────────────────────────────────

test("listeners exchange nothing with each other, only with the host", async () => {
  const { enter } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  const b = await enter("b", 3);
  await a.do(E.OFFER, { to: "b", offer: 1 });
  assert.equal(b.last(E.OFFER), undefined);
  await host.do(E.OFFER, { to: "b", offer: 2 });
  await b.do(E.ANSWER, { to: "host", answer: 3 });
  assert.equal(b.last(E.OFFER).offer, 2);
  assert.equal(host.last(E.ANSWER).answer, 3);
});

test("in any session, someone whose connection just dropped can still be written to", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { enter } = openRoom({ session_type: "group" });
  const a = await enter("a", 2);
  const b = await enter("b", 3);
  b.drop("transport close");
  await a.do(E.OFFER, { to: "b", offer: 1 });
  assert.equal(b.last(E.OFFER).offer, 1, "socket.io keeps it for them");
  mock.timers.tick(RECOVERY_MS * 2);
  await a.do(E.OFFER, { to: "b", offer: 2 });
  assert.equal(b.last(E.OFFER).offer, 1);
});

// ── With a media server ─────────────────────────────────────────────────────

test("with a media server, a listener may send nothing until given the floor — and then only a voice", async () => {
  const VARS = { LIVEKIT_URL: "wss://x", LIVEKIT_API_KEY: "key", LIVEKIT_API_SECRET: "a-secret-of-the-server" };
  for (const [name, value] of Object.entries(VARS)) {
    const saved = process.env[name];
    process.env[name] = value;
    restores.push(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
  }
  const asked = [];
  mock.method(globalThis, "fetch", async (url, { body }) => {
    asked.push([String(url).split("/").at(-1), JSON.parse(body)]);
    return new Response("{}", { headers: { "content-type": "application/json" } });
  });
  const grant = (socket) => JSON.parse(atob(socket.last(E.MEDIA_ACCESS).token.split(".")[1])).video;

  const { enter, room } = openRoom();
  const host = await enter("host", 1);
  const a = await enter("a", 2);
  assert.deepEqual([grant(host).canPublish, grant(a).canPublish, grant(a).canSubscribe], [true, false, true]);

  await host.do(E.GIVE_FLOOR, { socketId: "a", allowed: true });
  await a.do(E.JOIN_ROOM, { roomToken: room }); // a browser that lost the media server asks again
  assert.deepEqual([grant(a).canPublish, grant(a).canPublishSources], [true, ["microphone"]]);
  await a.do(E.RAISE_HAND, { raised: false });
  await new Promise((resolve) => { setTimeout(resolve, 50); }); // the media server is told in the background

  const changes = asked.filter(([call]) => call === "UpdateParticipant").map(([, body]) => body);
  assert.deepEqual(changes.map((c) => c.identity), ["a", "a"]);
  assert.deepEqual(changes[0].permission, { canPublish: true, canPublishSources: ["MICROPHONE"], canSubscribe: true });
  assert.deepEqual(changes[1].permission, { canSubscribe: true }, "still hears, sends nothing");
});
