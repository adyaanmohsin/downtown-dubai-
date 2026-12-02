# DXB server — accounts and the shared city

One Node process: serves the game page, handles sign-up / log-in, saves progress, and relays players over a WebSocket.

## Run it here
    npm install
    node server.js          # http://localhost:8080
Open that address in two browser windows, register two names, and walk up to each other.

## Put the latest game in it
The page the server hands out is `public/index.html`. After rebuilding the game
(`python3 tools/build.py`) copy `downtown-dubai.html` over it.

## Deploy (any host that runs Node or Docker)
- **Render / Railway / Fly.io / a VPS:** use the included `Dockerfile` (or `npm install` + `node server.js`).
- **Keep the database:** mount a persistent disk and point `DATA_DIR` at it (the Dockerfile uses `/data`).
  Without one, accounts vanish whenever the host restarts.
- Hosts give you `https://`; the game switches to `wss://` automatically.
- Settings (environment variables): `PORT`, `DATA_DIR`, `AUTH_SECRET` (optional, otherwise generated and stored once), `MAX_PLAYERS` (default 24).
- You can also host `index.html` somewhere else; sign-in then asks for the server address.

## What it does
- Passwords: scrypt with a per-user salt, 30-day signed tokens, sign-in attempts rate-limited per IP.
- Saves: money, ammo, weapons, last on-foot position (every 15 s and on leaving).
- Multiplayer: 10 poses/s, tracers, chat, shared time of day, kill feed, +AED 250 per player kill.
- PvP: the shooter's game reports hits; the server rejects out-of-range hits, hits across interiors and
  damage above a per-weapon ceiling, then tells the victim's game. It is built for friends, not for
  strangers who might cheat: a modified client can still lie about its own position.

## Not shared
Traffic, pedestrians and police are separate for each player. Players inside the Dubai Mall, the Burj
Khalifa or an airliner can't see or hurt each other. Suites and other purchases are not saved yet.
