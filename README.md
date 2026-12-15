# Hypno-bot
Hypno maker

## Run
Open `index.html` in Chrome or Edge, or serve the folder with any static server.

For live sessions, run the included server (Node 18+, no dependencies):

```
node server.js                  # http://127.0.0.1:8080
HOST=0.0.0.0 PORT=8080 node server.js   # let other devices on your network join
```

Press **Go live**, then send the link it copies (`yoursite/<room>`). Viewers open it and click Join.
Type a room name first to get the same link every time; reloading your page and pressing Go live again takes the room back.
Files from your computer are uploaded to the server (in memory) so viewers get them too.
For viewers outside your network, the server has to be reachable from the internet (hosting or a tunnel).

## Soundgasm and Pornhub
Paste a soundgasm page link into the main audio or an overlay to play its audio.
Paste a Pornhub video link into an audio box to play just its sound, or into the Pictures / videos list to play it as a video.
These only work when the app is opened through `server.js`, which fetches the media for the page.

Soundgasm needs no setup. Pornhub needs [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org) installed on the computer running the server:

```
pip install -U yt-dlp           # or: winget install yt-dlp / brew install yt-dlp
winget install ffmpeg           # or: brew install ffmpeg / sudo apt install ffmpeg
```

A Pornhub video in the Pictures/Video list starts playing straight away when Pornhub offers a plain mp4 (up to 720p): the server passes it through as it plays. Otherwise it's downloaded in full first, so long ones take a moment, and kept for 2 hours so replays and live viewers get it straight away. If one can't be played, the reason shows under the buttons.
If Pornhub links stop working, update yt-dlp with `yt-dlp -U`.

## Hosting it online
GitHub Pages can't run `server.js`, so soundgasm/Pornhub links and live sessions don't work there.
To host the full app, deploy this repo to a host that builds a `Dockerfile` (Railway, Fly.io, Render, a VPS). The Dockerfile installs yt-dlp and ffmpeg and starts the server; nothing else to set up.
- **Railway:** New Project → Deploy from GitHub repo → pick this repo → Settings → Networking → Generate Domain.
- **Fly.io:** `fly launch` in this folder, then `fly deploy`.

Pick a server region where Pornhub isn't blocked (it's blocked in several US states and some countries), e.g. Amsterdam/Europe.
Run a single instance: live rooms are kept in memory.

**Short share links** (`yoursite/s/abc12345`) are saved as small files on the server. Railway wipes the server's files on every redeploy, so add a Volume to keep them: in the service, right-click (or ⌘K) → Add Volume, mount path `/data`. The server uses `/data` automatically when it exists (or set `DATA_DIR`). Without a server, Share setup gives a long link that holds the whole setup instead.

## Running on an Android phone
Install [Termux](https://f-droid.org/packages/com.termux/) from F-Droid, then in Termux:

```
pkg install nodejs ffmpeg python git
pip install yt-dlp
git clone https://github.com/pumpkinzpumpkinz5-wq/Hypno-bot && cd Hypno-bot
node server.js
```

Open http://127.0.0.1:8080 in Chrome on the phone. Keep Termux open while you use it.

## Reddit
"Add from Reddit" works without setup by reading redditp's public archive: popular subreddits only, their Hot page (25 posts), updated every few weeks.

For live results, `server.js` can sign in to Reddit with its own app instead (Reddit now has to approve new apps, see its Responsible Builder Policy).
One-time setup:
1. At https://www.reddit.com/prefs/apps click "create another app", pick **script**, any name, and any redirect URI (e.g. `http://localhost:8080`; it isn't used).
2. Start the server with the app's ID (shown under its name) and secret:

```
REDDIT_CLIENT_ID=... REDDIT_CLIENT_SECRET=... node server.js
```

With these set, the Hot/Top/New choice shows and results are live.
