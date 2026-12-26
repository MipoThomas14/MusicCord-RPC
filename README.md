# MusicCord RPC

Show what you're playing in Apple Music on your Discord profile, with cover art.

macOS only.

## What it shows

- Song and artist, under a "Listening" status
- Album cover, when a confident match is found (otherwise a default logo)
- Elapsed time while playing
- Playing or paused icon
- An "Open in Apple Music" button, which opens a search for the song

## Requirements

- macOS with the Music app
- The Discord desktop app (the browser and mobile versions won't work)
- [Node.js](https://nodejs.org) 22 or newer

## Install

```sh
npm install -g musiccord-rpc
```

## Use

Open Discord, then run:

```sh
musiccord
```

Play something in Music. Keep the terminal window open, and press `Ctrl+C` to stop.

The first time, macOS asks whether your terminal may control Music. Click **Allow**. If you clicked Don't Allow, turn it on under **System Settings > Privacy & Security > Automation**.

## Troubleshooting

| Problem | Try this |
| --- | --- |
| `Waiting for Discord...` | Open the Discord desktop app. MusicCord keeps checking. |
| `Couldn't read Music` | Check the Automation permission above. |
| Connected, but nothing on your profile | Check that activity sharing is turned on in Discord's settings. |
| Wrong or missing cover | Please [open an issue](https://github.com/MipoThomas14/MusicCord-RPC/issues) with the song, artist and album. |

## Privacy

MusicCord runs on your Mac and has no server of its own. To find cover art, it sends the song, artist and album names to Apple's iTunes Search and to MusicBrainz, and loads art from the Cover Art Archive. What it shows on Discord is visible to people who can see your activity.

## Uninstall

```sh
npm uninstall -g musiccord-rpc
```

## Development

Needs Node.js 22.18 or newer.

```sh
git clone https://github.com/MipoThomas14/MusicCord-RPC.git
cd MusicCord-RPC
npm ci
npm start          # run from source
npm run build      # compile to dist/
```

## License

MIT. See [LICENSE](LICENSE).