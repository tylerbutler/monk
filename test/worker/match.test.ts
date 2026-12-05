import { afterEach, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { SELF, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { commitRecord, loadRecord } from "../../src/worker/storage";
import { closeSockets, connect, createMatch, hostCommand, joinMatch, probe, runningMatch } from "./helpers";
import { receivePush } from "./phoenix-transport";
import { parameters } from "../fixtures";
import type { FeedbackSummary } from "../../src/shared/protocol";

afterEach(async () => {
  await closeSockets();
  vi.restoreAllMocks();
  await reset();
});

it("limits room creation and joins from one client address", async () => {
  const from = (ip: string) => ({ method: "POST", body: "{}", headers: { "cf-connecting-ip": ip } });
  const create = (ip: string) => SELF.fetch("https://monk.test/api/matches", from(ip));
  for (let i = 0; i < 10; i++) expect((await create("203.0.113.7")).status).toBe(201);
  const limited = await create("203.0.113.7");
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: "Too many requests from this network. Wait a minute and try again." });
  const { matchCode } = await createMatch();
  const join = (ip: string) => SELF.fetch(`https://monk.test/api/matches/${matchCode}/join`, from(ip));
  for (let i = 0; i < 30; i++) expect((await join("203.0.113.8")).status).toBe(201);
  expect((await join("203.0.113.8")).status).toBe(429);
  expect((await join("203.0.113.9")).status).toBe(201);
});

it("tries new room codes after a collision and reports when none is free", async () => {
  const random = crypto.getRandomValues.bind(crypto);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(array => {
    random(array);
    if (array instanceof Uint8Array && array.length === 8) array.fill(0);
    return array;
  });
  expect((await SELF.fetch("https://monk.test/api/matches", { method: "POST", body: "{}" })).status).toBe(201);
  const collided = await SELF.fetch("https://monk.test/api/matches", { method: "POST", body: "{}" });
  expect(collided.status).toBe(503);
  expect(await collided.json()).toEqual({ error: "Cannot allocate a private match. Try again." });
});

it("creates a room with the host already playing and automatic game defaults", async () => {
  const credentials = await createMatch();
  expect(credentials.playerToken).not.toBeNull();
  const client = await connect(credentials);
  client.send({ version: 1, type: "snapshot_request" });
  const { snapshot } = await client.next("snapshot");
  expect(snapshot).toMatchObject({
    phase: "lobby", mode: "test", canHost: true, approved: false, ownFaction: "rock",
    roster: [{ label: "Player 1" }],
    parameters: { entryRadiusM: 30, retentionRadiusM: 40, maxAccuracyM: 15,
      freshnessMs: 30000, dwellMs: 30000, graceMs: 3000, roundDurationMs: 600000 },
  });
  expect(snapshot.ownPlayerId).not.toBeNull();
  expect(snapshot).not.toHaveProperty("playArea");
});

it("starts from automatic room settings after the invited player joins", async () => {
  const credentials = await createMatch();
  const host = await connect(credentials);
  await joinMatch(credentials.matchCode);
  host.send({ version: 1, type: "snapshot_request" });
  const { snapshot } = await host.next("snapshot");
  expect(snapshot.roster.map(player => player.label)).toEqual(["Player 1", "Test player"]);
  host.messages.length = 0;
  const started = await hostCommand(host, { type: "start" }, "direct-start");
  expect(started).toMatchObject({ startChecking: false, outcome: { accepted: true },
    snapshot: { phase: "running", roster: [{ active: false }, { active: false }] } });
});

it("lets players join running and paused rooms and resumes without observations", async () => {
  const credentials = await createMatch();
  const host = await connect(credentials);
  await joinMatch(credentials.matchCode);
  await hostCommand(host, { type: "start" });
  const late = await connect(await joinMatch(credentials.matchCode));
  late.send({ version: 1, type: "snapshot_request" });
  expect((await late.next("snapshot")).snapshot).toMatchObject({ phase: "running", ownFaction: "scissors" });
  const paused = await hostCommand(host, { type: "pause" });
  await joinMatch(credentials.matchCode);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const resumed = await hostCommand(host, { type: "begin_resume" });
  expect(resumed).toMatchObject({ startChecking: false, outcome: { accepted: true }, snapshot: {
    phase: "running", remainingMs: paused.snapshot.remainingMs, resumeChecking: false, outgoing: null,
  } });
  expect(resumed.snapshot.roster).toHaveLength(4);
});

it("uses trimmed display names and numbered fallback for empty names", async () => {
  const credentials = await createMatch("  River  ");
  const host = await connect(credentials);
  const response = await SELF.fetch(`https://monk.test/api/matches/${credentials.matchCode}/join`, {
    method: "POST", body: JSON.stringify({ label: "  " }),
  });
  expect(response.status).toBe(201);
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot.roster.map(p => p.label)).toEqual(["River", "Player 1"]);
});

it("serializes concurrent joins at the room limit and balances factions", async () => {
  const credentials = await createMatch();
  for (let i = 0; i < 98; i++) await joinMatch(credentials.matchCode);
  const responses = await Promise.all([0, 1].map(() => SELF.fetch(
    `https://monk.test/api/matches/${credentials.matchCode}/join`, { method: "POST", body: "{}" })));
  expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  const host = await connect(credentials);
  host.send({ version: 1, type: "snapshot_request" });
  const { roster } = (await host.next("snapshot")).snapshot;
  expect(roster).toHaveLength(100);
  expect(new Set(roster.map(p => p.id)).size).toBe(100);
  expect(["rock", "paper", "scissors"].map(f => roster.filter(p => p.faction === f).length).sort()).toEqual([33, 33, 34]);
});

it("rejects legacy mode and configurable inactivity with retryable command outcomes", async () => {
  const host = await connect(await createMatch());
  for (const [mode, freshnessMs] of [["normal", 30000], ["test", 5000]] as const) {
    const commandId = crypto.randomUUID();
    const rejected = await hostCommand(host, { type: "configure", mode,
      parameters: { ...parameters, freshnessMs }, approved: true, deviceLimitations: "" }, commandId);
    expect(rejected.outcome?.accepted).toBe(false);
    const duplicate = await hostCommand(host, { type: "end" }, commandId);
    expect(duplicate.outcome).toEqual(rejected.outcome);
    expect(duplicate.snapshot.phase).toBe("lobby");
  }
});

it("sends player-relative radar updates without retaining positions", async () => {
  const { credentials, host, other, ids } = await runningMatch();
  host.send({ version: 1, type: "snapshot_request" });
  other.send({ version: 1, type: "snapshot_request" });
  const [a, b] = await Promise.all([host.next("snapshot"), other.next("snapshot")]);
  expect(a.snapshot.radar).toMatchObject({
    reference: { playerId: ids[0] }, players: [{ playerId: ids[1], position: { distanceM: 100, bearingDegrees: 90 } }],
  });
  expect(b.snapshot.radar).toMatchObject({
    reference: { playerId: ids[1] }, players: [{ playerId: ids[0], position: { distanceM: 100, bearingDegrees: 270 } }],
  });
  expect(JSON.stringify([a, b])).not.toMatch(/latitude|longitude/);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  const record = await runInDurableObject(stub, (_, state) => loadRecord(state.storage));
  expect(JSON.stringify(record)).not.toMatch(/radar|latitude|longitude|bearingDegrees|distanceM/);
  const paused = await hostCommand(host, { type: "pause" });
  expect(paused.snapshot.radar?.reference?.playerId).toBe(ids[0]);
});

it("shares cached and approximate locations in lobby and pause without clock probes", async () => {
  const credentials = await createMatch();
  const host = await connect(credentials);
  const peer = await connect(await joinMatch(credentials.matchCode));
  const capturedAtMs = Date.now() - 60000;
  host.send({ version: 1, type: "position", report: {
    seq: 1, capturedAtMs, latitude: 0, longitude: 0, accuracyM: 60, reportedAgeMs: 60000,
  } });
  peer.send({ version: 1, type: "position", report: {
    seq: 1, capturedAtMs: Date.now(), latitude: 0, longitude: 0.0001, accuracyM: 1, reportedAgeMs: null,
  } });
  host.send({ version: 1, type: "snapshot_request" });
  let snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot.phase).toBe("lobby");
  expect(snapshot.radar?.reference).toMatchObject({ accuracyM: 60, active: false });
  expect(snapshot.radar?.reference?.ageMs).toBeGreaterThanOrEqual(60000);
  expect(snapshot.radar?.players[0].position).toMatchObject({ ageMs: null, active: false });
  await hostCommand(host, { type: "start" });
  await hostCommand(host, { type: "pause" });
  host.send({ version: 1, type: "position", report: {
    seq: 2, capturedAtMs: Date.now(), latitude: 0, longitude: 0.0002, accuracyM: 1, reportedAgeMs: 0,
  } });
  host.send({ version: 1, type: "snapshot_request" });
  snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot).toMatchObject({ phase: "paused", outgoing: null, incoming: [],
    radar: { reference: { ageMs: expect.any(Number), active: true } } });
  expect(snapshot.roster.some(p => p.active)).toBe(true);
  const record = await runInDurableObject(env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode)),
    (_, state) => loadRecord(state.storage));
  expect(JSON.stringify(record)).not.toMatch(/latitude|longitude|radar|reportedAgeMs/);
});

it("expires both influence roles at thirty seconds and keeps last-known points after suspension", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { host, other, ids } = await runningMatch(600000, { dwellMs: 60000, graceMs: 1 });
  await hostCommand(host, { type: "set_faction", playerId: ids[1], faction: "scissors" });
  now += 2;
  const capturedAtMs = now;
  const send = (seq: number, capturedAt: number, reportedAgeMs: number) => {
    host.send({ version: 1, type: "position", report: { seq, capturedAtMs: capturedAt,
      latitude: 0, longitude: 0, accuracyM: 1, reportedAgeMs } });
    other.send({ version: 1, type: "position", report: { seq, capturedAtMs: capturedAt,
      latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1, reportedAgeMs } });
    host.send({ version: 1, type: "snapshot_request" });
  };
  send(2, capturedAtMs, 0);
  expect((await host.next("snapshot")).snapshot.outgoing?.targetId).toBe(ids[1]);
  now += 29999;
  send(3, capturedAtMs, 0);
  let snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot.radar?.reference).toMatchObject({ ageMs: 29999, active: true });
  expect(snapshot.outgoing).not.toBeNull();
  now += 1;
  host.send({ version: 1, type: "snapshot_request" });
  snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot).toMatchObject({ phase: "running", outgoing: null,
    radar: { reference: { ageMs: 30000, active: false }, players: [{ position: { distanceM: 5, active: false } }] } });
  other.send({ version: 1, type: "snapshot_request" });
  expect((await other.next("snapshot")).snapshot.incoming).toEqual([]);
  send(4, now, 0);
  expect((await host.next("snapshot")).snapshot.outgoing?.progress).toBe(0);
  host.send({ version: 1, type: "suspend", reason: "Sharing stopped." });
  host.send({ version: 1, type: "snapshot_request" });
  snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot.outgoing).toBeNull();
  expect(snapshot.radar?.reference).toMatchObject({ playerId: ids[0], active: false });
  host.socket.send(JSON.stringify([null, "freshness-heartbeat", "phoenix", "heartbeat", {}]));
  await receivePush(host.channel.push("position", { version: 1, type: "position", report: { seq: 5, capturedAtMs: now,
    latitude: 0, longitude: 0, accuracyM: 1, reportedAgeMs: 0 } }));
  now += 30000;
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot.radar?.reference).toMatchObject({ ageMs: 30000, active: false });
});

it("retains disconnected points, removes leaving players and clears positions at end", async () => {
  const { host, other, otherCredentials, ids } = await runningMatch();
  await new Promise<void>(resolve => { other.socket.addEventListener("close", () => resolve(), { once: true }); other.socket.close(); });
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot.radar?.players[0]).toMatchObject({
    playerId: ids[1], position: { distanceM: 100, active: false },
  });
  host.send({ version: 1, type: "leave" });
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot).toMatchObject({ canHost: false, radar: null });
  // With nobody else connected, the host role goes to the earliest remaining player.
  const successor = await connect(otherCredentials);
  successor.send({ version: 1, type: "snapshot_request" });
  const left = (await successor.next("snapshot")).snapshot;
  expect(left.canHost).toBe(true);
  expect(left.roster.some(p => p.id === ids[0])).toBe(false);
  expect(left.radar?.reference?.playerId).toBe(ids[1]);
  expect(JSON.stringify(left.radar)).not.toContain(ids[0]);
  expect((await hostCommand(successor, { type: "end" })).snapshot.radar).toBeNull();
});

it("passes the host role to the earliest connected player when the host leaves", async () => {
  const credentials = await createMatch();
  const host = await connect(credentials);
  await joinMatch(credentials.matchCode);
  const laterCredentials = await joinMatch(credentials.matchCode);
  const later = await connect(laterCredentials);
  host.send({ version: 1, type: "leave" });
  let update = await later.next("update");
  while (update.snapshot.roster.length !== 2) update = await later.next("update");
  expect(update.snapshot.canHost).toBe(true);
  await expect(connect(credentials)).rejects.toThrow("unauthorized");
  await expect(joinMatch(credentials.matchCode, credentials.hostToken)).rejects.toThrow();
  await new Promise<void>(resolve => { later.socket.addEventListener("close", () => resolve(), { once: true }); later.socket.close(); });
  const reconnected = await connect(laterCredentials);
  const configured = await hostCommand(reconnected, { type: "configure", mode: "test",
    parameters: { ...parameters, freshnessMs: 30000 }, approved: false, deviceLimitations: "Synthetic worker tests" });
  expect(configured.outcome?.accepted).toBe(true);
  expect(configured.snapshot.canHost).toBe(true);
});

it("continues a valid encounter while a third player has no location", async () => {
  const { credentials, host, other, ids } = await runningMatch(30000, { dwellMs: 300, graceMs: 1 });
  await joinMatch(credentials.matchCode);
  await hostCommand(host, { type: "set_faction", playerId: ids[1], faction: "scissors" });
  await new Promise(resolve => setTimeout(resolve, 5));
  const capturedAtMs = Date.now();
  host.send({ version: 1, type: "position", report: { seq: 2, capturedAtMs,
    latitude: 0, longitude: 0, accuracyM: 1, reportedAgeMs: 0 } });
  other.send({ version: 1, type: "position", report: { seq: 2, capturedAtMs,
    latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1, reportedAgeMs: 0 } });
  let converted = await host.next("update");
  while (!converted.events.some(e => e.type === "conversion")) converted = await host.next("update");
  expect(converted.snapshot.phase).toBe("running");
  expect(converted.snapshot.roster).toHaveLength(3);
  expect(converted.snapshot.roster.filter(p => p.active)).toHaveLength(2);
});

it("does not publish an unsaved location and accepts a lower phone timestamp", async () => {
  const credentials = await createMatch();
  const host = await connect(credentials);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  const restore = await runInDurableObject(stub, (_, state) => {
    const spy = vi.spyOn(state.storage, "transaction").mockRejectedValueOnce(new Error("disk failure"));
    return () => spy.mockRestore();
  });
  host.send({ version: 1, type: "position", report: { seq: 1, capturedAtMs: 100000,
    latitude: 0, longitude: 0, accuracyM: 1, reportedAgeMs: 0 } });
  expect((await host.next("error")).code).toBe("storage_failed");
  restore();
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot.radar?.reference).toBeNull();
  host.send({ version: 1, type: "position", report: { seq: 1, capturedAtMs: 100000,
    latitude: 0, longitude: 0, accuracyM: 1, reportedAgeMs: 0 } });
  host.send({ version: 1, type: "position", report: { seq: 2, capturedAtMs: 90000,
    latitude: 0, longitude: 0.0001, accuracyM: 1, reportedAgeMs: 0 } });
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot.radar?.reference?.active).toBe(true);
});

it.each(["clock backstep", "receipt delay"])("keeps A-B-A capture deadlines through %s", async cause => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { host, other, ids } = await runningMatch(600000, { dwellMs: 60000, graceMs: 1 });
  await hostCommand(host, { type: "set_faction", playerId: ids[1], faction: "scissors" });
  now += 2;
  const first = now;
  const report = (seq: number, capturedAtMs: number, reportedAgeMs: number) => {
    host.send({ version: 1, type: "position", report: { seq, capturedAtMs, reportedAgeMs,
      latitude: 0, longitude: 0, accuracyM: 1 } });
    other.send({ version: 1, type: "position", report: { seq, capturedAtMs: now, reportedAgeMs: 0,
      latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1 } });
    host.send({ version: 1, type: "snapshot_request" });
  };
  report(2, first, 0);
  expect((await host.next("snapshot")).snapshot.outgoing).not.toBeNull();
  now = first + (cause === "clock backstep" ? 20000 : 1000);
  report(3, first + (cause === "clock backstep" ? 9000 : 1000), 0);
  expect((await host.next("snapshot")).snapshot.radar?.reference?.active).toBe(true);
  host.send({ version: 1, type: "suspend", reason: "Sharing stopped." });
  host.send({ version: 1, type: "snapshot_request" });
  await host.next("snapshot");
  now = first + 31000;
  report(4, first, 20000);
  const snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot).toMatchObject({ outgoing: null, radar: { reference: { ageMs: 31000, active: false } } });
});

it("records conversion recipients when a late join resolves mature influence", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { credentials, host, other, ids } = await runningMatch(600000, { dwellMs: 3000, graceMs: 1 });
  await hostCommand(host, { type: "set_faction", playerId: ids[1], faction: "scissors" });
  now += 2;
  host.send({ version: 1, type: "position", report: { seq: 2, capturedAtMs: now, reportedAgeMs: 0,
    latitude: 0, longitude: 0, accuracyM: 1 } });
  other.send({ version: 1, type: "position", report: { seq: 2, capturedAtMs: now, reportedAgeMs: 0,
    latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1 } });
  host.send({ version: 1, type: "snapshot_request" });
  expect((await host.next("snapshot")).snapshot.outgoing).not.toBeNull();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  const result = await runInDurableObject(stub, async (instance, state) => {
    const timer: unknown = Reflect.get(instance, "timer");
    if (typeof timer === "number") clearTimeout(timer);
    Reflect.set(instance, "timer", null);
    now += 3000;
    const response = await instance.fetch(new Request(`https://monk.test/api/matches/${credentials.matchCode}/join`, {
      method: "POST", body: "{}",
    }));
    const record = await loadRecord(state.storage);
    return { status: response.status, conversions: record?.events.filter(e => e.type === "conversion"), feedback: record?.feedback };
  });
  expect(result.status).toBe(201);
  expect(result.conversions).toHaveLength(1);
  expect(result.feedback).toMatchObject([{ recipients: [
    { playerId: ids[0], seenAfterMs: null }, { playerId: ids[1], seenAfterMs: null },
  ] }]);
  const eventSeq = result.conversions?.[0]?.eventSeq;
  if (eventSeq === undefined) throw new Error("Join conversion missing");
  host.send({ version: 1, type: "feedback_seen", eventSeq });
  other.send({ version: 1, type: "feedback_seen", eventSeq });
  host.send({ version: 1, type: "snapshot_request" });
  let snapshot = await host.next("snapshot");
  while (snapshot.snapshot.feedback?.acknowledged !== 2) {
    host.send({ version: 1, type: "snapshot_request" }); snapshot = await host.next("snapshot");
  }
  expect(snapshot.snapshot.feedback).toMatchObject({ conversions: 1, intended: 2, acknowledged: 2, conversionsWithinOneSecond: 1 });
  expect(host.messages.filter(m => m.type === "error")).toEqual([]);
});
it("bounds capture timing memory without keeping past coordinates", async () => {
  const credentials = await createMatch();
  await connect(credentials);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  const result = await runInDurableObject(stub, async (instance, state) => {
    const socket = state.getWebSockets()[0];
    if (!socket) throw new Error("Authenticated socket missing");
    const joinRef = (Reflect.get(instance, "protocols") as Map<WebSocket, unknown>).get(socket);
    if (!joinRef) throw new Error("Missing protocol");
    const attachment = socket.deserializeAttachment() as { protocol: string };
    const ref = JSON.parse(attachment.protocol).memberships[0].join_ref;
    for (let seq = 1; seq <= 513; seq++) await instance.webSocketMessage(socket, JSON.stringify([ref, String(seq),
      `match:${credentials.matchCode}`, "position", {
      version: 1, type: "position", report: { seq, capturedAtMs: seq, reportedAgeMs: 0,
        latitude: 0, longitude: 0, accuracyM: 1 },
    }]));
    const histories: unknown = Reflect.get(instance, "captureTimings");
    const timings: unknown = histories instanceof Map ? histories.values().next().value : null;
    return timings instanceof Map ? { count: timings.size, fields: Object.keys(timings.values().next().value) } : { count: 0, fields: [] };
  });
  expect(result.count).toBeGreaterThan(0);
  expect(result.count).toBeLessThanOrEqual(512);
  expect(result.fields.sort()).toEqual(["receivedAtMs", "reportedAgeMs"]);
});

it("resolves a conversion and measures both visible-recipient acknowledgements", async () => {
  const { host, other, ids } = await runningMatch(30000, { dwellMs: 300, graceMs: 200 });
  await hostCommand(host, { type: "set_faction", playerId: ids[1], faction: "scissors" });
  await new Promise(resolve => setTimeout(resolve, 220));
  const capturedAtMs = Date.now();
  host.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs, latitude: 0, longitude: 0, accuracyM: 1 } });
  other.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs, latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1 } });
  let converted = await host.next("update");
  while (!converted.events.some(e => e.type === "conversion")) converted = await host.next("update");
  const event = converted.events.find(e => e.type === "conversion");
  if (!event) throw new Error("Missing conversion");
  expect(converted.snapshot.phase).toBe("running");
  expect(JSON.stringify(converted)).not.toMatch(/latitude|longitude/);
  host.send({ version: 1, type: "feedback_seen", eventSeq: event.eventSeq });
  other.send({ version: 1, type: "feedback_seen", eventSeq: event.eventSeq });
  host.send({ version: 1, type: "snapshot_request" });
  let snapshot = await host.next("snapshot");
  while (snapshot.snapshot.feedback?.acknowledged !== 2) {
    host.send({ version: 1, type: "snapshot_request" }); snapshot = await host.next("snapshot");
  }
  expect(snapshot.snapshot.feedback).toMatchObject({ intended: 2, acknowledged: 2, conversionsWithinOneSecond: 1 });
});

it("a join code grants no host authority, and wrong-match tokens fail", async () => {
  const a = await createMatch(), b = await createMatch();
  await expect(connect({ ...a, hostToken: a.matchCode, playerToken: null })).rejects.toThrow("unauthorized");
  const joined = await connect(await joinMatch(a.matchCode));
  joined.send({ version: 1, type: "host_command", commandId: "forged-host", command: { type: "end" } });
  expect(await joined.next("error")).toMatchObject({ code: "forbidden" });
  await expect(connect({ ...a, hostToken: b.hostToken, playerToken: null })).rejects.toThrow("unauthorized");
});
it("joining guests receive only their own player credential", async () => {
  const host = await createMatch();
  const player = await joinMatch(host.matchCode, host.hostToken);
  expect(player.hostToken).toBeNull();
  expect(player.playerToken).toBeTruthy();
  const client = await connect(player);
  client.send({ version: 1, type: "snapshot_request" });
  expect(await client.next("snapshot")).toMatchObject({ snapshot: { canHost: false, ownFaction: "paper" } });
});
it("drops malformed JSON without mutation or sensitive logs and still answers snapshots", async () => {
  const logs = vi.spyOn(console, "warn");
  const host = await createMatch();
  const client = await connect(host);
  client.socket.send(`{"token":"${host.hostToken}","latitude":42.12345`);
  client.send({ version: 1, type: "snapshot_request" });
  expect((await client.next("snapshot")).snapshot.phase).toBe("lobby");
  expect(client.messages.filter(m => m.type === "error")).toEqual([]);
  expect(JSON.stringify(logs.mock.calls)).not.toContain(host.hostToken);
  expect(JSON.stringify(logs.mock.calls)).not.toContain("42.12345");
});
it("deduplicates command outcomes without another event or grace change", async () => {
  const host = await createMatch(), player = await joinMatch(host.matchCode);
  const client = await connect(host);
  client.send({ version: 1, type: "snapshot_request" });
  const snapshot = await client.next("snapshot");
  const playerId = snapshot.snapshot.roster[0].id;
  const message = { version: 1 as const, type: "host_command" as const, commandId: "change-1",
    command: { type: "set_faction" as const, playerId, faction: "paper" as const } };
  client.send(message);
  const original = await client.next("update");
  client.send(message);
  const retry = await client.next("update");
  expect(retry.outcome).toEqual(original.outcome);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(host.matchCode));
  const record = await runInDurableObject(stub, (_, state) => loadRecord(state.storage));
  expect(record?.events.filter(e => e.type === "manual_faction_change")).toHaveLength(1);
  expect(JSON.stringify(record)).not.toContain(player.playerToken);
});
it("a failed storage commit emits no successful transition", async () => {
  const host = await createMatch();
  const client = await connect(host);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(host.matchCode));
  const restore = await runInDurableObject(stub, (_, state) => {
    const spy = vi.spyOn(state.storage, "transaction").mockRejectedValueOnce(new Error("disk failure"));
    return () => spy.mockRestore();
  });
  client.send({ version: 1, type: "host_command", commandId: "end-1", command: { type: "end" } });
  expect(await client.next("error")).toMatchObject({ code: "storage_failed" });
  restore();
  client.send({ version: 1, type: "snapshot_request" });
  expect(await client.next("snapshot")).toMatchObject({ snapshot: { phase: "lobby" } });
});
it("permits an idempotent final end command after the normal command budget is exhausted", async () => {
  const credentials = await createMatch();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  await runInDurableObject(stub, async (_, state) => {
    const record = await loadRecord(state.storage);
    if (!record) throw new Error("Missing match fixture");
    await commitRecord(state.storage, { ...record, outcomes: Array.from({ length: 10000 }, (_, i) => ({
      commandId: `saved-${i}`, accepted: true, reason: "Command accepted.",
    })) }, []);
  });
  await evictDurableObject(stub);
  const host = await connect(credentials);
  host.send({ version: 1, type: "host_command", commandId: "over-budget", command: { type: "start" } });
  expect(await host.next("error")).toMatchObject({ code: "command_limit", commandId: "over-budget" });
  const ended = await hostCommand(host, { type: "end" }, "final-end");
  expect(ended.outcome?.accepted).toBe(true);
  expect(ended.snapshot.phase).toBe("ended");
  expect((await hostCommand(host, { type: "end" }, "final-end")).outcome).toEqual(ended.outcome);
  const saved = await runInDurableObject(stub, (_, state) => loadRecord(state.storage));
  expect(saved?.outcomes).toHaveLength(10001);
  expect(saved?.events.filter(e => e.type === "lifecycle")).toHaveLength(1);
  host.send({ version: 1, type: "host_command", commandId: "another-end", command: { type: "end" } });
  expect(await host.next("error")).toMatchObject({ code: "command_limit", commandId: "another-end" });
});
it("closed rosters reject new joins and corrupt records are not treated as new matches", async () => {
  const host = await createMatch();
  const client = await connect(host);
  client.send({ version: 1, type: "host_command", commandId: "end-1", command: { type: "end" } });
  await client.next("update");
  const response = await SELF.fetch(`https://monk.test/api/matches/${host.matchCode}/join`, { method: "POST", body: "{}" });
  expect(response.status).toBe(409);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(host.matchCode));
  await runInDurableObject(stub, async (_, state) => {
    const original = await loadRecord(state.storage);
    if (!original) throw new Error("Missing match fixture");
    const manifest = await state.storage.get("record");
    await state.storage.put("record", { broken: true });
    await expect(loadRecord(state.storage)).rejects.toThrow("Stored match record is invalid");
    await state.storage.put("record", manifest);
  });
});
it("deletes a stored record that cannot load, so retention still holds", async () => {
  const credentials = await createMatch();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  await runInDurableObject(stub, (_, state) => state.storage.put("record", { broken: true }));
  await evictDurableObject(stub);
  await runDurableObjectAlarm(stub);
  expect(await runInDurableObject(stub, async (_, state) => ({
    keys: [...(await state.storage.list()).keys()], alarm: await state.storage.getAlarm(),
  }))).toEqual({ keys: [], alarm: null });
  const join = await SELF.fetch(`https://monk.test/api/matches/${credentials.matchCode}/join`, { method: "POST", body: "{}" });
  expect(join.status).toBe(404);
});
it("rejects cross-origin sockets and credentials in URLs", async () => {
  const host = await createMatch();
  for (const [suffix, origin] of [["", "https://other.test"], ["?token=secret", "https://monk.test"]]) {
    const response = await SELF.fetch(`https://monk.test/api/matches/${host.matchCode}/socket/websocket${suffix}`, {
      headers: { Upgrade: "websocket", Origin: origin },
    });

    expect(response.status).toBe(403);
  }
});

it("counts missing feedback as a failed conversion rather than reporting successful latency", async () => {
  const { host, other, ids } = await runningMatch(30000, { dwellMs: 300, graceMs: 200 });
  await hostCommand(host, { type: "set_faction", playerId: ids[1], faction: "scissors" });
  await new Promise(resolve => setTimeout(resolve, 220));
  const capturedAtMs = Date.now();
  host.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs, latitude: 0, longitude: 0, accuracyM: 1 } });
  other.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs, latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1 } });
  let update = await host.next("update");
  while (!update.events.some(e => e.type === "conversion")) update = await host.next("update");
  const event = update.events.find(e => e.type === "conversion");
  if (!event) throw new Error("Conversion missing");
  host.send({ version: 1, type: "feedback_seen", eventSeq: event.eventSeq });
  await new Promise(resolve => setTimeout(resolve, 1050));
  host.send({ version: 1, type: "snapshot_request" });
  const snapshot = await host.next("snapshot");
  expect(snapshot.snapshot.feedback).toMatchObject({
    intended: 2, acknowledged: 1, missing: 1, conversionsFailed: 1,
    conversionsWithinOneSecond: 0, p95UpperMs: null,
  });
});

it("calculates room-wide feedback once for all recipients of a broadcast", async () => {
  const credentials = await createMatch();
  const guests = await Promise.all([joinMatch(credentials.matchCode), joinMatch(credentials.matchCode)]);
  const clients = await Promise.all([connect(credentials), ...guests.map(guest => connect(guest))]);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  const counter = await runInDurableObject(stub, instance => {
    const original: () => FeedbackSummary = Reflect.get(instance, "feedbackSummary");
    const summarize = vi.fn(() => original.call(instance));
    Reflect.set(instance, "feedbackSummary", summarize);
    return { calls: () => summarize.mock.calls.length, restore: () => Reflect.set(instance, "feedbackSummary", original) };
  });
  try {
    const result = await hostCommand(clients[0], { type: "configure", mode: "test",
      parameters: { ...parameters, freshnessMs: 30000 }, approved: false, deviceLimitations: "" });
    const updates = await Promise.all(clients.slice(1).map(client => client.next("update")));
    expect(counter.calls()).toBe(1);
    expect(updates.map(update => update.snapshot.feedback)).toEqual([result.snapshot.feedback, result.snapshot.feedback]);
  } finally { counter.restore(); }
});
