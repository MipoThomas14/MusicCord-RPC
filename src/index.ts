// imports
import RPC from "discord-rpc";

import dotenv from 'dotenv/config';
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
if(!CLIENT_ID){
  console.error("Error: DISCORD_CLIENT_ID is not set in .env. Please create a new .env file and see README for instructions.");
  process.exit(1);
}

import { getMusicInfo } from "./music.ts";
import { getCoverArt } from "./coverart/cache.ts";
import { errMsg, sleep } from "./coverart/text.ts";
import { withTimeout } from "./timeout.ts";
import { toSent, describeChange, toActivity, type Sent } from "./presence.ts";
import type { TrackInfo } from "./types/track.ts";

// the guard above narrows CLIENT_ID, but TS drops that inside hoisted functions
const clientId: string = CLIENT_ID;

const TICK_MS = 2_000; // how often we look at Discord and Apple Music
const ART_GRACE_MS = 300; // a new track waits this long inline for its cover before the tick moves on
const SEND_TIMEOUT_MS = 5_000;
const SEND_BACKOFF_MS = 10_000; // after a failed send, leave Discord alone for a bit


// How this works: one tick every TICK_MS looks at the world and makes Discord match it.
//   Discord not connected -> try to connect (a failed attempt takes ~15ms), don't touch Music
//   Discord connected     -> read Music, work out what should be shown, send it if it differs
// Event handlers only flip the flags below. Everything else happens in the tick, so a change
// that lands between two ticks is simply picked up on the next one.

type DiscordState = "down" | "connecting" | "ready";

let discord: DiscordState = "down";
let client: RPC.Client | null = null;
let generation = 0; // bumped whenever a connection attempt is abandoned, so its late events are ignored
let announcedWaiting = false;

// what Discord is showing right now, as far as we know. null = nothing, or unknown
let lastSent: Sent | null = null;
let sendBackoffUntil = 0;

// cover for the current track. it's per track so a new song never reuses the last one's cover,
// and the settled flag is how we tell "still looking" apart from "looked and found nothing"
interface Art { key: string; settled: boolean; url: string | null }
let art: Art = { key: "", settled: false, url: null };
let artUsed: Art | null = null; // the cover the current tick reconciled with

let loggedTrack = "";
let readFailing = false;

// tick scheduling
let timer: NodeJS.Timeout | null = null;
let running = false;
let rerun = false;


// Connection management

function ensureDiscord() {
  if (discord !== "down") return;
  discord = "connecting";

  const gen = ++generation;
  const c = new RPC.Client({ transport: "ipc" });

  c.once("ready", () => {
    if (gen !== generation) return abandon(c);
    client = c;
    discord = "ready";
    lastSent = null; // this Discord has never seen our presence
    announcedWaiting = false;
    console.log("Discord RPC connected");
    kick(); // don't wait for the next tick to put the current track up
  });

  c.once("disconnected", () => {
    if (gen === generation) markDown();
  });

  c.login({ clientId }).catch(() => {
    if (gen !== generation) return;
    markDown();
    abandon(c);
  });
}

function markDown() {
  const wasReady = discord === "ready";
  generation++;
  discord = "down";
  client = null;
  lastSent = null;

  if (wasReady) console.warn("Discord disconnected");
  if (!announcedWaiting) {
    announcedWaiting = true;
    console.log(`Waiting for Discord... (checking every ${TICK_MS / 1000}s)`);
  }
}

// close the socket of an attempt we've given up on (it may still connect after login timed out)
function abandon(c: RPC.Client) {
  c.destroy().catch(() => {});
}

// resolves true only if Discord took it and we're still on the same connection
async function send(activity: object | null): Promise<boolean> {
  const c = client;
  if (!c) return false;

  try {
    await withTimeout(
      (c as any).request("SET_ACTIVITY", { pid: process.pid, ...(activity && { activity }) }),
      SEND_TIMEOUT_MS,
      "SET_ACTIVITY"
    );
    return c === client;
  } catch (err) {
    if (c === client) {
      sendBackoffUntil = Date.now() + SEND_BACKOFF_MS;
      console.warn(`Discord didn't take the update, holding off for ${SEND_BACKOFF_MS / 1000}s:`, errMsg(err));
    }
    return false;
  }
}


// Cover art

function lookupArt(music: TrackInfo, key: string): Promise<void> {
  return getCoverArt(music.name, music.artist, music.album, music.genre).then(
    (url) => applyArt(key, url),
    () => applyArt(key, null)
  );
}

function applyArt(key: string, url: string | null) {
  if (art.key !== key) return; // the track moved on while we were looking
  if (art.settled && art.url === url) return;
  art = { key, settled: true, url };
  kick(); // show it now rather than at the next tick
}

// starts the lookup for a new track and gives it a moment to finish inline.
// a cached cover is ready immediately; a slow one finishes later and kicks the loop itself
async function settleArt(music: TrackInfo, key: string) {
  if (art.key === key) {
    // looked and found nothing: ask again so the cache's backoff retries get their turn
    if (art.settled && art.url === null) void lookupArt(music, key);
    return;
  }
  art = { key, settled: false, url: null };
  await Promise.race([lookupArt(music, key), sleep(ART_GRACE_MS)]);
}


// Main loop

// run a tick now, or right after the current one if it's mid-flight
function kick() {
  if (running) {
    rerun = true;
    return;
  }
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  void tick();
}

async function tick() {
  running = true;
  artUsed = null;
  try {
    await step();
  } catch (err) {
    console.warn("Tick failed:", errMsg(err));
  } finally {
    running = false;
    // a cover that landed after this tick used its cover is worth another look right away
    const again = rerun && art !== artUsed;
    rerun = false;
    timer = setTimeout(() => void tick(), again ? 0 : TICK_MS);
  }
}

async function step() {
  if (discord !== "ready") {
    ensureDiscord(); // no-op while an attempt is already running
    return; // Music isn't read until there's a Discord to show it in
  }

  let music: TrackInfo;
  try {
    music = await getMusicInfo();
    readFailing = false;
  } catch (err) {
    // don't take presence down over a blip
    if (!readFailing) console.warn("Couldn't read Music, skipping this poll:", errMsg(err));
    readFailing = true;
    return;
  }
  const observedAt = Date.now();

  if (music.state === "not running" || music.state === "idle") {
    await clearPresence();
    return;
  }

  const key = JSON.stringify([music.name, music.artist, music.album]);
  if (key !== loggedTrack) {
    loggedTrack = key;
    console.log("New track: " + music.name + " - " + music.artist + " | " + music.state);
  }

  await settleArt(music, key);
  // cover still being looked up: the previous presence stays up until it lands
  if (art.key !== key || !art.settled) return;

  artUsed = art;
  await reconcile(music, key, observedAt);
}

async function clearPresence() {
  loggedTrack = "";
  if (!lastSent || Date.now() < sendBackoffUntil) return;

  if (await send(null)) {
    lastSent = null;
    console.log("Nothing playing, cleared presence");
  }
}

// make Discord show what Music is doing, sending only if it would be news to it
async function reconcile(music: TrackInfo, key: string, observedAt: number) {
  const want = toSent(music, key, art.url, observedAt);
  const reason = describeChange(lastSent, want);
  if (!reason || Date.now() < sendBackoffUntil) return;

  if (await send(toActivity(music, want))) {
    lastSent = want;
    console.log(`Presence updated (${reason})`);
  } else {
    lastSent = null; // unknown now, so try again once we're allowed to
  }
}

void tick();
