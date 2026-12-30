import "./setup.js";
import test, { afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { closeMediaRoom, mediaAccessFor, mediaRoomName } from "../lib/liveKit.js";

// The admission to the media server (PRD LIVE-7): who gets one, and what is in it.

const VARS = ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"];
const saved = VARS.map((name) => process.env[name]);
const configure = (...values) => VARS.forEach((name, i) => {
  if (values[i] === undefined) delete process.env[name];
  else process.env[name] = values[i];
});
afterEach(() => { configure(...saved); mock.restoreAll(); });

const WHO = { roomToken: "secret-room-token", socketId: "sock-1", displayName: "ראובן" };

test("without all three values, the room is a mesh", async () => {
  configure();
  assert.deepEqual(await mediaAccessFor(WHO), { mode: "mesh" });
  configure("wss://x", "key", " ");
  assert.deepEqual(await mediaAccessFor(WHO), { mode: "mesh" });
});

test("an admission is to one room, as one socket, and is short", async () => {
  configure("wss://x", "key", "a-secret-of-the-server");
  const { mode, url, token } = await mediaAccessFor(WHO);
  assert.equal(mode, "sfu");
  assert.equal(url, "wss://x");
  const claims = jwt.verify(token, "a-secret-of-the-server");
  assert.equal(claims.sub, "sock-1", "the id consent to recording is given under");
  assert.equal(claims.name, "ראובן");
  assert.equal(claims.video.room, mediaRoomName(WHO.roomToken));
  assert.equal(claims.video.roomJoin, true);
  assert.ok(!claims.video.roomAdmin && !claims.video.roomCreate && !claims.video.roomList);
  assert.ok(claims.exp - Date.now() / 1000 <= 301);
});

test("the room token never reaches the media server", async () => {
  configure("wss://x", "key", "a-secret-of-the-server");
  const { token } = await mediaAccessFor(WHO);
  assert.ok(!JSON.stringify(jwt.decode(token)).includes(WHO.roomToken));
  assert.notEqual(mediaRoomName("a"), mediaRoomName("b"));
});

test("ending a session never fails because of the media server", async () => {
  configure("ws://127.0.0.1:1", "key", "a-secret-of-the-server");
  mock.method(globalThis, "fetch", async () => { throw new Error("unreachable"); });
  await closeMediaRoom("r");
});
