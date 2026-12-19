# Courtyard multiplayer server

Deploy this folder to Render as a Blueprint (`render.yaml`). Set `SUPABASE_URL` and `SUPABASE_KEY` (publishable or anon key). The game connects to `wss://<your-service>.onrender.com/ws`. See `MULTIPLAYER.md` in the Unity project for the full setup.

The server runs the server list and every server (world) in memory: players sign in, browse the list, create or join servers (with optional passwords and unlisted codes), and return to the list when they leave.

- `npm test` runs local checks of the server list, servers, relay, online friends and parties, with guests and a stand-in for Supabase.
- `ALLOW_GUESTS=1 npm start` runs a local server without Supabase. Never enable it on Render.
- `OFFICIAL_SERVERS` (default `Courtyard`) lists always-running servers, comma-separated.
- `ROOM_LIMIT` (default 24) caps players per server. `SERVER_LIMIT` (default 100) caps servers running at once.
- `EMPTY_MINUTES` (default 5) is how long an empty player server waits before closing.
- `PARTY_LIMIT` (default 4) caps players per party. Servers and parties live in memory, so a restart ends player servers and parties.
- Friends need `Supabase/friends.sql` (in the Unity project) to have been run in the Supabase SQL editor.
- Players sign in with their username or email: the game posts to `/auth/login`, and the server looks up the email with `SUPABASE_SECRET` (a Supabase secret key, set only in Render's environment, never in the game). Without it, username sign-in asks for the email instead.
- `/confirmed` is the page Supabase email links land on. Set it as the Site URL in Supabase (Authentication > URL Configuration).
- Roles (Owner, Admin, Moderator, Player) come from the `profiles` table. Staff can kick, ban and unban; admins can also set roles and send announcements. The server checks every action, and bans are stored in Supabase.
