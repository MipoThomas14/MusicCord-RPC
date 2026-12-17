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

const clientId: string = CLIENT_ID;

const TICK_MS = 2_000;
const ART_GRACE_MS = 300;
const SEND_TIMEOUT_MS = 5_000;
const SEND_BACKOFF_MS = 10_000;

type DiscordState = "down" | "connecting" | "ready";

let discord: DiscordState = "down";
let client: RPC.Client | null = null;
let generation = 0; // bumped whenever a connection attempt is abandoned, so its late events are ignored
let announcedWaiting = false;

// what Discord is showing; null = nothing, or unknown
let lastSent: Sent | null = null;
let sendBackoffUntil = 0;

// settled tells "still looking" apart from "looked and found nothing"
interface Art { key: string; settled: boolean; url: string | null }
let art: Art = { key: "", settled: false, url: null };
let artUsed: Art | null = null;

let loggedTrack = "";
let readFailing = false;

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
    kick();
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

// an abandoned attempt may still connect after its login timed out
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
  if (art.key !== key) return;
  if (art.settled && art.url === url) return;
  art = { key, settled: true, url };
  kick();
}

// a slow lookup outlives the grace period and kicks the loop when it lands
async function settleArt(music: TrackInfo, key: string) {
  if (art.key === key) {
    // keep asking after a miss so the cache's backoff retries can fire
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
    ensureDiscord();
    return; // Music isn't read while Discord is down
  }

  let music: TrackInfo;
  try {
    music = await getMusicInfo();
    readFailing = false;
  } catch (err) {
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
  // previous presence stays up until the cover lands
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

async function reconcile(music: TrackInfo, key: string, observedAt: number) {
  const want = toSent(music, key, art.url, observedAt);
  const reason = describeChange(lastSent, want);
  if (!reason || Date.now() < sendBackoffUntil) return;

  if (await send(toActivity(music, want))) {
    lastSent = want;
    console.log(`Presence updated (${reason})`);
  } else {
    lastSent = null; // unknown now; retry once the back-off ends
  }
}

void tick();
