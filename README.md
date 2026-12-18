# MeetSlots

A video meeting app built around time slots.

- **Accounts:** people sign up and log in. Each user can create as many slots as they like.
- **Time slots:** "Create a day of time slots" makes 10 slots by default: 10:00–10:45, 11:00–11:45 and so on up to 19:00–19:45. You can change the date, first start time, number of slots, length and break. You can also add single slots at any time.
- **One link per slot:** every slot gets its own link (`/room/abc-defg-hijkl`). Guests don't need an account. They just open the link and type their name.
- **Waiting room:** anyone who opens a link early sees a countdown and is let in automatically when the slot starts.
- **Auto-end:** a timer shows how long is left, with warnings at 5 minutes and 1 minute. At the slot's end time the server ends the meeting for everyone and the link stops working. The host can also end a meeting early.
- **Recording:** every meeting is recorded automatically as a 1280×720 WebM video: all participants in a grid, with everyone's audio mixed in. Recordings show up under each slot on the dashboard, where you can play, download or delete them.
- In the meeting: mute, camera on/off, screen share, chat and a copy-invite-link button.

## Run it

Requires Node.js 22.13 or newer (it uses the built-in `node:sqlite`, so there's no database to install).

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:3000. Data is stored in `./data`: `app.db` holds users and slots, and `recordings/` holds the videos. Set `PORT` or `DATA_DIR` to change these.

## Putting it online (Render)

The repo includes `render.yaml`, so Render can set everything up for you, including HTTPS, WebSockets and a 10 GB disk that keeps accounts and recordings.

1. Push this folder to a GitHub repository.
2. Sign in at https://dashboard.render.com, then choose **New → Blueprint** and pick the repository.
3. Click **Apply**. After a few minutes the app is live at `https://meetslots-xxxx.onrender.com`.

Render needs a paid plan for a persistent disk: about $7/month for the Starter instance plus about $0.25/GB per month for the disk. On the free plan, all data would be wiped on every restart.

**Optional TURN relay.** Calls connect directly between browsers. People on strict office or mobile networks may need a TURN relay. Get one from a provider like Metered or Twilio, then set `TURN_URLS` (comma-separated), `TURN_USERNAME` and `TURN_CREDENTIAL` in Render's Environment tab.

**Your own domain.** In Render, go to Settings → Custom Domains and add a CNAME at your DNS provider.

**Other hosts.** The `Dockerfile` works on Railway, Fly.io or any VPS. Mount a persistent volume at `/data` and serve the app over HTTPS, because browsers block camera access on plain HTTP.

## How it works

- `server.js`: Express + Socket.IO. It handles accounts (scrypt-hashed passwords, HttpOnly session cookies), slot CRUD, signaling for WebRTC, a per-room timer that ends the meeting at the slot's end, and receiving recording chunks.
- Calls are a WebRTC mesh: every participant connects to every other one. This works well for up to about 6 people. The app caps a room at 12.
- Recording happens in one participant's browser. The server picks the host if they're present, otherwise whoever has been in the room longest. That browser draws all videos onto a canvas, mixes all audio, and uploads a chunk every 3 seconds, so almost nothing is lost if the meeting ends abruptly. If the recorder leaves, another participant takes over and the next part is saved as "Part 2".
- If nobody joins a slot, there is no recording for it.
