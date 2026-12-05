import { afterEach, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { SELF, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { advanceEngine, checkpointEngine, restoreEngine, snapshotFor } from "../../src/worker/engine";
import { commitRecord, loadRecord } from "../../src/worker/storage";
import { command, pulse, runningFixture } from "../fixtures";
import { closeSockets, connect, createMatch, hostCommand, joinMatch, probe, runningMatch } from "./helpers";
import { putStoredItem } from "./storage-fixtures";

afterEach(async () => { await closeSockets(); vi.restoreAllMocks(); await reset(); });

async function trial(withoutParameters = false) {
  const credentials = await createMatch();
  if (withoutParameters) {
    const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
    await runInDurableObject(stub, async (_, state) => {
      const record = await loadRecord(state.storage);
      if (!record) throw new Error("Missing legacy lobby fixture");
      await commitRecord(state.storage, { ...record, awardData: null, checkpoint: { ...record.checkpoint, parameters: null } }, []);
    });
    await evictDurableObject(stub);
  }
  const host = await connect(credentials);
  const a = await connect(await joinMatch(credentials.matchCode));
  const b = await connect(await joinMatch(credentials.matchCode));
  const stranger = await connect(await joinMatch(credentials.matchCode));
  host.send({ version: 1, type: "snapshot_request" });
  const state = await host.next("snapshot");
  const guests = state.snapshot.roster.filter(player => player.id !== state.snapshot.ownPlayerId);
  const ids: [string, string] = [guests[0].id, guests[1].id];
  host.messages.length = 0;
  host.send({ version: 1, type: "trial_begin", playerIds: ids, referenceM: 4 });
  let started = await host.next("update");
  while (!started.trial) started = await host.next("update");
  return { credentials, host, a, b, stranger, ids };
}

it("runs an optional lobby trial after migrating unset parameters and obtaining both consents", async () => {
  const { a, b, stranger, host } = await trial(true);
  a.send({ version: 1, type: "trial_ready", consent: true });
  let update = await a.next("update");
  while (update.trial?.readyIds.length !== 1) update = await a.next("update");
  expect(update.trial?.collecting).toBe(false);
  b.send({ version: 1, type: "trial_ready", consent: true });
  update = await b.next("update");
  while (!update.trial?.collecting) update = await b.next("update");
  expect(update.snapshot.parameters).toMatchObject({ entryRadiusM: 30, freshnessMs: 30000 });
  await Promise.all([probe(a), probe(b)]);
  const capturedAtMs = Date.now();
  a.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 1, capturedAtMs, latitude: 0, longitude: 0, accuracyM: 1 } });
  b.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 1, capturedAtMs, latitude: 0, longitude: 4 / 6371000 * 180 / Math.PI, accuracyM: 1 } });
  const sample = await host.next("trial_sample");
  expect(sample.sample.distanceM).toBeCloseTo(4, 6);
  expect(JSON.stringify(sample)).not.toMatch(/latitude|longitude/);
  stranger.send({ version: 1, type: "snapshot_request" });
  await stranger.next("snapshot");
  expect(stranger.messages.filter(m => m.type === "trial_sample")).toHaveLength(0);
  a.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs, latitude: 0, longitude: 0, accuracyM: 1 } });
  a.send({ version: 1, type: "snapshot_request" });
  expect((await a.next("snapshot")).snapshot.radar?.reference?.ageMs).toBeGreaterThanOrEqual(0);
  a.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 0, capturedAtMs: capturedAtMs + 1, latitude: 0, longitude: 0, accuracyM: 1 } });
  expect(await a.next("error")).toMatchObject({ code: "old_sequence" });
});

it("declined consent and leaving stop the trial", async () => {
  const { host, a } = await trial();
  a.send({ version: 1, type: "trial_ready", consent: false });
  let update = await host.next("update");
  while (update.trial !== null) update = await host.next("update");
  expect(update.trial).toBeNull();
});
it("retains coordinate-free receipt gaps after trial observations expire", async () => {
  const { a, b, host, credentials } = await trial();
  a.send({ version: 1, type: "trial_ready", consent: true });
  b.send({ version: 1, type: "trial_ready", consent: true });
  for (;;) { if ((await host.next("update")).trial?.collecting) break; }
  await Promise.all([probe(a), probe(b)]);
  const capturedAtMs = Date.now();
  a.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 1, capturedAtMs, latitude: 0, longitude: 0, accuracyM: 1 } });
  b.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 1, capturedAtMs, latitude: 0, longitude: 0.0001, accuracyM: 1 } });
  await host.next("trial_sample");
  await new Promise(resolve => setTimeout(resolve, 5250));
  const fresh = Date.now();
  a.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs: fresh, latitude: 0, longitude: 0, accuracyM: 1 } });
  b.send({ version: 1, type: "position", report: { reportedAgeMs: 0, seq: 2, capturedAtMs: fresh, latitude: 0, longitude: 0.0001, accuracyM: 1 } });
  const next = await host.next("trial_sample");
  expect(next.sample.updateGapsMs.every(g => g >= 5000)).toBe(true);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  expect(JSON.stringify(await runInDurableObject(stub, (_, state) => loadRecord(state.storage)))).not.toMatch(/latitude|longitude/);
}, 12000);

it("round and grace deadlines run without new messages", async () => {
  const { host, ids } = await runningMatch(750);
  await hostCommand(host, { type: "set_faction", playerId: ids[0], faction: "scissors" });
  for (;;) {
    const update = await host.next("update");
    if (update.snapshot.phase === "ended") {
      expect(update.snapshot.remainingMs).toBe(0);
      expect(update.snapshot.graceMs).toBeLessThan(2000);
      break;
    }
  }
});

it("resumes a paused round directly without restoring influence", async () => {
  const { host } = await runningMatch();
  const paused = await hostCommand(host, { type: "pause" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const resumed = await hostCommand(host, { type: "begin_resume" });
  expect(resumed.snapshot).toMatchObject({
    phase: "running", resumeChecking: false, remainingMs: paused.snapshot.remainingMs, outgoing: null, incoming: [],
  });
});

it("leaving a selected trial stops collection and removes the player", async () => {
  const { host, a, ids } = await trial();
  a.send({ version: 1, type: "leave" });
  const update = await host.next("update");
  expect(update.trial).toBeNull();
  expect(update.snapshot.roster.some(p => p.id === ids[0])).toBe(false);
});

it("recovers running as paused, preserves committed duration, and clears observations", async () => {
  const credentials = await createMatch();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  await runInDurableObject(stub, async (_, state) => {
    const record = await loadRecord(state.storage);
    if (!record) throw new Error("Missing fixture record");
    const checkpoint = checkpointEngine(pulse(runningFixture(["rock", "scissors"]), 1000, [0, 4]).state, 1000);
    await commitRecord(state.storage, { ...record, awardData: null,
      checkpoint: { ...checkpoint, id: record.matchCode, hostId: record.checkpoint.hostId, createdAtMs: record.createdAtMs } }, []);
  });

  await evictDurableObject(stub);
  const client = await connect({ ...credentials, playerToken: null });
  client.send({ version: 1, type: "snapshot_request" });
  expect(await client.next("snapshot")).toMatchObject({ snapshot: {
    phase: "paused", remainingMs: 599000, outgoing: null, resumeChecking: false,
    roster: [{ active: false }, { active: false }],
  } });
});

it("keeps a lobby trial selection and private streams across idle hibernation", async () => {
  const { credentials, a, b } = await trial();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  a.send({ version: 1, type: "snapshot_request" });
  const before = await a.next("snapshot");
  a.messages.length = 0; b.messages.length = 0;
  await evictDurableObject(stub);
  a.send({ version: 1, type: "trial_ready", consent: true });
  const update = await a.next("update");
  expect(update).toMatchObject({ streamId: before.streamId, streamSeq: before.streamSeq + 1,
    trial: { readyIds: [update.snapshot.ownPlayerId], collecting: false } });
  expect([...a.messages, ...b.messages].filter(m => m.type === "snapshot" || m.type === "error")).toEqual([]);
});

it("drops removed play-area metadata in a supported checkpoint on the next commit", async () => {
  const credentials = await createMatch();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  await runInDurableObject(stub, async (_, state) => {
    const original = await loadRecord(state.storage);
    if (!original) throw new Error("Missing fixture record");
    await putStoredItem(state.storage, "checkpoint", { ...original.checkpoint, playArea: "Old test note" });
    const loaded = await loadRecord(state.storage);
    if (!loaded) throw new Error("Older match was lost");
    expect(loaded.checkpoint).not.toHaveProperty("playArea");
    expect(loaded.sessions).toEqual(original.sessions);
    await commitRecord(state.storage, loaded, []);
    expect(await loadRecord(state.storage)).toEqual(original);
    expect(JSON.stringify(await state.storage.get("record:v2:checkpoint:000000000000:000000"))).not.toContain("playArea");
  });
  const client = await connect(credentials);
  client.send({ version: 1, type: "snapshot_request" });
  expect((await client.next("snapshot")).snapshot).not.toHaveProperty("playArea");
});

it("still rejects unrelated stored checkpoint fields during legacy cleanup", async () => {
  const credentials = await createMatch();
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  await runInDurableObject(stub, async (_, state) => {
    const original = await loadRecord(state.storage);
    if (!original) throw new Error("Missing fixture record");
    await putStoredItem(state.storage, "checkpoint", { ...original.checkpoint, playArea: "Old test note", latitude: 1 });
    await expect(loadRecord(state.storage)).rejects.toThrow("Stored match record is invalid");
    await putStoredItem(state.storage, "checkpoint", original.checkpoint);
  });
});

it("keeps legacy pure normal-mode resume checks frozen and cancelable", () => {
  const paused = command(runningFixture(["rock", "rock", "paper", "paper", "scissors", "scissors"], "normal"), 500, { type: "pause" }).state;
  const check = command(paused, 10000, { type: "begin_resume" }).state;
  expect(snapshotFor(check, "p1", 15000)).toMatchObject({ phase: "paused", remainingMs: 599500, resumeChecking: true });
  expect(snapshotFor(command(check, 15000, { type: "cancel_resume" }).state, "p1", 15000).resumeChecking).toBe(false);
  expect(snapshotFor(command(check, 20000).state, "p1", 20000)).toMatchObject({ phase: "paused", resumeChecking: false });
  const restored = restoreEngine(checkpointEngine(check, 15000), 100000);
  const one = advanceEngine(restored, { nowMs: 100000, actor: null, commands: [], observations: [] });
  expect(snapshotFor(one.state, "p1", 100000).phase).toBe("paused");
});

it.each(["test", "normal"] as const)("migrates saved %s rooms without losing identity or duration", async mode => {
  const credentials = await createMatch();
  await joinMatch(credentials.matchCode);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  const original = await runInDurableObject(stub, async (_, state) => {
    const record = await loadRecord(state.storage);
    if (!record) throw new Error("Missing legacy room");
    const legacy = { ...record, awardData: null, checkpoint: { ...record.checkpoint, mode, phase: "running" as const,
      remainingMs: 123456, parameters: { ...record.checkpoint.parameters!,
        entryRadiusM: 19, retentionRadiusM: 29, freshnessMs: 5000, dwellMs: 4000 } } };
    await commitRecord(state.storage, legacy, []);
    return legacy;
  });
  await evictDurableObject(stub);
  const host = await connect(credentials);
  host.send({ version: 1, type: "snapshot_request" });
  const snapshot = (await host.next("snapshot")).snapshot;
  expect(snapshot).toMatchObject({ phase: "paused", mode: "test", remainingMs: 123456,
    parameters: { entryRadiusM: 19, retentionRadiusM: 29, freshnessMs: 30000, dwellMs: 4000 } });
  expect(snapshot.roster.map(({ active: _, ...p }) => p)).toEqual(original.checkpoint.players);
  const stored = await runInDurableObject(stub, (_, state) => loadRecord(state.storage));
  expect(stored?.sessions).toEqual(original.sessions);
  expect(stored?.checkpoint).toMatchObject({ phase: "paused", mode: "test", remainingMs: 123456 });
  expect((await hostCommand(host, { type: "begin_resume" })).snapshot.phase).toBe("running");
});

it("pauses normal mode when a connected faction has stale fixes but not test mode", () => {
  const normal = runningFixture(["rock", "rock", "paper", "paper", "scissors", "scissors"], "normal");
  const paused = advanceEngine(normal, { nowMs: 1500, actor: null, commands: [], observations: [] });
  expect(snapshotFor(paused.state, "p1", 1500).phase).toBe("paused");
  expect(snapshotFor(command(runningFixture(["rock", "paper"]), 1500).state, "p1", 1500).phase).toBe("running");
});

it("keeps a private event gap out of another player's stream", async () => {
  const { host, a, ids } = await trial();
  a.send({ version: 1, type: "snapshot_request" });
  await a.next("snapshot");
  a.messages.length = 0;
  host.send({ version: 1, type: "host_command", commandId: "private-change", command: { type: "set_faction", playerId: ids[1], faction: "scissors" } });
  const update = await a.next("update");
  expect(update.events.filter(e => e.type === "manual_faction_change")).toHaveLength(0);
  a.send({ version: 1, type: "snapshot_request" });
  const next = await a.next("snapshot");
  expect(next.streamSeq).toBe(update.streamSeq + 1);
});

it("deletes data and closes clients at the 24-hour deadline; alarm retry is idempotent", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const credentials = await createMatch();
  const client = await connect(credentials);
  const stub = env.MATCHES.get(env.MATCHES.idFromName(credentials.matchCode));
  now += 86400000;
  await runDurableObjectAlarm(stub);
  expect(await client.next("error")).toMatchObject({ code: "expired" });
  expect(await runInDurableObject(stub, (_, state) => loadRecord(state.storage))).toBeNull();
  const expired = await SELF.fetch(`https://monk.test/api/matches/${credentials.matchCode}/socket/websocket?vsn=2.0.0`, {
    headers: { Upgrade: "websocket", Origin: "https://monk.test" },
  });
  expect(expired.status).not.toBe(101);
  await runInDurableObject(stub, instance => instance.alarm());
  expect(await runInDurableObject(stub, (_, state) => loadRecord(state.storage))).toBeNull();
});
