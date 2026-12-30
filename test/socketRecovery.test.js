import "./setup.js";
import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { SOCKET_EVENTS } from "../sockets/socketEvents.js";
import { RECOVERY_MS, cancelDeparture, depart, replaceDeparted } from "../sockets/departures.js";
import { resumeRooms } from "../sockets/handlers/room.js";

// A connection that drops for a moment is not somebody leaving: the room hears
// of it only if it does not come back (sockets/departures.js).

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());

const person = (id, userId = 1) => {
  const told = [];
  return {
    id, told, user: { id: userId }, rooms: new Set([id, "room"]), sent: [],
    to: (room) => ({ emit: (event, payload) => told.push([room, event, payload.socketId]) }),
    emit(event) { this.sent.push(event); },
    leave(room) { this.rooms.delete(room); },
  };
};
const left = (id) => [["room", SOCKET_EVENTS.USER_LEFT, id]];
const LONG = RECOVERY_MS * 2;

test("leaving on purpose is told at once", () => {
  const socket = person("a");
  depart({}, socket, ["room"], "client namespace disconnect");
  assert.deepEqual(socket.told, left("a"));
});

test("a drop is told only after the connection can no longer come back", () => {
  const socket = person("b");
  depart({}, socket, ["room"], "ping timeout");
  mock.timers.tick(RECOVERY_MS);
  assert.deepEqual(socket.told, []);
  mock.timers.tick(LONG);
  assert.deepEqual(socket.told, left("b"));
});

test("one that came back is never said to have left", () => {
  const socket = person("c");
  depart({}, socket, ["room"], "transport close");
  cancelDeparture("c");
  mock.timers.tick(LONG);
  assert.deepEqual(socket.told, []);
});

test("one that came back as someone new takes the old tile away — but only their own", () => {
  const socket = person("d", 7);
  depart({}, socket, ["room"], "transport close");
  replaceDeparted("d", 8);
  replaceDeparted(undefined, 7);
  assert.deepEqual(socket.told, []);
  replaceDeparted("d", 7);
  assert.deepEqual(socket.told, left("d"));
  mock.timers.tick(LONG);
  assert.equal(socket.told.length, 1, "told once");
});

const resumed = async (session) => {
  const db = stubPoolQuery(pool, () => {
    if (session instanceof Error) throw session;
    return { rows: session ? [session] : [] };
  });
  const socket = person("e");
  try { await resumeRooms(socket); } finally { db.restore(); }
  return socket;
};

test("a restored connection does not re-enter a session that ended meanwhile", async () => {
  const socket = await resumed({ is_active: false });
  assert.ok(!socket.rooms.has("room"));
  assert.deepEqual(socket.sent, [SOCKET_EVENTS.SESSION_ENDED]);
});

test("one still running is resumed, and so is one the database could not be asked about", async () => {
  for (const answer of [{ is_active: true }, new Error("connection reset")]) {
    const socket = await resumed(answer);
    assert.ok(socket.rooms.has("room"));
    assert.deepEqual(socket.sent, []);
  }
});
