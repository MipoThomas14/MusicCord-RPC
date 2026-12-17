import type { TrackInfo } from "./types/track.ts";

// how far the playback start time may wander before it counts as a seek or a repeat.
// position is a whole number of seconds, so ordinary playback jitters by about one
export const DRIFT_SECS = 2;

// what we last told Discord to show
export interface Sent {
  key: string; // name + artist + album
  state: "playing" | "paused";
  artUrl: string | null;
  start: number | null; // unix seconds the track would have started at; null while paused
}

export function toSent(
  music: TrackInfo,
  key: string,
  artUrl: string | null,
  observedAt: number
): Sent {
  const playing = music.state === "playing";
  return {
    key,
    state: playing ? "playing" : "paused",
    artUrl,
    start: playing ? Math.round((observedAt - music.position * 1000) / 1000) : null,
  };
}

// why `want` differs from what Discord is showing, or null if it doesn't
export function describeChange(prev: Sent | null, want: Sent): string | null {
  if (!prev) return "nothing shown yet";
  if (prev.key !== want.key) return "track changed";
  if (prev.state !== want.state) return `${prev.state} -> ${want.state}`;
  if (prev.artUrl !== want.artUrl) return "cover art changed";
  if (prev.start !== null && want.start !== null) {
    const drift = want.start - prev.start;
    if (Math.abs(drift) > DRIFT_SECS) return `position jumped ${drift > 0 ? "back" : "ahead"} ${Math.abs(drift)}s`;
  }
  return null;
}

function buildSongShareURL(name: string, artist: string): string {
  const term = encodeURIComponent(`${artist} ${name}`);
  return `https://music.apple.com/${'us'}/search?term=${term}`;
}

export function toActivity(music: TrackInfo, want: Sent) {
  const playing = want.state === "playing";
  return {
    type: 2,
    details: music.name,
    state: music.artist,
    assets: {
      large_image: want.artUrl ?? "applemusicrp_logo",
      large_text: music.album,
      small_image: playing ? "play_icon" : "pause_icon",
      small_text: playing ? "Playing" : "Paused",
    },
    ...(want.start !== null && { timestamps: { start: want.start } }),
    buttons: [
      { label: "Open in Apple Music", url: buildSongShareURL(music.name, music.artist) },
    ],
  };
}
