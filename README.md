# MeetSlots

A video meeting app built around time slots. It runs as a static site on **Vercel**, with **Supabase** for logins, the database, live call setup and recording storage.

- **Accounts:** people sign up and log in with email and password. **Forgot password?** on the login page emails a reset link that opens a "Set a new password" screen. Each user can create as many slots as they like.
- **Weekly time slots:** "Create a weekly schedule" makes 10 slots per day by default: 10:00–10:45, 11:00–11:45 and so on up to 19:00–19:45, on the weekdays you pick (Mon–Fri by default). You can change the days, first start time, number of slots, length and break. You can also add a single weekly slot, or a one-time meeting on a date.
- **Same link every week:** each day and time gets one permanent link (`/room/abc-defg-hijkl`). For example, every Monday 10:00–10:45 uses the same link, while Tuesday 10:00–10:45 has its own. Guests don't need an account. They open the link and type their name.
- **Recordings by date:** each week's meeting is recorded separately and listed under its slot with its date.
- **Waiting room:** anyone who opens a link early sees a countdown and is let in automatically when the slot starts.
- **Auto-end:** a timer shows how long is left, with warnings at 5 minutes and 1 minute. At the end time the meeting ends for everyone. A weekly link then waits for next week's time; a one-time link stops working. The host can also end a meeting early, which ends only that week's meeting.
- **Time zones:** weekly times are saved in the time zone of the person who created them, and everyone sees them converted to their own local time.
- **Recording:** every meeting is recorded as a 1280×720 WebM video, with all participants in a grid and everyone's audio. Recordings appear under each slot on the dashboard, where you can play, download or delete them.
- In the meeting: mute, camera on/off, screen share, chat and an invite-link button.
- **Super admin page (`/admin`):** admins see every account, with name, sign-up date, last login and usage, plus each account's meetings, links and recordings. Admins can play, download or delete any recording, delete slots or accounts, send a password reset email, or set a temporary password. Passwords are stored encrypted, so nobody can view them, including admins. The admin is `sukhpreet7991@gmail.com`; `supabase/003_super_admin.sql` shows how to add another admin.

## How it fits together

| Piece | Where |
|---|---|
| Website (`public/`) | Vercel. Static files only, no server code. `vercel.json` routes `/room/<code>` to `room.html`. |
| Logins | Supabase Auth (email + password) |
| Slots and recording info | Supabase tables `ms_slots`, `ms_recordings`, protected by row-level security |
| Call setup (who's in the room, WebRTC signaling, chat) | Supabase Realtime (presence + broadcast) on channel `ms-room-<code>` |
| Recordings | Supabase Storage bucket `meetslots-recordings` (private) |

The database setup is in `supabase/schema.sql`, followed by `supabase/002_weekly_slots.sql` and `supabase/003_super_admin.sql`. It has already been applied to the Supabase project named in `public/config.js`. The URL and publishable key in that file are meant to be public; the security rules in the database protect the data.

**Security rules:**
- Only a slot's owner can see, change or delete it, or its recordings.
- Guests can only read a meeting's public info: title, times and host name.
- Guests can only upload recording chunks to a secret folder, and only while that meeting is live.

**Recording.**
- One participant's browser records the meeting: the host if present, otherwise whoever joined first. It draws all videos onto a canvas, mixes all audio, and uploads a chunk to Supabase Storage every 10 seconds.
- If that person leaves, someone else takes over, and the dashboard shows the recording as "Part 2".
- When you play or download a recording, the dashboard joins the chunks back into one `.webm` file.
- If nobody joins a slot, there's no recording for it.

**Calls** are a WebRTC mesh: everyone connects to everyone. This works well for up to about 6 people, and the app caps a room at 12.

## Deploying

Vercel deploys automatically from the `main` branch of this repository. There's no build step and no environment variables.

To run it locally, serve the `public/` folder with any static server that sends `/room/*` to `room.html`. For example:

```bash
npx vercel dev
```

## Supabase settings to check

These are in the Supabase dashboard under **Authentication**:

- **Email confirmation:** new users must click a link in a confirmation email before they can log in. Supabase's built-in email sender is limited to a few emails per hour, which is meant for testing only. For real use, either turn on **Custom SMTP** (Authentication → Emails → SMTP settings), for example with Resend, SendGrid or Gmail, or turn off **Confirm email** (Authentication → Sign In / Providers → Email). These settings are shared with any other app in the same Supabase project.
- **URL configuration:** add `https://meetslots.vercel.app/**` under Authentication → URL Configuration → Redirect URLs, so confirmation and password-reset links bring people back to MeetSlots. Without it, Supabase sends them to the project's Site URL (your other app).
- **Storage:** Supabase's free plan includes 1 GB of file storage, which is about two 45-minute recorded meetings. Delete old recordings from the dashboard, or upgrade to Pro for 100 GB.

**Optional TURN relay.** People on strict office or mobile networks may need a TURN relay to connect. Get one from a provider like Metered or Twilio and set `turn` in `public/config.js`.
