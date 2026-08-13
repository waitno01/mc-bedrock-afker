# mc-bedrock-afker

Minecraft **Bedrock Edition** AFK bot pool. Each process owns a numeric range of bots (`START_BOT`–`END_BOT`), authenticates them with Microsoft / PlayFab caches produced by `mc-bedrock-generator`, and sends their RakNet traffic through `mc-bedrock-proxy` so the remote server sees a SOCKS5 exit IP instead of your VPS.

This is a refactor of the archived `d1.js` farm plus its `d1-stats-grind.js` helper, skin geometry, and IP checker. Secrets that used to be hardcoded (API keys, proxy passwords) now live only in `.env`.

## Companion repositories (required)

This repo does not stand alone. Clone and run the other two packages as well:

- [mc-bedrock-generator](https://github.com/waitno01/mc-bedrock-generator) — Microsoft / PlayFab caches (`ACCOUNT{n}` → `.msa-cache-bedrock-*`)
- [mc-bedrock-proxy](https://github.com/waitno01/mc-bedrock-proxy) — local UDP → SOCKS5 UDP ASSOCIATE relay
- [mc-bedrock-afker](https://github.com/waitno01/mc-bedrock-afker) — this package (Bedrock clients / AFK pool)

## Risk / use disclaimer

**Use at your own risk.** This software is provided under the MIT License **with no warranty**.

- You may only run it against **servers and Microsoft accounts you are allowed to use**.
- AFK farms, automated grinding, loot scripts, and connection masking often **violate a server’s rules** and can get accounts banned. That is your responsibility.
- Microsoft, Mojang, PlayFab, and server operators can change auth or anti-cheat at any time. This project does not bypass bans or ToS enforcement.
- SOCKS5 masking is for **your own** traffic (privacy / IP rotation you pay for). Do not use it to attack, flood, or impersonate others.
- Never commit `.env`, MSA caches, or account lists. Rotate any credentials that previously lived in the old `archivednew/afk` tree.

If you do not accept that, do not run this.

## How the three packages fit together

```
mc-bedrock-generator          mc-bedrock-proxy                 mc-bedrock-afker
(email:pass → PlayFab cache)  (local UDP → SOCKS5 ASSOCIATE)   (Bedrock clients)
        │                              ▲                              │
        │ writes .msa-cache-bedrock-N  │   bots connect 127.0.0.1     │
        └──────────────────────────────┼──────────────────────────────┘
                                       │
                              remote Bedrock host:19132
```

1. **Generator** logs into Microsoft accounts you own and writes `.msa-cache-bedrock-{n}/` (MSA + Xbox + PlayFab tokens).
2. **Proxy** binds `PORT_START`…`PORT_END` on localhost. Each port UDP-ASSOCIATEs through `PROXY{n}`.
3. **Afker** creates `bedrock-protocol` clients. With `USE_PROXY=true` they connect to `127.0.0.1:(PORT_START + floor((bot-RELAY_START_BOT)/BOTS_PER_PORT))` and the proxy forwards to `TARGET_HOST`.

`MSA_CACHE_LABEL` **must be identical** in generator and afker (default `bedrock-bot`). Prismarine hashes that label into cache filenames.

## Features

### Connection & auth
- Bedrock protocol **1.26.0**, Nintendo Switch auth title, `jsp-raknet` backend.
- Per-bot MSA cache under `DATA_DIR/.msa-cache-bedrock-{n}`. Missing/corrupt cache → bot marked faulty (no device-code spam).
- HTTPS **auth proxy pool** (`AUTH_PROXY_POOL`) plus optional per-bot `DATACENTER{n}` for `multiplayer.minecraft.net`.
- Optional global SOCKS5 fallback via `GLOBAL_SOCKS5_PROXY` (only if the protocol stack exposes `__setSocks5ProxyConfig`).
- Device / language brand spoofing (many profiles × locales).
- Optional classic skins from `./skins/*.png` when `TOGGLE_SKIN=true`.

### Lifecycle
- Shard-gated startup: first batch joins, later bots wait until a gate bot’s shard count hits a random threshold.
- Restart queue with delays; faulty-bot SQLite/text skip list.
- Crash prevention: `process.exit` from inside the farm is blocked; PM2 `SIGTERM` still shuts down.
- Optional memory-cycle restart (`MEMORY_CYCLE_MINUTES`).
- AFK `player_auth_input` throttle (`AFK_AUTH_INPUT_TPS`) and packet batching.

### Gameplay workflows (`src/grind.js`)
- **Stats grind** (night window or `GRIND_NIGHT_ALWAYS`): gated `/rtp` (default nether) → break nearby whitelist blocks → place → optional auction pickaxe / totem buy-sell → `/kill`, until a deaths target.
- Persistent `/rtp` cooldown in `rtp_state.db` (survives process restart).
- **Pay redistribute**: bots above a balance threshold `/pay` surplus down the chain.
- **Auto-loot / home**: first-time bots TPA to `AUTO_TPA_TARGET` and set home; later bots `/home 1` and buy from shard shop when shards ≥ `LOOT_SHARD_MINIMUM`.
- Settings pass: chat particles / player visibility toggles persisted in SQLite.
- Optional OpenAI chatter (`ENABLE_AI_CHAT=true` **and** `OPENAI_API_KEY`). Default is off.

### Persistence (all under `DATA_DIR`)
`bot_state.db`, `bot_balance_cache.db`, `pay_seed.db`, `rtp_state.db`, `afk_timer.db`, `totem_buysell.db`, `player_visibility.db`, `chat_particles.db`, `bedhome.db`, `faulty_bot.db`.

## Setup

```bash
cd mc-bedrock-afker
cp .env.example .env
# edit .env — TARGET_HOST, ACCOUNT*, START_BOT/END_BOT, USE_PROXY
npm install
```

Put PlayFab caches from the generator next to `.env` (or set `DATA_DIR`). Start **proxy first**, then:

```bash
npm start
# or: node index.js
# or
pm2 start ecosystem.config.js
```

### Typical `.env` for three bots on one proxy port

```
TARGET_HOST=play.example.com
START_BOT=1
END_BOT=3
USE_PROXY=true
PORT_START=19134
BOTS_PER_PORT=3
ACCOUNT1=you@example.com:password
```

`PROXY1` is consumed by **mc-bedrock-proxy**, not this process. Afker only needs `USE_PROXY=true` and matching `PORT_START` / `BOTS_PER_PORT`.

## Workflow (one bot)

1. Skip if in `faulty_bot.db` or no MSA cache.
2. `createClient` → login JWT (skin/geometry) → spawn.
3. If not “ready”: grind cycle until deaths target / night window ends → mark ready.
4. Enter AFK (`/afk`), keep `player_auth_input` alive, optional micro-move / jump.
5. Scoreboard parsers update money / shards / deaths.
6. Shard gate may start the next batch.
7. Loot / pay / settings run when their gates fire.
8. Disconnect → classified reason → delayed requeue (unless fatal auth).

## Layout

```
index.js                     # repo-root entry (`npm start` / `node index.js`)
src/index.js                 # pool manager, BotState, client factory
src/grind.js                 # break/place/totem/RTP grind (was d1-stats-grind.js)
src/classic_skin_geometry.js # Geyser classic geometry (MIT)
src/ip-checker.js            # optional ipify check through SOCKS5
skins/                       # optional PNGs
.env.example
ecosystem.config.js
```

## Related packages

- [mc-bedrock-generator](https://github.com/waitno01/mc-bedrock-generator) — PlayFab token generation
- [mc-bedrock-proxy](https://github.com/waitno01/mc-bedrock-proxy) — UDP SOCKS5 relay
