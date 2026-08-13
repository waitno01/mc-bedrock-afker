const chalk = require('chalk');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const crypto = require('crypto');
const { FULL_GEOMETRY_B64: CLASSIC_GEOMETRY_DATA_B64, FULL_GEOMETRY_JSON_STR: CLASSIC_GEOMETRY_JSON_STR } = require('./classic_skin_geometry');
const statsGrind = require('./grind');
require('dotenv').config();

const DATA_DIR = process.env.DATA_DIR || process.cwd();
const MSA_CACHE_LABEL = process.env.MSA_CACHE_LABEL || 'bedrock-bot';

// Resolved server IP for jsp-raknet handshake (RakNet needs IP, not domain)
// Use synchronous dns.lookupService alternative - resolve immediately at startup
let resolvedServerIP = null;
const SERVER_DOMAIN = process.env.TARGET_HOST;
if (!SERVER_DOMAIN) {
  console.error(chalk.red('[FATAL] TARGET_HOST is required in .env'));
  process.exit(1);
}
const dnsResolvedPromise = new Promise((resolve) => {
  dns.lookup(SERVER_DOMAIN, { family: 4 }, (err, address) => {
    if (err) {
      console.error(chalk.red(`[DNS] Failed to resolve ${SERVER_DOMAIN}: ${err.message}`));
      resolve(null);
    } else {
      resolvedServerIP = address;
      console.log(chalk.green(`[DNS] Resolved ${SERVER_DOMAIN} to ${resolvedServerIP}`));
      resolve(address);
    }
  });
});

// ---- OPENAI ANTI-DETECTION CONFIG ----
const PM2_NAME = process.env.name || 'bot';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const ENABLE_AI_CHAT = process.env.ENABLE_AI_CHAT === 'true'; // opt-in; requires OPENAI_API_KEY
const AI_CHAT_MIN_INTERVAL = 2 * 60 * 60 * 1000; // 2 hours minimum between AI chats
const AI_CHAT_MAX_INTERVAL = 4 * 60 * 60 * 1000; // 4 hours maximum between AI chats
const AI_CHAT_INITIAL_DELAY_MIN = 1 * 60 * 60 * 1000; // 1 hour minimum after AFK
const AI_CHAT_INITIAL_DELAY_MAX = 2 * 60 * 60 * 1000; // 2 hours maximum after AFK

// ---- OPTIMIZATION FLAGS ----
// Set these in .env to reduce CPU usage for large bot farms
const ENABLE_GRADIENT = process.env.ENABLE_GRADIENT === 'true'; // Disable rainbow text (CPU heavy)
const ENABLE_CHAT_WEBHOOK = process.env.ENABLE_CHAT_WEBHOOK !== 'false'; // Batch webhooks
const ENABLE_PING_TRACKING = process.env.ENABLE_PING_TRACKING === 'true'; // Disable per-packet ping
const LOG_LEVEL = process.env.LOG_LEVEL || 'info'; // 'debug', 'info', 'warn', 'error'
const DEBUG_IP = process.env.DEBUG_IP === 'true'; // Only check IP when debugging
const ENABLE_MONITOR = process.env.ENABLE_MONITOR !== 'false'; // Pool monitoring intervals
const MEMORY_CYCLE_MINUTES = parseInt(process.env.MEMORY_CYCLE_MINUTES) || 500; // Memory cycle restart (default 180min)

// ---- DEBUG TPA MODE ----
// When enabled, skips all workflows and just TPAs to the specified username on spawn
// Useful for testing player_auth_input physics and connection stability
const DEBUG_TPA_MODE = process.env.DEBUG_TPA_MODE === 'true';
// DEBUG_BREAK / DEBUG_PLACE are subordinate to DEBUG_TPA_MODE: they each enable
// a specific test workflow that runs once after the bot's debug TPA lands.
// DEBUG_BREAK=true → run the block-farm break loop (legacy behaviour).
// DEBUG_PLACE=true → run the /shop end-stone buy and place-in-all-directions test.
// Default both to true so existing setups keep working out of the box.
const DEBUG_BREAK = process.env.DEBUG_BREAK !== 'false';
const DEBUG_PLACE = process.env.DEBUG_PLACE === 'true';
// DEBUG_TOTEM=true → run the /shop totem buy + /sell workflow before BREAK/PLACE.
// Independent of BREAK/PLACE; defaults to TRUE so existing setups still trigger it.
const DEBUG_TOTEM = process.env.DEBUG_TOTEM !== 'false';
const DEBUG_TPA_USERNAME = process.env.DEBUG_TPA_USERNAME || '';
const DEBUG_AUTH_INPUT = process.env.DEBUG_AUTH_INPUT === 'true';
const JUMP_STATE = process.env.JUMP_STATE !== 'false'; // Enable jumping on AFK by default

// ---- AFK BANDWIDTH THROTTLING ----
// Target TPS for player_auth_input when bot is in stable AFK (in lobby, idle, no workflow).
// Base rate is 20 TPS (50ms tick). Lower = less outbound bandwidth, but anti-cheat may
// flag rates below ~5 TPS. Safe range: 5-20. Default 10 (skip every other tick).
// Bots NOT in stable AFK (lootInProgress, awaitingTeleport, killRespawn, workflows, etc.)
// always send at the full 20 TPS regardless of this setting.
const AFK_AUTH_INPUT_TPS = Math.min(20, Math.max(2, parseInt(process.env.AFK_AUTH_INPUT_TPS, 10) || 10));
const AFK_AUTH_INPUT_SKIP_MODULO = Math.max(1, Math.round(20 / AFK_AUTH_INPUT_TPS));
// Bedrock batching interval (ms). Higher = packets coalesced into fewer encrypted RakNet
// datagrams = less per-packet RakNet/UDP/SOCKS5 overhead and lower outbound packet count.
// Default 100 (current). Raise to 150-250 for additional bandwidth savings on AFK-heavy farms.
const AFK_BATCHING_INTERVAL = Math.min(500, Math.max(20, parseInt(process.env.AFK_BATCHING_INTERVAL, 10) || 100));

// ---- STATS GRIND MODE ----
// Bots in "unready" state run a grind cycle: /rtp nether -> break nearby blocks ->
// place blocks -> (optionally) buy 5 totems -> /kill, then loop until deaths_target hit.
// Time-of-day window forces ALL bots into grind mode (resets ready flag, restarts them).
const STATS_GRIND_ENABLED = process.env.STATS_GRIND_ENABLED !== 'false';
const GRIND_NIGHT_START = Math.min(24, Math.max(0, parseInt(process.env.GRIND_NIGHT_START, 10) || 23));
const GRIND_NIGHT_END = Math.min(24, Math.max(0, parseInt(process.env.GRIND_NIGHT_END, 10) || 3));
// GRIND_NIGHT_ALWAYS=true bypasses the time-of-day gate entirely (24/7 grind).
// Handy for debug/testing without messing with timezone or VPS clock.
const GRIND_NIGHT_ALWAYS = process.env.GRIND_NIGHT_ALWAYS === 'true';
const GRIND_DEATHS_MIN = Math.max(1, parseInt(process.env.GRIND_DEATHS_MIN, 10) || 30);
const GRIND_DEATHS_MAX = Math.max(GRIND_DEATHS_MIN, parseInt(process.env.GRIND_DEATHS_MAX, 10) || 50);
const GRIND_BLOCK_RADIUS = Math.min(8, Math.max(2, parseInt(process.env.GRIND_BLOCK_RADIUS, 10) || 4));
const GRIND_BREAK_DELAY_MS = Math.max(100, parseInt(process.env.GRIND_BREAK_DELAY_MS, 10) || 2500);
const GRIND_BREAK_CONFIRM_POLL_MS = Math.max(50, parseInt(process.env.GRIND_BREAK_CONFIRM_POLL_MS, 10) || 150);
const GRIND_MAX_BREAK_ATTEMPTS = Math.max(5, parseInt(process.env.GRIND_MAX_BREAK_ATTEMPTS, 10) || 60);
// Per-pass break budget for the DEBUG_BREAK flow (random between MIN and MAX inclusive).
const DEBUG_BREAK_MIN = Math.max(1, parseInt(process.env.MIN_BREAK, 10) || 40);
const DEBUG_BREAK_MAX = Math.max(DEBUG_BREAK_MIN, parseInt(process.env.MAX_BREAK, 10) || 200);
const DEBUG_PLACE_MIN = Math.max(1, parseInt(process.env.MIN_PLACE, 10) || 5);
const DEBUG_PLACE_MAX = Math.max(DEBUG_PLACE_MIN, parseInt(process.env.MAX_PLACE, 10) || 10);
// TOGGLE_PICKAXEBUY: when explicitly set to "false" the bot will not even
// attempt to open /ah for a diamond pickaxe — it goes straight to bare-handed
// breaking. Default is true so existing behavior is preserved for users who
// don't set the variable.
const TOGGLE_PICKAXEBUY = String(process.env.TOGGLE_PICKAXEBUY ?? 'true').toLowerCase() !== 'false';
const GRIND_BLOCK_WHITELIST = (process.env.GRIND_BLOCK_WHITELIST ||
  // Overworld
  'grass_block,dirt,coarse_dirt,podzol,rooted_dirt,sand,red_sand,gravel,short_grass,tall_grass,fern,large_fern,dandelion,poppy,oak_leaves,oak_log,spruce_log,birch_log,jungle_log,dark_oak_log,acacia_log,cherry_log,cherry_leaves,spruce_leaves,birch_leaves,jungle_leaves,dark_oak_leaves,acacia_leaves,oak_planks,spruce_planks,birch_planks,' +
  // Nether (default /rtp nether dimension)
  'netherrack,nether_wart_block,warped_wart_block,crimson_nylium,warped_nylium,soul_sand,soul_soil,crimson_stem,warped_stem,stripped_crimson_stem,stripped_warped_stem,crimson_planks,warped_planks,shroomlight,glowstone,crimson_roots,warped_roots,nether_sprouts,weeping_vines,twisting_vines,basalt,blackstone'
).split(',').map(s => s.trim()).filter(Boolean);
const GRIND_BLOCK_WHITELIST_SET = new Set(GRIND_BLOCK_WHITELIST);
const DEBUG_GRIND = process.env.DEBUG_GRIND === 'true';
// Sniff server packets relevant to block breaking/placing/interaction
// (level_event, animate, block_event, etc.) — useful for capturing what a
// real player's break sequence looks like from the server.
const DEBUG_PACKET_SNIFF = process.env.DEBUG_PACKET_SNIFF === 'true';

// ---- PAY REDISTRIBUTION ----
// When a bot's scoreboard balance exceeds 100k, /pay (balance - PAY_RETAIN_AMOUNT) to
// another bot with low balance. Receiver does the same on next tick, forming a chain.
const PAY_REDISTRIBUTE_ENABLED = process.env.PAY_REDISTRIBUTE_ENABLED !== 'false';
const PAY_RETAIN_AMOUNT = Math.max(0, parseInt(process.env.PAY_RETAIN_AMOUNT, 10) || 100000);
const PAY_BALANCE_THRESHOLD = Math.max(PAY_RETAIN_AMOUNT, parseInt(process.env.PAY_BALANCE_THRESHOLD, 10) || 100000);
// PAY_RECEIVER_MAX_BALANCE: bots with at least this balance are skipped as
// /pay receivers. User wanted senders to only fund 0-80k bots, leaving the
// 80k-100k+ range untouched, so the default is 80k.
const PAY_RECEIVER_MAX_BALANCE = Math.max(0, parseInt(process.env.PAY_RECEIVER_MAX_BALANCE, 10) || 80000);
// Default tick lowered to 10s — combined with the cascade re-tick below this
// gets money spread across all bots within ~30-60s instead of 5+ minutes.
const PAY_TICK_MS = Math.max(5000, parseInt(process.env.PAY_TICK_MS, 10) || 10000);
// After any /pay is sent we schedule a fresh tick a short time later so the
// receiver can immediately forward the surplus to another < threshold bot.
// Cascades stop naturally when every online bot is at/above PAY_RETAIN_AMOUNT.
const PAY_CASCADE_DELAY_MS = Math.max(1000, parseInt(process.env.PAY_CASCADE_DELAY_MS, 10) || 3000);
const PAY_PER_BOT_COOLDOWN_MS = Math.max(2000, parseInt(process.env.PAY_PER_BOT_COOLDOWN_MS, 10) || 8000);
const PAY_MAX_PER_TICK = Math.max(1, parseInt(process.env.PAY_MAX_PER_TICK, 10) || 10);
const PAY_MIN_AMOUNT = Math.max(0, parseInt(process.env.PAY_MIN_AMOUNT, 10) || 10000);

// Format a gamertag for in-game mention: "Mike Cawz2" -> ".Mike_Cawz2".
// ---- /rtp COOLDOWN GATE + COMMAND POOL + PERSISTENCE ----
// Donut's anti-cheat flags accounts that spam /rtp. We enforce a per-bot
// cooldown (default 1 HOUR between sends) AND rotate through a pool of
// /rtp destinations so the traffic doesn't look like a tight `/rtp nether`
// spam loop. RTP_COMMAND_POOL is comma-separated, picked randomly each
// call. Override either var via .env.
//
// The cooldown timestamp is PERSISTED to rtp_state.db keyed by gamertag so
// a process restart / mid-cycle disconnect can't reset it. On reconnect the
// bot hydrates _lastRtpNetherAt from the DB and resumes grinding at the
// current location — it will NOT send a fresh /rtp until the full
// RTP_NETHER_COOLDOWN_MS has elapsed since the previous one.
const RTP_NETHER_COOLDOWN_MS = Math.max(0, parseInt(process.env.RTP_NETHER_COOLDOWN_MS, 10) || 60 * 60 * 1000);

// rtp_state.db setup is initialised LATER in this file, after the
// sqlite3 module has been required (search "RTP_STATE_DB_PATH"). The
// helper functions below are HOISTED (function declarations), so we
// reference them up here in markRtpSent / sendRtpNetherGated without
// the temporal-dead-zone issue. The DB itself is created at module
// init time, before any /rtp send actually happens.
const rtpStateCache = new Map(); // username (lowercased) -> last_rtp_at (ms)
// Forward-declared so the gate functions above can reference them.
// Bodies are assigned in the post-sqlite3 setup block below.
let rtpStateDb = null;
function persistRtpState(username, lastRtpAt, lastCmd) {
  if (!rtpStateDb || !username) return;
  const key = String(username).toLowerCase();
  rtpStateCache.set(key, lastRtpAt);
  rtpStateDb.run(
    `INSERT INTO rtp_state (username, last_rtp_at, last_cmd, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(username) DO UPDATE SET last_rtp_at = excluded.last_rtp_at, last_cmd = excluded.last_cmd, updated_at = CURRENT_TIMESTAMP`,
    [username, lastRtpAt, lastCmd || null],
    (err) => {
      if (err) console.error(chalk.red(`[DB] Failed to persist rtp_state for ${username}: ${err.message}`));
    }
  );
}
function hydrateRtpState(botState) {
  if (!botState || !botState.minecraftUsername) return;
  const key = String(botState.minecraftUsername).toLowerCase();
  const persisted = rtpStateCache.get(key);
  if (!persisted) return;
  const current = botState._lastRtpNetherAt || 0;
  if (persisted > current) {
    botState._lastRtpNetherAt = persisted;
    const ageMin = ((Date.now() - persisted) / 60000).toFixed(1);
    console.log(chalk.gray(`[Bot ${botState.botNumber}] [DB] Hydrated /rtp state: last /rtp was ${ageMin} min ago`));
  }
}
function loadRtpStateCache() {
  return new Promise((resolve) => {
    if (!rtpStateDb) return resolve();
    rtpStateDb.all('SELECT username, last_rtp_at FROM rtp_state', [], (err, rows) => {
      if (err) { console.error(chalk.red(`[DB] Failed to load rtp_state: ${err.message}`)); return resolve(); }
      let n = 0;
      for (const row of rows || []) {
        if (row && row.username && Number.isFinite(row.last_rtp_at)) {
          rtpStateCache.set(String(row.username).toLowerCase(), row.last_rtp_at);
          n++;
        }
      }
      console.log(chalk.gray(`[DB] Loaded ${n} /rtp state entries from rtp_state.db`));
      resolve();
    });
  });
}
const RTP_COMMAND_POOL_RAW = process.env.RTP_COMMAND_POOL
  || '/rtp west,/rtp east,/rtp asia,/rtp eu central,/rtp eu west,/rtp oceania,/rtp nether';
const RTP_COMMAND_POOL = RTP_COMMAND_POOL_RAW.split(',').map(s => s.trim()).filter(Boolean);
function pickRtpCommand() {
  if (RTP_COMMAND_POOL.length === 0) return '/rtp nether';
  return RTP_COMMAND_POOL[Math.floor(Math.random() * RTP_COMMAND_POOL.length)];
}
function getRtpCooldownRemaining(botState) {
  if (!botState) return 0;
  const cooldown = RTP_NETHER_COOLDOWN_MS;
  if (cooldown <= 0) return 0;
  const last = botState._lastRtpNetherAt || 0;
  return Math.max(0, cooldown - (Date.now() - last));
}

// Stamp the cooldown timestamp WITHOUT sending a command. Used by callsites
// that send /rtp via the raw `sendChatCommand` path (e.g. kill-respawn,
// death-respawn) so the timestamp still counts toward the gate even though
// they don't go through `sendRtpNetherGated`. Call this RIGHT BEFORE the
// raw send so a follow-up gated send sees the cooldown.
function markRtpSent(botState, cmd) {
  if (!botState) return;
  const now = Date.now();
  botState._lastRtpNetherAt = now;
  if (cmd) botState._lastRtpCommand = cmd;
  persistRtpState(botState.minecraftUsername, now, cmd || null);
}

async function sendRtpNetherGated(botState, client, label = '', opts = {}) {
  if (!client || !botState) return false;
  // Backward compat: legacy callsites pass the explicit command as the 4th
  // positional argument (string). Detect and remap.
  let explicitCommand = null;
  let skipIfCooldown = false;
  let bypassCooldown = false;
  if (typeof opts === 'string') {
    explicitCommand = opts;
  } else if (opts && typeof opts === 'object') {
    explicitCommand = opts.explicitCommand || null;
    skipIfCooldown = !!opts.skipIfCooldown;
    bypassCooldown = !!opts.bypassCooldown;
  }
  const remaining = bypassCooldown ? 0 : getRtpCooldownRemaining(botState);
  if (remaining > 0) {
    const sec = Math.ceil(remaining / 1000);
    if (skipIfCooldown) {
      console.log(chalk.yellow(`[Bot ${botState.botNumber}] /rtp skipped — cooldown ${sec}s remaining (${label || 'no-label'})`));
      return false;
    }
    console.log(chalk.yellow(`[Bot ${botState.botNumber}] /rtp cooldown — waiting ${sec}s before send${label ? ` (${label})` : ''}`));
    const sleepStart = Date.now();
    while ((Date.now() - sleepStart) < remaining) {
      if (botState.isShuttingDown || botState.isRestarting) return false;
      await new Promise(r => setTimeout(r, Math.min(1000, remaining - (Date.now() - sleepStart))));
    }
  }
  if (botState.isShuttingDown || botState.isRestarting) return false;
  const cmd = explicitCommand || pickRtpCommand();
  const now = Date.now();
  // Stamp BEFORE the send so any synchronous follow-up sees the cooldown
  // active, and any error in sendChatCommand still consumes the slot
  // (anti-cheat counts the attempt regardless of network success).
  botState._lastRtpNetherAt = now;
  botState._lastRtpCommand = cmd;
  // Persist the stamp so a disconnect right after this call can't grant a
  // free second /rtp on reconnect — the next session hydrates this and
  // continues grinding at the current location.
  persistRtpState(botState.minecraftUsername, now, cmd);
  try { botState.sendChatCommand(client, cmd); } catch (_) { return false; }
  return true;
}

function formatBedrockMention(name) {
  if (!name) return '';
  const trimmed = String(name).trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\s+/g, '_');
  return normalized.startsWith('.') ? normalized : '.' + normalized;
}

// ---- DEBUG BEDLOOT MODE ----
// When enabled, bot does normal workflow first, then after reaching AFK state
// it triggers the bedloot (auto-loot) flow for testing
const DEBUG_BEDLOOT_MODE = process.env.DEBUG_BEDLOOT_MODE === 'true';
const CHAT_LOGGING = process.env.CHAT_LOGGING === 'true';

// ---- DISCONNECT DIAGNOSTICS ----
// Track disconnect reasons, event-loop lag, and detect mass disconnect waves
const DISCONNECT_DIAGNOSTICS_ENABLED = process.env.DISCONNECT_DIAGNOSTICS !== 'false';
const DISCONNECT_WINDOW_MS = 30000; // 30s window for burst detection

// Disconnect reason buckets with timestamps
const disconnectBuckets = {
  server_kick: [],      // Server-sent kick_disconnect with message
  server_disconnect: [], // Server disconnect packet (RakNet reason)
  timeout_handshake: [], // Connect timed out during handshake
  timeout_inplay: [],    // Timeout while in-game
  error_auth: [],        // Auth errors (429, 401, invalid_grant)
  error_parse: [],       // Packet parse errors
  error_compression: [], // Compression errors
  error_network: [],     // Network/socket errors
  policy_max_accounts: [], // "max number of accounts online"
  policy_provider: [],   // "internet provider" block
  close_unknown: [],     // close event with no prior reason
  banned: [],            // Ban detected
  memory_cycle: [],      // Scheduled memory cycle restart
  workflow_timeout: [],  // Workflow timeouts (sell, afk, loot)
  other: [],             // Uncategorized
};

// Event-loop lag tracking
let lastEventLoopCheck = Date.now();
let eventLoopLagMs = 0;
let eventLoopLagMax30s = 0;
const eventLoopLagHistory = []; // { ts, lag } entries for correlation

function updateEventLoopLag() {
  const now = Date.now();
  const expected = 1000; // 1s interval
  const actual = now - lastEventLoopCheck;
  eventLoopLagMs = Math.max(0, actual - expected);
  lastEventLoopCheck = now;
  
  if (eventLoopLagMs > 50) {
    eventLoopLagHistory.push({ ts: now, lag: eventLoopLagMs });
    // Keep only last 60 entries (1 minute of significant lags)
    if (eventLoopLagHistory.length > 60) eventLoopLagHistory.shift();
  }
  
  // Update 30s max
  const cutoff30s = now - 30000;
  const recent = eventLoopLagHistory.filter(e => e.ts > cutoff30s);
  eventLoopLagMax30s = recent.length > 0 ? Math.max(...recent.map(e => e.lag)) : 0;
}

// Start event-loop lag monitoring
setInterval(updateEventLoopLag, 1000);

// Strip Minecraft color codes (§X)
function stripColorCodes(str) {
  if (!str) return '';
  return String(str).replace(/§[0-9a-fk-or]/gi, '').trim();
}

// Classify and record a disconnect
function recordDisconnect(bucket, botNumber, reason) {
  if (!DISCONNECT_DIAGNOSTICS_ENABLED) return;
  const now = Date.now();
  const entry = { ts: now, botNumber, reason, eventLoopLag: eventLoopLagMs };
  
  if (disconnectBuckets[bucket]) {
    disconnectBuckets[bucket].push(entry);
    // Keep only last 30s
    const cutoff = now - DISCONNECT_WINDOW_MS;
    disconnectBuckets[bucket] = disconnectBuckets[bucket].filter(e => e.ts > cutoff);
  }
}

// Get disconnect stats for the last 30s
function getDisconnectStats() {
  const now = Date.now();
  const cutoff = now - DISCONNECT_WINDOW_MS;
  const stats = {};
  let total = 0;
  
  for (const [bucket, entries] of Object.entries(disconnectBuckets)) {
    const recent = entries.filter(e => e.ts > cutoff);
    if (recent.length > 0) {
      stats[bucket] = recent.length;
      total += recent.length;
    }
  }
  
  return { total, buckets: stats, eventLoopLagMax30s };
}

// Build a human-readable disconnect reason from all available data
function buildDisconnectReason(source, data = {}) {
  const { err, packet, username, wasSpawned, phase } = data;
  let reason = '';
  let bucket = 'other';
  
  // Priority 1: Server kick with message
  if (source === 'kick_disconnect' && packet?.message) {
    const msg = stripColorCodes(typeof packet.message === 'string' ? packet.message : JSON.stringify(packet.message));
    reason = `Server kick: ${msg}`;
    
    // Classify for bucket
    const msgLower = msg.toLowerCase();
    if (msgLower.includes('banned') || msgLower.includes('ban id') || msgLower.includes('alt limit')) {
      bucket = 'banned';
    } else if (msgLower.includes('max number of accounts') || msgLower.includes('max accounts')) {
      bucket = 'policy_max_accounts';
    } else if (msgLower.includes('internet provider') || msgLower.includes('provider')) {
      bucket = 'policy_provider';
    } else {
      bucket = 'server_kick';
    }
    return { reason, bucket };
  }
  
  // Priority 2: Server disconnect packet with reason/message
  if (source === 'disconnect' && packet) {
    const msg = packet.message ? stripColorCodes(typeof packet.message === 'string' ? packet.message : JSON.stringify(packet.message)) : '';
    const rakReason = packet.reason !== undefined ? packet.reason : '';
    
    if (msg) {
      const msgLower = msg.toLowerCase();
      if (msgLower.includes('banned') || msgLower.includes('ban id') || msgLower.includes('alt limit')) {
        return { reason: `Server disconnect (banned): ${msg}`, bucket: 'banned' };
      } else if (msgLower.includes('max number of accounts') || msgLower.includes('max accounts')) {
        return { reason: `Server disconnect: ${msg}`, bucket: 'policy_max_accounts' };
      } else if (msgLower.includes('internet provider') || msgLower.includes('provider')) {
        return { reason: `Server disconnect: ${msg}`, bucket: 'policy_provider' };
      }
      reason = `Server disconnect: ${msg}`;
    } else if (rakReason !== '') {
      reason = `Server disconnect (RakNet reason=${rakReason})`;
    } else {
      reason = 'Server disconnect (no message)';
    }
    return { reason, bucket: 'server_disconnect' };
  }
  
  // Priority 3: Error events
  if (source === 'error' && err) {
    const errMsg = err.message || String(err);
    const errMsgLower = errMsg.toLowerCase();
    
    // Classify error type
    if (errMsg.includes('Connect timed out')) {
      const phaseStr = wasSpawned ? 'in-play' : 'handshake';
      return { reason: `Timeout (${phaseStr}): ${errMsg}`, bucket: wasSpawned ? 'timeout_inplay' : 'timeout_handshake' };
    }
    if (errMsgLower.includes('429') || errMsgLower.includes('too many requests')) {
      return { reason: `Auth rate limit: ${errMsg}`, bucket: 'error_auth' };
    }
    if (errMsgLower.includes('401') || errMsgLower.includes('unauthorized') || errMsgLower.includes('invalid_grant')) {
      return { reason: `Auth error: ${errMsg}`, bucket: 'error_auth' };
    }
    if (errMsgLower.includes('service abuse')) {
      return { reason: `Auth abuse mode: ${errMsg}`, bucket: 'error_auth' };
    }
    if (errMsgLower.includes('compression') || errMsgLower.includes('inflate') || errMsgLower.includes('deflate')) {
      return { reason: `Compression error: ${errMsg}`, bucket: 'error_compression' };
    }
    if (errMsgLower.includes('sizeof') || errMsgLower.includes('write error') || errMsgLower.includes('read error') || errMsgLower.includes('protodef')) {
      return { reason: `Packet parse error: ${errMsg}`, bucket: 'error_parse' };
    }
    if (errMsgLower.includes('econnreset') || errMsgLower.includes('econnrefused') || errMsgLower.includes('socket') || errMsgLower.includes('network')) {
      return { reason: `Network error: ${errMsg}`, bucket: 'error_network' };
    }
    
    return { reason: `Error: ${errMsg}`, bucket: 'other' };
  }
  
  // Priority 4: close event (often fires after another event)
  if (source === 'close') {
    return { reason: 'Connection closed (no specific reason)', bucket: 'close_unknown' };
  }
  
  // Priority 5: Internal reasons from scheduleRestart calls
  if (source === 'internal') {
    const internalReason = data.internalReason || 'unknown';
    const reasonLower = internalReason.toLowerCase();
    
    if (reasonLower.includes('memory-cycle') || reasonLower.includes('memory_cycle')) {
      return { reason: `Memory cycle restart`, bucket: 'memory_cycle' };
    }
    if (reasonLower.includes('timeout') || reasonLower.includes('_timeout')) {
      return { reason: `Workflow timeout: ${internalReason}`, bucket: 'workflow_timeout' };
    }
    if (reasonLower.includes('connect_timeout')) {
      return { reason: `Connect timeout (60s limit reached)`, bucket: 'timeout_handshake' };
    }
    
    return { reason: internalReason, bucket: 'other' };
  }
  
  return { reason: `Unknown disconnect (source=${source})`, bucket: 'other' };
}

// Print disconnect wave summary if burst detected
let lastDisconnectSummaryTime = 0;
function checkDisconnectBurst() {
  if (!DISCONNECT_DIAGNOSTICS_ENABLED) return;
  const stats = getDisconnectStats();
  const now = Date.now();
  
  // Only print summary if 5+ disconnects in 30s window and not printed recently
  if (stats.total >= 5 && now - lastDisconnectSummaryTime > 10000) {
    lastDisconnectSummaryTime = now;
    const bucketStr = Object.entries(stats.buckets)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    console.log(chalk.red(`[Disconnect Wave] ${stats.total} disconnects in 30s: ${bucketStr} | event_loop_lag_max=${stats.eventLoopLagMax30s}ms`));
  }
}

// Periodic diagnostics summary (every 5 minutes when enabled)
// Helps validate disconnect-wave mitigation by showing trends
let diagnosticsStartTime = Date.now();
let totalDisconnectsAllTime = 0;
function printDiagnosticsSummary() {
  if (!DISCONNECT_DIAGNOSTICS_ENABLED) return;
  
  const stats = getDisconnectStats();
  const uptimeMinutes = Math.round((Date.now() - diagnosticsStartTime) / 60000);
  
  // Count all disconnects for all-time tracking
  let currentTotal = 0;
  for (const bucket of Object.values(disconnectBuckets)) {
    currentTotal += bucket.length;
  }
  
  // Only print if there have been any disconnects recently
  if (stats.total > 0 || currentTotal > 0) {
    const bucketStr = Object.entries(stats.buckets)
      .filter(([_, v]) => v > 0)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ') || 'none';
    
    console.log(chalk.cyan(`[Diagnostics] Uptime: ${uptimeMinutes}m | Last 30s: ${stats.total} disconnects (${bucketStr}) | Event-loop lag max: ${stats.eventLoopLagMax30s}ms`));
  }
}

// Start periodic diagnostics summary (every 5 minutes)
if (DISCONNECT_DIAGNOSTICS_ENABLED) {
  setInterval(printDiagnosticsSummary, 300000);
}

// Only load gradient if enabled (it's expensive to even import)
const gradient = ENABLE_GRADIENT ? require('gradient-string') : null;

// ---- CLIENT BRAND SPOOFING ----
// Realistic device profiles so each bot appears as a different client to the server
// DeviceOS: 1=Android, 2=iOS, 7=Win10, 11=NintendoSwitch, 12=Xbox
const DEVICE_PROFILES = [
  // Android (DeviceOS=1, touch input, pocket UI)
  { DeviceModel: 'Samsung Galaxy S24 Ultra', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'Samsung Galaxy S23', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'Samsung Galaxy A54', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: -1 },
  { DeviceModel: 'Google Pixel 8 Pro', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'Google Pixel 7a', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: -1 },
  { DeviceModel: 'OnePlus 12', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'Xiaomi 14', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'Xiaomi Redmi Note 13', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: -1 },
  { DeviceModel: 'OPPO Find X7', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'Motorola Edge 40', DeviceOS: 1, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: -1 },
  // iOS (DeviceOS=2, touch input, pocket UI)
  { DeviceModel: 'iPhone 15 Pro Max', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'iPhone 15 Pro', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'iPhone 15', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'iPhone 14 Pro Max', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'iPhone 14', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: -1 },
  { DeviceModel: 'iPhone 13', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: -1 },
  { DeviceModel: 'iPad Pro 12.9', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  { DeviceModel: 'iPad Air', DeviceOS: 2, CurrentInputMode: 2, DefaultInputMode: 2, UIProfile: 1, GuiScale: 0 },
  // Windows 10 (DeviceOS=7, keyboard/mouse, classic UI)
  { DeviceModel: 'HP Pavilion Gaming', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: -1 },
  { DeviceModel: 'Dell XPS 15', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: 0 },
  { DeviceModel: 'Lenovo Legion 5', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: -1 },
  { DeviceModel: 'ASUS ROG Strix', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: 0 },
  { DeviceModel: 'Acer Nitro 5', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: -1 },
  { DeviceModel: 'MSI Katana GF66', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: 0 },
  { DeviceModel: 'Custom Desktop PC', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: -1 },
  { DeviceModel: 'Surface Pro 9', DeviceOS: 7, CurrentInputMode: 1, DefaultInputMode: 1, UIProfile: 0, GuiScale: 0 },
  // Nintendo Switch (DeviceOS=11, controller, classic UI)
  { DeviceModel: 'Nintendo Switch', DeviceOS: 11, CurrentInputMode: 3, DefaultInputMode: 3, UIProfile: 0, GuiScale: -1 },
  { DeviceModel: 'Nintendo Switch', DeviceOS: 11, CurrentInputMode: 3, DefaultInputMode: 3, UIProfile: 0, GuiScale: 0 },
  // Xbox (DeviceOS=12, controller, classic UI)
  { DeviceModel: 'Xbox Series X', DeviceOS: 12, CurrentInputMode: 3, DefaultInputMode: 3, UIProfile: 0, GuiScale: -1 },
  { DeviceModel: 'Xbox Series S', DeviceOS: 12, CurrentInputMode: 3, DefaultInputMode: 3, UIProfile: 0, GuiScale: 0 },
  { DeviceModel: 'Xbox One', DeviceOS: 12, CurrentInputMode: 3, DefaultInputMode: 3, UIProfile: 0, GuiScale: -1 },
];

const LANGUAGE_CODES = ['en_US', 'en_GB', 'es_ES', 'pt_BR', 'fr_FR', 'de_DE', 'it_IT', 'nl_NL', 'pl_PL', 'ru_RU', 'ja_JP', 'ko_KR', 'zh_CN', 'tr_TR', 'sv_SE', 'da_DK', 'nb_NO', 'fi_FI'];

// Deterministic seeded random from bot number (for reproducible per-bot values)
function seededRandom(botNumber, salt) {
  const h = crypto.createHash('sha256').update(`${botNumber}-${salt}`).digest();
  return h.readUInt32BE(0) / 0xFFFFFFFF; // 0.0 - 1.0
}
function seededUUID(botNumber, salt) {
  const h = crypto.createHash('md5').update(`${salt}-${botNumber}`).digest('hex');
  return [h.slice(0,8), h.slice(8,12), '4'+h.slice(13,16), '8'+h.slice(17,20), h.slice(20,32)].join('-');
}

// Skin color palette — realistic Bedrock skin tones (used as the SkinColor "tint" field;
// purely cosmetic metadata, not actual pixel color)
const SKIN_COLORS = [
  '#ffb37b62', '#ffd5a076', '#ffe0ac69', '#ff8d5524', '#ffb07848',
  '#ffc68642', '#ffe8b98a', '#ff6b3a1f', '#ffa56c43', '#ffcf9e7b',
  '#ffd4aa78', '#ff7d4e2a', '#ffe3c4a8', '#ff5c3310', '#ffba8d6a',
  '#ffcb9a6f', '#ff94603a', '#ffa07050', '#ffd1b896', '#ff704020',
];

// Load default (vanilla persona) skin data from minecraft-data
let _defaultSkinData = null;
function getDefaultSkinData() {
  if (!_defaultSkinData) {
    try {
      _defaultSkinData = require('minecraft-data')('bedrock_1.26.0').defaultSkin;
    } catch (_) {
      _defaultSkinData = {};
    }
  }
  return _defaultSkinData;
}

// TOGGLE_SKIN=true  → load real 64x64 (or 64x32) player skin PNGs from ./skins/ and
//                     assign one deterministically per bot using classic humanoid geometry.
// TOGGLE_SKIN=false → send the unmodified default Steve persona skin (no per-bot color
//                     randomization, no hue rotation — every bot looks identical and normal).
const TOGGLE_SKIN = process.env.TOGGLE_SKIN === 'true';

// Classic humanoid geometry resource patches for 64x64 PNG skins
const CLASSIC_WIDE_RESOURCE_PATCH = Buffer.from(JSON.stringify({
  geometry: { default: 'geometry.humanoid.custom' }
})).toString('base64');
const CLASSIC_SLIM_RESOURCE_PATCH = Buffer.from(JSON.stringify({
  geometry: { default: 'geometry.humanoid.customSlim' }
})).toString('base64');

// Mojang persona templates embed this marker when referencing built‑in geometry instead of inlined JSON.
// Decodes from base64 to "1.14.0"; real clients commonly send it for classic skins via resource_patch.
const SKIN_GEOMETRY_ENGINE_VERSION_CLASSIC = 'MS4xNC4w';

/**
 * Dedicated servers propagate player appearance using the serialized Skin type (e.g. player_list).
 * Sending `player_skin` after spawn re-publishes our classic skin so spectators don't stay on presets
 * like Steve / Ari / Makena when login JWT skins are ignored.
 */
const _EMPTY_BUFFER = Buffer.alloc(0);
function sendCustomPlayerSkinPacket(client, botNumber) {
  if (!TOGGLE_SKIN || !client) return;

  const cs = getCustomSkinForBot(botNumber);
  if (!cs) return;

  let uuidStr = client.profile?.uuid;
  if (!uuidStr) return;

  const bp = getClientBrandProfile(botNumber);
  // Use pre-decoded RGBA buffer cached in pool (avoids ~21KB base64 decode per retry).
  const rgba = cs.rgba || Buffer.from(cs.b64, 'base64');
  const emptyBuf = _EMPTY_BUFFER;

  const skinSerialized = {
    skin_id: bp.SkinId,
    play_fab_id: bp.PlayFabId,
    skin_resource_pack: cs.resourcePatch,
    skin_data: { width: cs.width, height: cs.height, data: rgba },
    animations: [],
    cape_data: { width: 0, height: 0, data: emptyBuf },
    geometry_data: CLASSIC_GEOMETRY_JSON_STR,
    geometry_data_version: SKIN_GEOMETRY_ENGINE_VERSION_CLASSIC,
    animation_data: '',
    cape_id: '',
    full_skin_id: bp.SkinId,
    arm_size: bp.ArmSize,
    skin_color: bp.SkinColor,
    personal_pieces: [],
    piece_tint_colors: [],
    premium: false,
    persona: false,
    cape_on_classic: false,
    primary_user: true,
    overriding_player_appearance: true,
  };

  client.write('player_skin', {
    uuid: uuidStr,
    skin: skinSerialized,
    skin_name: bp.SkinId,
    old_skin_name: '',
    // Real Bedrock clients send is_verified=true for their OWN classic skin in player_skin.
    // Boar/Geyser respect this flag — false causes the packet to be ignored / treated as untrusted.
    is_verified: true,
  });

  console.log(chalk.gray(`[Bot ${botNumber}] player_skin resent (serialized classic skin, inline geometry)`));
}

// Load real player skin PNGs once at startup from ./skins/
let _customSkinPool = null;
function loadCustomSkinPool() {
  if (_customSkinPool !== null) return _customSkinPool;
  _customSkinPool = [];
  const skinsDir = path.join(DATA_DIR, 'skins');
  if (!fs.existsSync(skinsDir)) {
    console.log(chalk.yellow(`[Skin] ./skins/ dir not found — TOGGLE_SKIN=true requires real player skin PNGs in that directory. Falling back to default skin.`));
    return _customSkinPool;
  }
  let PNG;
  try { PNG = require('pngjs').PNG; }
  catch (_) {
    console.warn(chalk.yellow('[Skin] pngjs not installed — cannot decode custom skin PNGs. Falling back to default.'));
    return _customSkinPool;
  }
  const files = fs.readdirSync(skinsDir).filter(f => /\.png$/i.test(f)).sort();
  for (const f of files) {
    try {
      const png = PNG.sync.read(fs.readFileSync(path.join(skinsDir, f)));
      if (png.width !== 64 || (png.height !== 64 && png.height !== 32)) {
        console.warn(chalk.yellow(`[Skin] Skip ${f}: unsupported size ${png.width}x${png.height} (expected 64x64 or 64x32)`));
        continue;
      }
      let data = png.data;
      // Upgrade legacy 64x32 to 64x64 by zero-padding the bottom half
      if (png.height === 32) {
        const upgraded = Buffer.alloc(64 * 64 * 4);
        png.data.copy(upgraded, 0);
        data = upgraded;
      }
      _customSkinPool.push({ file: f, b64: data.toString('base64'), rgba: data });
    } catch (e) {
      console.warn(chalk.yellow(`[Skin] Failed to load ${f}: ${e.message}`));
    }
  }
  if (_customSkinPool.length > 0) {
    console.log(chalk.cyan(`[Skin] Loaded ${_customSkinPool.length} real player skin(s) from ./skins/`));
  } else {
    console.log(chalk.yellow(`[Skin] No valid skin PNGs found in ./skins/ — drop 64x64 player skin PNGs there. Falling back to default skin.`));
  }
  return _customSkinPool;
}

// Per-bot session token that rotates on every (re)connect attempt.
// Floodgate (Geyser) caches the first skin it sees per XUID and ignores subsequent
// uploads that share the same `SkinId`. By appending a fresh token to SkinId on
// each connect we force Floodgate to treat each reconnect as a new skin upload,
// which fixes the "first connect = custom skin, reconnect = default Alex" pattern.
const _skinSessionTokens = new Map();
function rotateSkinSessionToken(botNumber) {
  const tok = crypto.randomBytes(6).toString('hex');
  _skinSessionTokens.set(botNumber, tok);
  // Invalidate the cached brand profile so the next call rebuilds with fresh PlayFabId/SkinId.
  if (typeof _brandProfileCache !== 'undefined') _brandProfileCache.delete(botNumber);
  return tok;
}
function getSkinSessionToken(botNumber) {
  let tok = _skinSessionTokens.get(botNumber);
  if (!tok) tok = rotateSkinSessionToken(botNumber);
  return tok;
}

// Returns { b64, width, height, resourcePatch, slim } or null if no custom skin available
function getCustomSkinForBot(botNumber) {
  const pool = loadCustomSkinPool();
  if (pool.length === 0) return null;
  const entry = pool[botNumber % pool.length];
  const slim = botNumber % 3 === 0;
  return {
    file: entry.file,
    b64: entry.b64,
    rgba: entry.rgba,
    width: 64,
    height: 64,
    resourcePatch: slim ? CLASSIC_SLIM_RESOURCE_PATCH : CLASSIC_WIDE_RESOURCE_PATCH,
    slim,
  };
}

// Memoize the brand profile per (botNumber, skin-session-token). The function does
// 3 hash ops + builds a ~26KB object; was being called ~8× per connect (login skinData,
// startup log, post-spawn skin packet ×N retries, network_stack_latency handler).
// Memoizing collapses that to 1 build per connect. Cache is invalidated when the bot
// rotates its skin session token (rotateSkinSessionToken) so reconnects still get a
// fresh PlayFabId/SkinId for Floodgate.
const _brandProfileCache = new Map(); // botNumber -> { token, profile }
function _invalidateBrandProfileCache(botNumber) { _brandProfileCache.delete(botNumber); }
function getClientBrandProfile(botNumber) {
  const cached = _brandProfileCache.get(botNumber);
  const currentTok = TOGGLE_SKIN ? _skinSessionTokens.get(botNumber) : null;
  if (cached && cached.token === currentTok) return cached.profile;
  const profile = _buildClientBrandProfile(botNumber);
  _brandProfileCache.set(botNumber, { token: currentTok, profile });
  return profile;
}
function _buildClientBrandProfile(botNumber) {
  const profile = DEVICE_PROFILES[botNumber % DEVICE_PROFILES.length];
  const lang = LANGUAGE_CODES[botNumber % LANGUAGE_CODES.length];
  const defaultSkin = getDefaultSkinData();

  // Deterministic unique UUIDs per bot
  const deviceId = seededUUID(botNumber, 'device');
  const selfSignedId = seededUUID(botNumber, 'selfsigned');
  const platformOfflineId = seededUUID(botNumber, 'platformoffline');

  // PlayFabId. When TOGGLE_SKIN=true we rotate this per session so Floodgate (which
  // sometimes keys its per-XUID skin cache on PlayFabId rather than SkinId) treats
  // each reconnect as a fresh skin owner.
  let playFabId;
  if (TOGGLE_SKIN) {
    const sessionTok = getSkinSessionToken(botNumber);
    const pfRot = crypto.createHash('md5').update(`playfab-${botNumber}-${sessionTok}`).digest('hex');
    playFabId = pfRot.slice(0, 16).toLowerCase();
  } else {
    const pfHash = crypto.createHash('md5').update(`playfab-${botNumber}`).digest('hex');
    playFabId = pfHash.slice(0, 16).toLowerCase();
  }

  // Real player skin from ./skins/ pool (only when TOGGLE_SKIN=true)
  const _earlyCustomSkin = TOGGLE_SKIN ? getCustomSkinForBot(botNumber) : null;

  // Unique SkinId per bot.
  // - Custom (classic) skin: use a non-persona, non-Steve standard id keyed by the skin file
  //   so server-side skin caches don't conflict with previous persona uploads from this bot.
  // - Default persona: keep the persona-prefixed id (matches how vanilla persona clients identify).
  const skinUUID = seededUUID(botNumber, 'skin');
  let skinId;
  if (_earlyCustomSkin) {
    const skinHash = crypto.createHash('sha1').update(_earlyCustomSkin.file).digest('hex').slice(0, 12);
    const sessionTok = getSkinSessionToken(botNumber);
    skinId = `Standard_Custom_${skinHash}_${botNumber}_${sessionTok}`;
  } else {
    skinId = `persona-${skinUUID.replace(/-/g, '').slice(0, 16)}-${botNumber % 10}`;
  }

  // Varied skin color per bot
  const skinColor = SKIN_COLORS[botNumber % SKIN_COLORS.length];

  // Use the same custom skin object resolved above for the SkinId
  const customSkin = _earlyCustomSkin;

  // Arm size: when using a real custom skin, follow its slim/wide; otherwise no per-bot variation
  const armSize = customSkin ? (customSkin.slim ? 'slim' : 'wide') : 'wide';

  // ClientRandomId: large random-looking number unique per bot (real clients send ~Date.now())
  const cridHash = crypto.createHash('sha256').update(`crid-${botNumber}-${Date.now()}`).digest();
  const clientRandomId = Number(cridHash.readBigInt64BE(0) & 0x7FFFFFFFFFFFFFFFn);

  // Realistic MaxViewDistance per device type
  let maxViewDistance;
  if (profile.DeviceOS <= 2) maxViewDistance = 8 + (botNumber % 9); // Mobile: 8-16
  else if (profile.DeviceOS === 7) maxViewDistance = 16 + (botNumber % 17); // PC: 16-32
  else maxViewDistance = 10 + (botNumber % 7); // Console: 10-16

  // Realistic MemoryTier per device (0=<1.5GB, 1=<2GB, 2=<4GB, 3=<8GB, 4=8GB+)
  let memoryTier;
  if (profile.DeviceOS <= 2) memoryTier = 2 + (botNumber % 2); // Mobile: 2-3
  else if (profile.DeviceOS === 7) memoryTier = 3 + (botNumber % 2); // PC: 3-4
  else memoryTier = 2 + (botNumber % 3); // Console: 2-4

  return {
    // Device identity
    DeviceModel: profile.DeviceModel,
    DeviceOS: profile.DeviceOS,
    CurrentInputMode: profile.CurrentInputMode,
    DefaultInputMode: profile.DefaultInputMode,
    UIProfile: profile.UIProfile,
    GuiScale: profile.GuiScale,
    LanguageCode: lang,
    DeviceId: deviceId,
    ClientRandomId: clientRandomId,
    PlatformType: profile.DeviceOS === 7 ? 1 : profile.DeviceOS === 11 ? 3 : profile.DeviceOS === 12 ? 2 : 0,
    GraphicsMode: profile.DeviceOS <= 2 ? 1 : (botNumber % 3 === 0 ? 2 : 1),
    // Unique identifiers
    SelfSignedId: selfSignedId,
    PlayFabId: playFabId,
    PlatformOfflineId: platformOfflineId,
    // Skin: either a real player skin (TOGGLE_SKIN=true) or the unmodified default persona
    SkinId: skinId,
    SkinColor: skinColor,
    ArmSize: armSize,
    ...(customSkin
      ? {
          SkinData: customSkin.b64,
          SkinImageWidth: customSkin.width,
          SkinImageHeight: customSkin.height,
          SkinResourcePatch: customSkin.resourcePatch,
          // CRITICAL: Floodgate/Geyser (DonutSMP, Nethergames, CubeCraft) requires the FULL
          // geometry JSON inlined here. Empty string + relying on built-in geometry name
          // causes Floodgate's skin uploader to fail silently and fall back to the player's
          // XBL persona/preset cosmetic (red hood + yellow shirt etc.).
          SkinGeometryData: CLASSIC_GEOMETRY_DATA_B64,
          SkinGeometryDataEngineVersion: SKIN_GEOMETRY_ENGINE_VERSION_CLASSIC,
          SkinAnimationData: '',
          AnimatedImageData: [],
          PersonaSkin: false,
          PremiumSkin: false,
          PersonaPieces: [],
          PieceTintColors: [],
          CapeData: '',
          CapeId: '',
          CapeImageHeight: 0,
          CapeImageWidth: 0,
          CapeOnClassicSkin: false,
          // CRITICAL: bedrock-protocol hardcodes these to false in handshake/login.js,
          // but servers (especially with anticheat like Boar/DonutSMP) reject TrustedSkin=false
          // and substitute the player's XBL persona skin. Set both true so the server
          // accepts our classic skin instead of pulling the account's cosmetic.
          TrustedSkin: true,
          OverrideSkin: true,
        }
      : {
          SkinData: defaultSkin.SkinData,
          SkinImageWidth: defaultSkin.SkinImageWidth || 256,
          SkinImageHeight: defaultSkin.SkinImageHeight || 256,
          SkinResourcePatch: defaultSkin.SkinResourcePatch,
          SkinGeometryData: defaultSkin.SkinGeometryData,
          SkinGeometryDataEngineVersion: defaultSkin.SkinGeometryDataEngineVersion,
          AnimatedImageData: defaultSkin.AnimatedImageData,
          PersonaSkin: defaultSkin.PersonaSkin,
          PremiumSkin: defaultSkin.PremiumSkin,
          PersonaPieces: defaultSkin.PersonaPieces,
          PieceTintColors: defaultSkin.PieceTintColors,
          CapeData: defaultSkin.CapeData || '',
          CapeId: defaultSkin.CapeId || '',
          CapeImageHeight: defaultSkin.CapeImageHeight || 0,
          CapeImageWidth: defaultSkin.CapeImageWidth || 0,
          CapeOnClassicSkin: defaultSkin.CapeOnClassicSkin || false,
        }),
    // Realistic device capabilities
    MaxViewDistance: maxViewDistance,
    MemoryTier: memoryTier,
  };
}

// ---- FAULTY BOT DATABASE ----
// Path to faulty bot database (simple text file with bot numbers)
const FAULTY_BOT_DB_PATH = path.join(DATA_DIR, 'faulty_bot.db');
const faultyBots = new Set();

// Load faulty bots from database on startup
function loadFaultyBots() {
  try {
    if (fs.existsSync(FAULTY_BOT_DB_PATH)) {
      const content = fs.readFileSync(FAULTY_BOT_DB_PATH, 'utf8');
      const numbers = content
        .split(/[,\n\r\s]+/)
        .map(n => n.trim())
        .filter(n => n && !isNaN(n))
        .map(n => parseInt(n));
      
      numbers.forEach(n => faultyBots.add(n));
      console.log(chalk.yellow(`[FaultyDB] Loaded ${faultyBots.size} faulty bot(s): ${Array.from(faultyBots).sort((a,b) => a-b).join(', ')}`));
    } else {
      console.log(chalk.gray(`[FaultyDB] No faulty_bot.db found - starting fresh`));
    }
  } catch (error) {
    console.error(chalk.red(`[FaultyDB] Error loading faulty_bot.db: ${error.message}`));
  }
}

// Add a bot to the faulty database
function addFaultyBot(botNumber) {
  if (faultyBots.has(botNumber)) return; // Already marked
  
  faultyBots.add(botNumber);
  
  // Async write to avoid blocking event loop
  const line = `${botNumber}\n`;
  fs.appendFile(FAULTY_BOT_DB_PATH, line, 'utf8', (err) => {
    if (err) {
      console.error(chalk.red(`[FaultyDB] Error writing to faulty_bot.db: ${err.message}`));
    } else {
      console.log(chalk.red(`[FaultyDB] Added bot ${botNumber} to faulty database`));
    }
  });
}

// Check if MSA cache exists for a bot
function hasMsaCache(botNumber) {
  const cachePath = path.join(DATA_DIR, `.msa-cache-bedrock-${botNumber}`);
  return fs.existsSync(cachePath);
}

// ---- PRE-COMPILED REGEX PATTERNS (avoid creating new regex on each message) ----
const TEXT_PATTERNS = {
  warning: /WARNING:/,
  afkLobby: /You teleported to the ᴀꜰᴋ/,
  banned: /you are banned|you have been banned/i,
  teamChat: /Team chat is now enabled|Now chatting in team chat/,
  noTeam: /You don't have a team/,
  teamCreated: /Team created/,
  joinedTeam: /You have joined the team/,
  sellIncome: /\+\$/,
  playerChat: /^[A-Za-z0-9_]{3,16}\s/,
  // Messages to completely ignore (spam reduction)
  ignore: /✎|❈|❤|\+400 Bits from Cookie Buff!|ᴡᴇʟᴄᴏᴍᴇ ᴛᴏ ᴅᴏɴᴜᴛѕᴍᴘ|ʏᴏᴜ ᴊᴜѕᴛ ɢᴏᴛ|\[CLICK TO TELEPORT\]|Chat is paused for/
};

// ---- PACKETS TO IGNORE WHEN AFK (massive CPU reduction) ----
const AFK_IGNORED_PACKETS = new Set([
  'update_block',
  'level_event', 
  'level_sound_event',
  'spawn_particle_effect',
  'set_entity_data',
  // 'set_entity_motion', // NEEDED for knockback physics
  'move_entity_absolute',
  'move_entity_delta',
  'update_attributes',
  'mob_effect',
  'animate',
  'player_list',
  'available_commands',
  'set_time',
  'set_difficulty',
  'chunk_radius_update',
  'level_chunk',
  'network_chunk_publisher_update',
  'update_block_synced',
  'block_event',
  'actor_event',
  'add_entity',
  'remove_entity',
  'add_player',
  'add_item_actor',
  'take_item_actor',
  'move_player', // Ignore move_player when AFK (we handle it separately)
  'set_actor_data',
  // 'set_actor_motion', // NEEDED for knockback physics
  'set_health',
  'set_spawn_position',
  'respawn',
  'play_sound',
  'stop_sound',
  'game_rules_changed',
  'camera',
  'boss_event',
  'show_credits',
  'available_entity_identifiers',
  'network_settings',
  'player_skin',
  'emote_list',
  'player_fog',
  'correct_player_move_prediction',
  'item_component',
  'filter_text',
  'client_bound_debug_renderer',
  'sync_entity_property',
  'add_volume_entity',
  'remove_volume_entity',
  'dimension_data',
  'agent_action_event',
  'change_mob_property'
]);

// Boar NetworkStackLatency response: platform-dependent multiplier.
// CloudBurst applies an extra ×1000 deserialize factor for some device platforms (NintendoSwitch).
// Verified empirically: Win10/Android/iOS/Xbox → ×1M works; NintendoSwitch(OS=11) → ×1K needed.
const BOAR_LATENCY_U64_MASK = 0xFFFFFFFFFFFFFFFFn;
function boarNetworkStackLatencyReply(timestampField, deviceOs) {
  const u = BigInt(timestampField.valueOf()) & BOAR_LATENCY_U64_MASK;
  const mult = deviceOs === 11 ? 1000n : 1000000n;
  return (u * mult) & BOAR_LATENCY_U64_MASK;
}

// ---- WEBHOOK BATCHER (reduces HTTP requests by 90%+) ----
class WebhookBatcher {
  constructor() {
    this.queue = new Map();
    this.flushInterval = null;
  }
  
  start() {
    if (this.flushInterval) return;
    this.flushInterval = setInterval(() => this.flush(), 30000); // Flush every 30 seconds
  }
  
  add(webhookUrl, message, botNumber) {
    if (!webhookUrl) return;
    const key = webhookUrl;
    if (!this.queue.has(key)) {
      this.queue.set(key, []);
    }
    this.queue.get(key).push({ message, botNumber, time: Date.now() });
    
    // Auto-flush if queue gets too large
    if (this.queue.get(key).length >= 10) {
      this.flushKey(key);
    }
  }
  
  async flushKey(key) {
    const messages = this.queue.get(key);
    if (!messages || messages.length === 0) return;
    
    // Take last 10 messages max
    const toSend = messages.splice(-10);
    const combined = toSend.map(m => `[${m.botNumber === 0 ? PM2_NAME : 'Bot ' + m.botNumber}] ${m.message}`).join('\n');
    
    try {
      await axios.post(key, { content: combined.slice(0, 1900) }); // Discord limit
    } catch (_) {}
  }
  
  async flush() {
    for (const key of this.queue.keys()) {
      await this.flushKey(key);
    }
  }
  
  stop() {
    if (this.flushInterval) {
      clearInterval(this.flushInterval);
      this.flushInterval = null;
    }
    this.flush(); // Final flush
  }
}

const webhookBatcher = new WebhookBatcher();
const { v4: uuidv4 } = require('uuid');
const sqlite3 = require('sqlite3').verbose();

// SOCKS5 Proxy Support
const { checkIPThroughSocks5, checkExternalIP } = require('./ip-checker');

// Set SOCKS5 proxy config BEFORE loading bedrock-protocol
const USE_PROXY = process.env.USE_PROXY === 'true'; // Read from environment variable
// RakNet tuning: workers offload UDP I/O to a shared thread pool.
// RAKNET_WORKER_COUNT controls pool size (0 = workers off, 1-8 = shared pool).
const RAKNET_BACKEND = process.env.RAKNET_BACKEND || 'jsp-raknet';
const RAKNET_WORKER_COUNT = parseInt(process.env.RAKNET_WORKER_COUNT, 10) || 0;
const USE_RAKNET_WORKERS = RAKNET_WORKER_COUNT > 0;
if (USE_PROXY && global.__setSocks5ProxyConfig && process.env.GLOBAL_SOCKS5_PROXY) {
  const parts = String(process.env.GLOBAL_SOCKS5_PROXY).split(':');
  const proxyConfig = {
    host: parts[0],
    port: parseInt(parts[1], 10),
    username: parts.slice(2, -1).join(':'),
    password: parts[parts.length - 1]
  };
  global.__setSocks5ProxyConfig(proxyConfig);
  console.log(chalk.cyan(`[SOCKS5] Global fallback proxy: ${proxyConfig.host}:${proxyConfig.port}`));
}

// ---- HTTPS Auth Proxy Pool (per-bot, prevents Microsoft abuse detection) ----
const { AsyncLocalStorage } = require('async_hooks');
const authBotContext = new AsyncLocalStorage();

const AUTH_PROXY_POOL_RAW = process.env.AUTH_PROXY_POOL || '';
const AUTH_PROXY_POOL = AUTH_PROXY_POOL_RAW.split(',').map(s => s.trim()).filter(Boolean);

const { HttpsProxyAgent } = require('https-proxy-agent');
const nodeFetch = require('node-fetch');

// Datacenter lines in .env are SOCKS5 (e.g. :1081); HTTPS proxy on same host uses port 3129.
const DATACENTER_AUTH_HTTPS_PORT = parseInt(process.env.DATACENTER_AUTH_HTTPS_PORT, 10) || 3129;
const DATACENTER_AUTH_SOCKS_PORT = parseInt(process.env.DATACENTER_AUTH_SOCKS_PORT, 10) || 1081;

// HTTPS proxy pool — only for https://multiplayer.minecraft.net/authentication (DATACENTER1, DATACENTER2, …)
function parseDatacenterLineToHttpsProxyAgent(raw, label) {
  const s = String(raw).trim();
  if (!s) return null;
  const parts = s.split(':');
  if (parts.length < 2) return null;
  const host = parts[0];
  let port = parts[1];
  const portNum = parseInt(port, 10);
  if (portNum === DATACENTER_AUTH_SOCKS_PORT) {
    port = String(DATACENTER_AUTH_HTTPS_PORT);
  }
  let proxyUrl;
  if (parts.length >= 4) {
    const user = parts.slice(2, -1).join(':');
    const pass = parts[parts.length - 1];
    proxyUrl = `http://${user}:${pass}@${host}:${port}`;
  } else {
    proxyUrl = `http://${host}:${port}`;
  }
  try {
    return { agent: new HttpsProxyAgent(proxyUrl), label: label || `${host}:${port}` };
  } catch (e) {
    console.warn(chalk.yellow(`[AuthProxy/DC] Skip ${label}: ${e.message}`));
    return null;
  }
}

// 1:1 — Bot n uses DATACENTERn only (scans env for DATACENTER1 … DATACENTER8192)
const datacenterAuthProxiesByBotNumber = new Map();
let datacenterAuthMaxIndex = 0;
for (let i = 1; i <= 8192; i++) {
  const raw = process.env[`DATACENTER${i}`];
  if (!raw || !String(raw).trim()) continue;
  const p = parseDatacenterLineToHttpsProxyAgent(raw, `DC${i}`);
  if (p) {
    datacenterAuthProxiesByBotNumber.set(i, p);
    datacenterAuthMaxIndex = i;
  }
}

function getDatacenterAuthAgentForBot(botNumber) {
  if (datacenterAuthProxiesByBotNumber.size === 0 || botNumber == null) return null;
  return datacenterAuthProxiesByBotNumber.get(botNumber) || null;
}

function isMultiplayerMinecraftAuthenticationUrl(urlString) {
  try {
    const u = new URL(urlString);
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return u.hostname === 'multiplayer.minecraft.net' && path === '/authentication';
  } catch (_) {
    return urlString.includes('multiplayer.minecraft.net') &&
      /\/authentication(\/|\?|#|$)/.test(urlString);
  }
}

// Create an agent for each proxy in the pool
const authProxyAgents = AUTH_PROXY_POOL.map(config => {
  const parts = config.split(':');
  const [host, port, user, pass] = [parts[0], parts[1], parts.slice(2, -1).join(':'), parts[parts.length - 1]];
  const url = `http://${user}:${pass}@${host}:${port}`;
  return { agent: new HttpsProxyAgent(url), host, port, session: user.match(/session-([^-]+)/)?.[1] || '?' };
});

function getAuthAgentForBot(botNumber) {
  if (authProxyAgents.length === 0) return null;
  const startBot = parseInt(process.env.START_BOT) || 1;
  const endBot = parseInt(process.env.END_BOT) || 1;
  const totalBots = endBot - startBot + 1;
  const botsPerProxy = Math.max(1, Math.ceil(totalBots / authProxyAgents.length));
  const index = Math.floor((botNumber - startBot) / botsPerProxy);
  return authProxyAgents[Math.min(index, authProxyAgents.length - 1)];
}

// Domains that should be routed through the HTTPS proxy (auth-only)
const AUTH_PROXY_DOMAINS = [
  'xboxlive.com',
  'xbox.com',
  'minecraftservices.com',
  'minecraft.net',
  'playfabapi.com',
  'playfab.com',
  'login.live.com',
  'microsoftonline.com'
];

const _originalFetch = global.fetch;
global.fetch = async function(url, options = {}) {
  const urlString = typeof url === 'string' ? url : (url && url.href ? url.href : String(url));
  const ctx = authBotContext.getStore();
  const botNumber = ctx?.botNumber;

  if (isMultiplayerMinecraftAuthenticationUrl(urlString) && datacenterAuthProxiesByBotNumber.size > 0) {
    let dcInfo = getDatacenterAuthAgentForBot(botNumber);
    if (!dcInfo && botNumber == null) {
      const firstKey = Math.min(...datacenterAuthProxiesByBotNumber.keys());
      dcInfo = datacenterAuthProxiesByBotNumber.get(firstKey);
    }
    if (dcInfo) {
      console.log(chalk.gray(`[AuthProxy/DC] Bot ${botNumber ?? '?'} → ${dcInfo.label} | ${urlString.substring(0, 70)}`));
      return nodeFetch(url, { ...options, agent: dcInfo.agent });
    }
  }

  const shouldProxy = AUTH_PROXY_DOMAINS.some(d => urlString.includes(d));
  if (shouldProxy) {
    const proxyInfo = botNumber ? getAuthAgentForBot(botNumber) : authProxyAgents[0];
    if (proxyInfo) {
      console.log(chalk.gray(`[AuthProxy] Bot ${botNumber || '?'} → session-${proxyInfo.session} | ${urlString.substring(0, 70)}`));
      return nodeFetch(url, { ...options, agent: proxyInfo.agent });
    }
  }
  return (_originalFetch || nodeFetch)(url, options);
};

if (datacenterAuthProxiesByBotNumber.size > 0) {
  console.log(chalk.cyan(`[AuthProxy/DC] ${datacenterAuthProxiesByBotNumber.size} HTTPS proxies loaded (DATACENTER1…${datacenterAuthMaxIndex}, 1:1 Bot n→DATACENTERn, port ${DATACENTER_AUTH_SOCKS_PORT}→${DATACENTER_AUTH_HTTPS_PORT})`));
}
if (authProxyAgents.length > 0) {
  const botsPerProxy = Math.max(1, Math.ceil(((parseInt(process.env.END_BOT) || 1) - (parseInt(process.env.START_BOT) || 1) + 1) / authProxyAgents.length));
  console.log(chalk.cyan(`[AuthProxy] Pool active: ${authProxyAgents.length} proxies (~${botsPerProxy} bots each)`));
} else {
  console.log(chalk.yellow(`[AuthProxy] WARNING: No AUTH_PROXY_POOL configured, auth requests go direct`));
}

// Load bedrock-protocol AFTER proxy is configured
const bedrock = require('bedrock-protocol');
const axios = require('axios');
const { once } = require('events');
const { Authflow, Titles } = require('prismarine-auth');


// Global proxy configuration (will be set per bot)
let globalProxyConfig = null;

// readline removed - not used, saves memory

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Helper function to append ping to log messages
function withPing(botState, message) {
  if (botState.currentPing !== null) {
    return `${message} ${chalk.gray(`(${botState.currentPing}ms)`)}`;
  }
  return message;
}

const BOT_STATE_DB = path.join(DATA_DIR, 'bot_state.db');
const readinessDb = new sqlite3.Database(BOT_STATE_DB, (err) => {
  if (err) {
    console.error(chalk.red(`[DB] Failed to open bot_state.db: ${err.message}`));
  }
});

readinessDb?.serialize(() => {
  readinessDb.run(`
    CREATE TABLE IF NOT EXISTS bot_readiness (
      bot_number INTEGER PRIMARY KEY,
      ready INTEGER NOT NULL DEFAULT 0,
      ready_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) {
      console.error(chalk.red(`[DB] Failed to prepare bot_readiness table: ${err.message}`));
    }
  });
  
});

// ---- BOT BALANCE CACHE DATABASE (persistent across restarts) ----
// Snapshots every bot's last known scoreboard balance + username so we can
// /pay UNDER-THRESHOLD bots even when they're offline. When a rich bot
// logs in, it can immediately blast $PAY_RETAIN_AMOUNT to every cached
// under-threshold bot (regardless of online status — Donut's /pay works
// for offline registered players), then dump the remainder to one online
// bot. This collapses redistribution from minutes to seconds.
const BOT_BALANCE_CACHE_DB_PATH = path.join(DATA_DIR, 'bot_balance_cache.db');
const balanceCacheDb = new sqlite3.Database(BOT_BALANCE_CACHE_DB_PATH, (err) => {
  if (err) console.error(chalk.red(`[DB] Failed to open bot_balance_cache.db: ${err.message}`));
});
balanceCacheDb?.serialize(() => {
  balanceCacheDb.run(`
    CREATE TABLE IF NOT EXISTS bot_balance_cache (
      bot_number INTEGER PRIMARY KEY,
      username   TEXT,
      balance    INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) console.error(chalk.red(`[DB] Failed to prepare bot_balance_cache table: ${err.message}`));
  });
});

// In-memory mirror of the cache for sync access during pay decisions.
// Map<botNumber, { username, balance, updatedAt }>
const cachedBotBalances = new Map();

function loadBotBalanceCache() {
  return new Promise((resolve) => {
    balanceCacheDb.all('SELECT bot_number, username, balance, updated_at FROM bot_balance_cache', [], (err, rows) => {
      if (err) {
        console.error(chalk.red(`[DB] Failed to load bot_balance_cache: ${err.message}`));
        return resolve();
      }
      let n = 0;
      for (const row of rows || []) {
        if (row && row.bot_number != null) {
          cachedBotBalances.set(row.bot_number, {
            username: row.username || null,
            balance: row.balance || 0,
            updatedAt: row.updated_at,
          });
          n++;
        }
      }
      console.log(chalk.gray(`[DB] Loaded ${n} cached bot balance(s)`));
      resolve();
    });
  });
}

function persistBotBalance(botNumber, username, balance) {
  if (!balanceCacheDb) return;
  // If this bot has been permanently marked as "already seeded" by the pay
  // blast (paid 100k once and removed from cache so it can't be re-paid),
  // don't let routine scoreboard parsing silently re-insert them.
  if (paySeededBotNumbers.has(botNumber)) return;
  cachedBotBalances.set(botNumber, { username: username || null, balance: Math.max(0, balance | 0), updatedAt: new Date().toISOString() });
  balanceCacheDb.run(
    `INSERT INTO bot_balance_cache (bot_number, username, balance, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(bot_number) DO UPDATE SET username = COALESCE(excluded.username, username), balance = excluded.balance, updated_at = CURRENT_TIMESTAMP`,
    [botNumber, username || null, Math.max(0, balance | 0)],
    (err) => {
      if (err) console.error(chalk.red(`[DB] Failed to persist balance for bot ${botNumber}: ${err.message}`));
    }
  );
}

// In-memory set of bot numbers that have already received their one-time
// 100k seed from the pay blast. Populated from `pay_seed_done` on startup
// (see loadPaySeedSet). We block both `persistBotBalance` re-inserts and
// blast re-pays for these so a single bot can never be paid twice.
const paySeededBotNumbers = new Set();
const paySeededUsernames = new Set();

function removeCachedBotBalance(botNumber, username) {
  cachedBotBalances.delete(botNumber);
  paySeededBotNumbers.add(botNumber);
  if (username) paySeededUsernames.add(String(username).toLowerCase());
  if (balanceCacheDb) {
    balanceCacheDb.run('DELETE FROM bot_balance_cache WHERE bot_number = ?', [botNumber], (err) => {
      if (err) console.error(chalk.red(`[DB] Failed to delete cached balance for bot ${botNumber}: ${err.message}`));
    });
  }
  // Persistent "paid-once" marker so a process restart can't un-seed the bot.
  if (paySeedDb) {
    paySeedDb.run(
      'INSERT OR IGNORE INTO pay_seed_done (bot_number, username, seeded_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      [botNumber, username || null],
      (err) => {
        if (err) console.error(chalk.red(`[DB] Failed to mark pay_seed for bot ${botNumber}: ${err.message}`));
      }
    );
  }
}

// pay_seed_done DB — records every bot that has been paid its one-time 100k
// seed by the blast. Stored separately from bot_balance_cache.db so deleting
// the balance cache doesn't lose the "already seeded" history.
const PAY_SEED_DB_PATH = path.join(DATA_DIR, 'pay_seed.db');
const paySeedDb = new sqlite3.Database(PAY_SEED_DB_PATH, (err) => {
  if (err) console.error(chalk.red(`[DB] Failed to open pay_seed.db: ${err.message}`));
});
paySeedDb?.serialize(() => {
  paySeedDb.run(`
    CREATE TABLE IF NOT EXISTS pay_seed_done (
      bot_number INTEGER PRIMARY KEY,
      username   TEXT,
      seeded_at  DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) console.error(chalk.red(`[DB] Failed to prepare pay_seed_done table: ${err.message}`));
  });
});

function loadPaySeedSet() {
  return new Promise((resolve) => {
    if (!paySeedDb) return resolve();
    paySeedDb.all('SELECT bot_number, username FROM pay_seed_done', [], (err, rows) => {
      if (err) { console.error(chalk.red(`[DB] Failed to load pay_seed_done: ${err.message}`)); return resolve(); }
      for (const row of rows || []) {
        if (row && row.bot_number != null) paySeededBotNumbers.add(row.bot_number);
        if (row && row.username) paySeededUsernames.add(String(row.username).toLowerCase());
      }
      console.log(chalk.gray(`[DB] Loaded ${paySeededBotNumbers.size} pay-seeded bot(s)`));
      resolve();
    });
  });
}

// ---- /rtp STATE DB (persistent 1h cooldown across reconnects) ----
// See the cooldown gate at the top of the file for the helper functions
// that read/write this DB. We instantiate it here (after sqlite3 has been
// required) and the helpers above reference the module-scoped binding.
const RTP_STATE_DB_PATH = path.join(DATA_DIR, 'rtp_state.db');
rtpStateDb = new sqlite3.Database(RTP_STATE_DB_PATH, (err) => {
  if (err) console.error(chalk.red(`[DB] Failed to open rtp_state.db: ${err.message}`));
});
rtpStateDb?.serialize(() => {
  rtpStateDb.run(`
    CREATE TABLE IF NOT EXISTS rtp_state (
      username     TEXT PRIMARY KEY,
      last_rtp_at  INTEGER NOT NULL,
      last_cmd     TEXT,
      updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) console.error(chalk.red(`[DB] Failed to prepare rtp_state table: ${err.message}`));
  });
});

// ---- GRIND SCHEDULER DATABASE (afk_timer.db) ----
// Keyed by Minecraft username (gamertag) so the schedule survives bot-number
// reassignment across processes / config edits. Tracks when each bot last
// STARTED and last COMPLETED a grind cycle. The orchestrator uses this to
// enforce GRIND_INTERVAL_HOURS (default 12h) between grind cycles per bot:
//   - On spawn: if last_grind_started_at is within the cooldown window, go
//     straight to /afk instead of grinding.
//   - During /afk: a periodic timer re-checks the schedule; when the cooldown
//     elapses while AFK, the bot exits the AFK lobby (/rtp nether) and runs
//     a fresh grind cycle.
// Designed to coexist with the existing bot_readiness.db — readiness is a
// per-cycle goal (death target), this is a per-bot rate-limit.
const AFK_TIMER_DB_PATH = path.join(DATA_DIR, 'afk_timer.db');
const afkTimerDb = new sqlite3.Database(AFK_TIMER_DB_PATH, (err) => {
  if (err) console.error(chalk.red(`[DB] Failed to open afk_timer.db: ${err.message}`));
});
afkTimerDb?.serialize(() => {
  afkTimerDb.run(`
    CREATE TABLE IF NOT EXISTS grind_schedule (
      username                   TEXT PRIMARY KEY,
      last_grind_started_at      INTEGER,
      last_grind_completed_at    INTEGER,
      updated_at                 DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) console.error(chalk.red(`[DB] Failed to prepare grind_schedule table: ${err.message}`));
  });
});

// GRIND_INTERVAL_HOURS: minimum hours between successive grind cycles per
// username. Default 12 so each bot grinds roughly twice in 24h.
const GRIND_INTERVAL_HOURS = Math.max(0, parseFloat(process.env.GRIND_INTERVAL_HOURS) || 12);
const GRIND_INTERVAL_MS = Math.round(GRIND_INTERVAL_HOURS * 3600 * 1000);
// GRIND_MAX_DURATION_MIN: hard cap on how long a single grind cycle is
// allowed to run before the bot is force-exited to /afk. Default 60 min.
// Set to 0 to disable the cap.
const GRIND_MAX_DURATION_MIN = Math.max(0, parseFloat(process.env.GRIND_MAX_DURATION_MIN) || 60);
const GRIND_MAX_DURATION_MS = Math.round(GRIND_MAX_DURATION_MIN * 60 * 1000);
// How often to re-check the schedule while a bot is parked in AFK lobby.
// Cheap query (single PK lookup) so a small interval is fine.
const AFK_GRIND_POLL_MS = Math.max(30_000, parseInt(process.env.AFK_GRIND_POLL_MS, 10) || 300_000);

function getLastGrindStart(username) {
  return new Promise((resolve) => {
    if (!username) return resolve(0);
    afkTimerDb.get('SELECT last_grind_started_at FROM grind_schedule WHERE username = ?', [username], (err, row) => {
      if (err) {
        console.error(chalk.red(`[DB] Failed to read grind_schedule for ${username}: ${err.message}`));
        return resolve(0);
      }
      resolve(row?.last_grind_started_at || 0);
    });
  });
}

function recordGrindStart(username) {
  return new Promise((resolve) => {
    if (!username) return resolve();
    const now = Date.now();
    afkTimerDb.run(
      `INSERT INTO grind_schedule (username, last_grind_started_at, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(username) DO UPDATE SET last_grind_started_at = excluded.last_grind_started_at, updated_at = CURRENT_TIMESTAMP`,
      [username, now],
      (err) => {
        if (err) console.error(chalk.red(`[DB] Failed to record grind start for ${username}: ${err.message}`));
        resolve();
      }
    );
  });
}

function recordGrindComplete(username) {
  return new Promise((resolve) => {
    if (!username) return resolve();
    const now = Date.now();
    afkTimerDb.run(
      `INSERT INTO grind_schedule (username, last_grind_completed_at, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(username) DO UPDATE SET last_grind_completed_at = excluded.last_grind_completed_at, updated_at = CURRENT_TIMESTAMP`,
      [username, now],
      (err) => {
        if (err) console.error(chalk.red(`[DB] Failed to record grind complete for ${username}: ${err.message}`));
        resolve();
      }
    );
  });
}

// Decide whether the bot is allowed to start a grind cycle right now.
//
// Schedule shape:
//   [0, GRIND_MAX_DURATION_MS) since last grind start  → ALLOWED (resume).
//     The cycle was started <1h ago but the bot is back at spawn (disconnect /
//     restart / crash mid-cycle). We're still inside the original 1h grind
//     window, so resume grinding rather than parking in AFK.
//   [GRIND_MAX_DURATION_MS, GRIND_INTERVAL_MS) since last start → DENIED (AFK).
//     The cycle's duration cap has been hit (or the bot completed it early)
//     and the 12h cool-down hasn't elapsed — go AFK and wait.
//   [GRIND_INTERVAL_MS, ∞) since last start → ALLOWED (fresh cycle).
//     12h+ since last grind start; queue up another grind run.
//   No record at all → ALLOWED.
async function isGrindAllowedFor(username) {
  if (GRIND_INTERVAL_MS <= 0) return true;
  const last = await getLastGrindStart(username);
  if (!last) return true;
  const elapsed = Date.now() - last;
  if (GRIND_MAX_DURATION_MS > 0 && elapsed < GRIND_MAX_DURATION_MS) return true;
  return elapsed >= GRIND_INTERVAL_MS;
}

// ---- TOTEM BUY/SELL DATABASE (one-shot per bot lifetime, separate file) ----
// Each bot may only run the /shop totem buy + /sell once. Keyed by Minecraft
// USERNAME (gamertag) rather than bot_number so the schedule survives bot
// reassignment, config edits, or process restarts that may renumber bots.
// The table is migrated lazily: the old PRIMARY KEY column (bot_number) is
// kept for back-compat but a new `username` column is added and a unique
// index is created so isTotemDone/markTotemDone can read/write either key.
const TOTEM_BUYSELL_DB_PATH = path.join(DATA_DIR, 'totem_buysell.db');
const totemBuysellDb = new sqlite3.Database(TOTEM_BUYSELL_DB_PATH, (err) => {
  if (err) console.error(chalk.red(`[DB] Failed to open totem_buysell.db: ${err.message}`));
});
totemBuysellDb?.serialize(() => {
  totemBuysellDb.run(`
    CREATE TABLE IF NOT EXISTS totem_buysell_done (
      bot_number INTEGER,
      username   TEXT,
      done       INTEGER NOT NULL DEFAULT 0,
      done_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) console.error(chalk.red(`[DB] Failed to prepare totem_buysell_done table: ${err.message}`));
  });
  // Add username column for old installs (no-op if it already exists).
  totemBuysellDb.run(`ALTER TABLE totem_buysell_done ADD COLUMN username TEXT`, (err) => {
    if (err && !/duplicate column/i.test(err.message)) {
      console.error(chalk.red(`[DB] Failed to add username column: ${err.message}`));
    }
  });
  // Unique index on username so ON CONFLICT(username) works.
  totemBuysellDb.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_totem_buysell_username ON totem_buysell_done(username) WHERE username IS NOT NULL`, (err) => {
    if (err) console.error(chalk.red(`[DB] Failed to create username index: ${err.message}`));
  });
});

// Look up by username first, then fall back to bot_number for legacy rows.
function isTotemDone(botNumber, username) {
  return new Promise((resolve) => {
    const onResult = (err, row) => {
      if (err) {
        console.error(chalk.red(`[DB] Failed to load totem_done for ${username || `bot ${botNumber}`}: ${err.message}`));
        return resolve(false);
      }
      resolve(!!(row && row.done));
    };
    if (username) {
      totemBuysellDb.get('SELECT done FROM totem_buysell_done WHERE username = ?', [username], (err, row) => {
        if (err || !row) {
          // Fallback to bot_number for legacy rows that pre-date the migration.
          if (botNumber != null) {
            return totemBuysellDb.get('SELECT done FROM totem_buysell_done WHERE bot_number = ?', [botNumber], onResult);
          }
          return onResult(err, row);
        }
        onResult(null, row);
      });
    } else if (botNumber != null) {
      totemBuysellDb.get('SELECT done FROM totem_buysell_done WHERE bot_number = ?', [botNumber], onResult);
    } else {
      resolve(false);
    }
  });
}

function markTotemDone(botNumber, username) {
  return new Promise((resolve) => {
    // Prefer keying by username. If we have one, UPSERT on username; the
    // bot_number column is still populated so old tooling that scans by
    // bot_number can still find the row.
    if (username) {
      // We can't reliably use `ON CONFLICT(username)` here because the
      // unique index on `username` is partial (`WHERE username IS NOT NULL`)
      // — SQLite refuses to match a partial index as a conflict target
      // ("ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE
      // constraint"). Emulate upsert with UPDATE-then-INSERT instead: it
      // doesn't need the index to be non-partial and works on every SQLite
      // build we ship with.
      totemBuysellDb.run(
        `UPDATE totem_buysell_done SET done = 1, bot_number = COALESCE(?, bot_number), done_at = CURRENT_TIMESTAMP WHERE username = ?`,
        [botNumber ?? null, username],
        function (err) {
          if (err) {
            console.error(chalk.red(`[DB] Failed to mark totem_done for ${username}: ${err.message}`));
            return resolve();
          }
          if (this.changes > 0) return resolve();
          totemBuysellDb.run(
            `INSERT INTO totem_buysell_done (bot_number, username, done, done_at) VALUES (?, ?, 1, CURRENT_TIMESTAMP)`,
            [botNumber ?? null, username],
            (err2) => {
              if (err2) console.error(chalk.red(`[DB] Failed to mark totem_done for ${username}: ${err2.message}`));
              resolve();
            }
          );
        }
      );
    } else if (botNumber != null) {
      // No username available — fall back to keying by bot_number. This row
      // won't have a unique key (the original PK was dropped during the
      // migration to a username-first schema) so callers should always
      // prefer to pass a username.
      totemBuysellDb.run(
        `INSERT INTO totem_buysell_done (bot_number, done, done_at) VALUES (?, 1, CURRENT_TIMESTAMP)`,
        [botNumber],
        (err) => {
          if (err) console.error(chalk.red(`[DB] Failed to mark totem_done for bot ${botNumber}: ${err.message}`));
          resolve();
        }
      );
    } else {
      resolve();
    }
  });
}

// ---- PLAYER VISIBILITY DATABASE (separate from sell workflow) ----
const PLAYER_VISIBILITY_DB = path.join(DATA_DIR, 'player_visibility.db');
const visibilityDb = new sqlite3.Database(PLAYER_VISIBILITY_DB, (err) => {
  if (err) {
    console.error(chalk.red(`[DB] Failed to open player_visibility.db: ${err.message}`));
  }
});

visibilityDb?.serialize(() => {
  visibilityDb.run(`
    CREATE TABLE IF NOT EXISTS player_visibility (
      bot_number INTEGER PRIMARY KEY,
      visibility_off INTEGER NOT NULL DEFAULT 0,
      set_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) {
      console.error(chalk.red(`[DB] Failed to prepare player_visibility table: ${err.message}`));
    }
  });
});

function isBotReady(botNumber) {
  return new Promise((resolve) => {
    readinessDb.get('SELECT ready FROM bot_readiness WHERE bot_number = ?', [botNumber], (err, row) => {
      if (err) {
        console.error(chalk.red(`[DB] Failed to load readiness for bot ${botNumber}: ${err.message}`));
        return resolve(false);
      }
      resolve(!!(row && row.ready));
    });
  });
}

function markBotReady(botNumber) {
  return new Promise((resolve, reject) => {
    readinessDb.run(
      `INSERT INTO bot_readiness (bot_number, ready, ready_at)
       VALUES (?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(bot_number) DO UPDATE SET ready = 1, ready_at = CURRENT_TIMESTAMP`,
      [botNumber],
      (err) => {
        if (err) {
          console.error(chalk.red(`[DB] Failed to mark bot ${botNumber} as ready: ${err.message}`));
          return reject(err);
        }
        resolve();
      }
    );
  });
}

function unmarkBotReady(botNumber) {
  return new Promise((resolve, reject) => {
    readinessDb.run(
      `INSERT INTO bot_readiness (bot_number, ready, ready_at)
       VALUES (?, 0, CURRENT_TIMESTAMP)
       ON CONFLICT(bot_number) DO UPDATE SET ready = 0, ready_at = CURRENT_TIMESTAMP`,
      [botNumber],
      (err) => {
        if (err) {
          console.error(chalk.red(`[DB] Failed to unmark bot ${botNumber}: ${err.message}`));
          return reject(err);
        }
        resolve();
      }
    );
  });
}

// ---- TIME-OF-DAY GRIND MODE ----
// Bots run a stats-grind cycle while it's `night` (default 23:00-03:00 local) regardless
// of ready status. Outside that window ready bots stay /afk.
function getCurrentGrindMode() {
  if (!STATS_GRIND_ENABLED) return 'afk';
  if (GRIND_NIGHT_ALWAYS) return 'grind';
  const h = new Date().getHours();
  const start = GRIND_NIGHT_START;
  const end = GRIND_NIGHT_END;
  // Window may wrap midnight (e.g. start=23, end=3)
  const isNight = start < end ? (h >= start && h < end) : (h >= start || h < end);
  return isNight ? 'grind' : 'afk';
}

let lastEnforcedMode = null;
async function enforceGrindMode() {
  if (!STATS_GRIND_ENABLED) return;
  const mode = getCurrentGrindMode();
  if (mode === lastEnforcedMode) return; // Only act on transitions
  const prev = lastEnforcedMode;
  lastEnforcedMode = mode;
  console.log(chalk.cyan(`[GrindMode] Mode transition: ${prev || 'init'} -> ${mode} (hour=${new Date().getHours()})`));

  if (mode !== 'grind') return; // No forced action when entering AFK window

  // Night started: kick any ready bot into a fresh grind cycle by clearing ready
  // flag and scheduling a restart. New process start will re-enter grind workflow.
  let kicked = 0;
  for (const [botNum, state] of botInstances) {
    if (!state || !state.client) continue;
    if (state.isShuttingDown || state.isRestarting) continue;
    if (!state.isReady) continue; // Already in grind / not-yet-ready
    try {
      await unmarkBotReady(botNum);
      state.isReady = false;
      kicked++;
      try { state.scheduleRestart('night_grind_window'); } catch (_) {}
    } catch (_) {}
  }
  if (kicked > 0) console.log(chalk.cyan(`[GrindMode] Cleared ready flag + restarted ${kicked} bots for night grind`));
}

// Check on startup so the very first batch picks the right mode
lastEnforcedMode = null;
setTimeout(() => { enforceGrindMode().catch(() => {}); }, 5000);
// Re-check every 60s for transitions
setInterval(() => { enforceGrindMode().catch(() => {}); }, 60_000);

// ---- CHAT & PARTICLES DATABASE (separate from player visibility) ----
const CHAT_PARTICLES_DB = path.join(DATA_DIR, 'chat_particles.db');
const chatParticlesDb = new sqlite3.Database(CHAT_PARTICLES_DB, (err) => {
  if (err) {
    console.error(chalk.red(`[DB] Failed to open chat_particles.db: ${err.message}`));
  }
});

chatParticlesDb?.serialize(() => {
  chatParticlesDb.run(`
    CREATE TABLE IF NOT EXISTS chat_particles (
      bot_number INTEGER PRIMARY KEY,
      chat_off INTEGER NOT NULL DEFAULT 0,
      particles_off INTEGER NOT NULL DEFAULT 0,
      set_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) {
      console.error(chalk.red(`[DB] Failed to prepare chat_particles table: ${err.message}`));
    }
  });
});

// Check if bot has already disabled chat + particles
function isChatParticlesOff(botNumber) {
  return new Promise((resolve) => {
    chatParticlesDb.get('SELECT chat_off, particles_off FROM chat_particles WHERE bot_number = ?', [botNumber], (err, row) => {
      if (err) {
        console.error(chalk.red(`[DB] Failed to check chat_particles for bot ${botNumber}: ${err.message}`));
        return resolve(false);
      }
      resolve(!!(row && row.chat_off && row.particles_off));
    });
  });
}

// Mark bot as having chat + particles off
function markChatParticlesOff(botNumber) {
  return new Promise((resolve, reject) => {
    chatParticlesDb.run(
      `INSERT INTO chat_particles (bot_number, chat_off, particles_off, set_at)
       VALUES (?, 1, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(bot_number) DO UPDATE SET chat_off = 1, particles_off = 1, set_at = CURRENT_TIMESTAMP`,
      [botNumber],
      (err) => {
        if (err) {
          console.error(chalk.red(`[DB] Failed to mark chat_particles for bot ${botNumber}: ${err.message}`));
          return reject(err);
        }
        console.log(chalk.green(`[Bot ${botNumber}] ✓ Chat OFF + Particles OFF saved to database`));
        resolve();
      }
    );
  });
}

// Check if bot has already set player visibility off
function isPlayerVisibilityOff(botNumber) {
  return new Promise((resolve) => {
    visibilityDb.get('SELECT visibility_off FROM player_visibility WHERE bot_number = ?', [botNumber], (err, row) => {
      if (err) {
        console.error(chalk.red(`[DB] Failed to check player_visibility for bot ${botNumber}: ${err.message}`));
        return resolve(false);
      }
      resolve(!!(row && row.visibility_off));
    });
  });
}

// Mark bot as having player visibility off
function markPlayerVisibilityOff(botNumber) {
  return new Promise((resolve, reject) => {
    visibilityDb.run(
      `INSERT INTO player_visibility (bot_number, visibility_off, set_at)
       VALUES (?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(bot_number) DO UPDATE SET visibility_off = 1, set_at = CURRENT_TIMESTAMP`,
      [botNumber],
      (err) => {
        if (err) {
          console.error(chalk.red(`[DB] Failed to mark player_visibility for bot ${botNumber}: ${err.message}`));
          return reject(err);
        }
        console.log(chalk.green(`[Bot ${botNumber}] ✓ Player visibility OFF saved to database`));
        resolve();
      }
    );
  });
}

// ---- BOT RANGE CONFIGURATION ----
// Read from environment variables (set by Docker) or use defaults
const START_BOT = parseInt(process.env.START_BOT) || 1;
const END_BOT = parseInt(process.env.END_BOT) || 1;
const TOTAL_BOTS = END_BOT - START_BOT + 1;
const START_DELAY_MS = 950; // Shortened 4x (auth uses proxy, low rate-limit risk)
const RESTART_DELAY_MS = 15000;

console.log(chalk.green(`[Config] Running bots ${START_BOT} to ${END_BOT} (${TOTAL_BOTS} total bots)`));

// ---- AFK Group Configuration ----
function getAfkCommand(botNumber) {
  // Server now uses GUI-based AFK system
  return `/afk`;
}

// ---- Account configuration ----
function getAccountConfig(botNumber) {
  // Use fixed label so cache files can be easily swapped by renaming directories
  const accountLabel = process.env[`MSA_LABEL_${botNumber}`] || MSA_CACHE_LABEL;
  const cacheFolder = path.join(DATA_DIR, `.msa-cache-bedrock-${botNumber}`);
  
  // Get the actual email from ACCOUNT{N} for authentication
  const accountKey = `ACCOUNT${botNumber}`;
  const accountString = process.env[accountKey];
  let email = accountLabel;
  
  if (accountString && accountString.includes('@') && accountString.includes(':')) {
    email = accountString.split(':')[0].trim();
  }
  
  // Logging moved to createBedrockClient for cleaner output
  
  return {
    label: accountLabel,
    email: email,
    cacheFolder: cacheFolder
  };
}

// ---- Auth Cache Status Checker ----
// Check if cached tokens exist and are valid before connecting
function checkAuthCacheStatus(botNumber, cacheFolder) {
  const crypto = require('crypto');
  const label = MSA_CACHE_LABEL;
  const hash = crypto.createHash('sha1').update(label ?? '', 'binary').digest('hex').substr(0, 6);
  
  const liveCache = path.join(cacheFolder, `${hash}_live-cache.json`);
  const xblCache = path.join(cacheFolder, `${hash}_xbl-cache.json`);
  const keypairFile = path.join(cacheFolder, `${hash}_keypair.json`);
  
  let msaAccessValid = false;
  let msaRefreshExists = false;
  let xblValid = false;
  let keypairExists = false;
  
  try {
    if (fs.existsSync(liveCache)) {
      const data = JSON.parse(fs.readFileSync(liveCache, 'utf8'));
      if (data.token) {
        // Check access token validity
        if (data.token.obtainedOn && data.token.expires_in) {
          const remaining = (data.token.obtainedOn + data.token.expires_in * 1000) - Date.now();
          msaAccessValid = remaining > 1000;
        }
        // Check if refresh token exists (can silently refresh without device code)
        msaRefreshExists = !!data.token.refresh_token;
      }
    }
  } catch (_) {}
  
  try {
    if (fs.existsSync(xblCache)) {
      const data = JSON.parse(fs.readFileSync(xblCache, 'utf8'));
      for (const key of Object.keys(data)) {
        if (data[key] && data[key].expiresOn) {
          xblValid = new Date(data[key].expiresOn) > new Date();
          if (xblValid) break;
        }
      }
    }
  } catch (_) {}
  
  try { keypairExists = fs.existsSync(keypairFile); } catch (_) {}
  
  const msaStatus = msaAccessValid ? '✓' : (msaRefreshExists ? '↻' : '✗');
  
  if ((msaAccessValid || msaRefreshExists) && xblValid && keypairExists) {
    // Silent — fast reconnect is the normal case, logged in startup line
  } else if ((msaAccessValid || msaRefreshExists) && keypairExists) {
    console.log(chalk.yellow(`[Bot ${botNumber}] AUTH: MSA:${msaStatus} XBL:✗ Key:✓ — refreshing Xbox`));
  } else if (msaAccessValid || msaRefreshExists) {
    console.log(chalk.yellow(`[Bot ${botNumber}] AUTH: MSA:${msaStatus} XBL:✗ Key:✗ — new keypair`));
  } else {
    console.log(chalk.red(`[Bot ${botNumber}] AUTH: No cached tokens — full auth required`));
  }
  
  return { msaAccessValid, msaRefreshExists, xblValid, keypairExists };
}

// ---- Webhook functions ----
async function sendToGiveupWebhook(message) {
  const giveupWebhook = process.env.giveupwebhook;
  if (!giveupWebhook) return;
  try {
    await axios.post(giveupWebhook, { content: message });
    console.log('Giveup notification sent to webhook.');
  } catch (error) {
    console.error('Error sending giveup notification to webhook:', error);
  }
}

async function ChatLogsToWebhook(message, botNumber) {
  if (!ENABLE_CHAT_WEBHOOK) return;
  const urlfor5 = process.env.smp;
  if (!urlfor5) return;
  // Use batcher instead of direct HTTP call
  webhookBatcher.add(urlfor5, message, botNumber);
}

async function logToWebhook(message, botNumber) {
  const webhookUrl = process.env.WEBHOOK_URL;
  if (!webhookUrl) return;
  try {
    await axios.post(webhookUrl, { content: `[${botNumber === 0 ? PM2_NAME : 'Bot ' + botNumber}] ${message}` });
  } catch (error) {
    // Silently fail
  }
}

async function sendBannedNotification(botNumber, reason) {
  const bannedWebhook = process.env.bannedwebhook;
  if (!bannedWebhook) return;
  
  const containerNum = Math.ceil(botNumber / 5);
  const message = `:rotating_light: Bot ${botNumber} (container ${containerNum}) has been banned. Reason: ${reason}`;
  
  try {
    await axios.post(bannedWebhook, { content: message });
    console.log(chalk.red(`[Bot ${botNumber}] Ban notification sent to webhook`));
  } catch (error) {
    console.error(chalk.red(`[Bot ${botNumber}] Error sending ban notification:`), error.message);
  }
}

async function sendNoItemsWebhook(botNumber) {
  const afkNoItemsWebhook = process.env.afknoitems;
  if (!afkNoItemsWebhook) return;
  
  const containerNum = Math.ceil(botNumber / 5);
  const message = `Bot ${botNumber} (container ${containerNum}) has no items. Deleting the account cache...`;
  
  try {
    await axios.post(afkNoItemsWebhook, { content: message });
    console.log(chalk.yellow(`[Bot ${botNumber}] No items notification sent to webhook`));
  } catch (error) {
    console.error(chalk.red(`[Bot ${botNumber}] Error sending no items notification:`), error.message);
  }
}

// ---- OpenAI Chat Generation (Anti-Detection) ----
async function generateAIChat() {
  if (!OPENAI_API_KEY || !ENABLE_AI_CHAT) return null;
  
  try {
    const response = await axios.post('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-4o-mini', // Cheapest model
      messages: [{ 
        role: 'user', 
        content: 'Generate ONE short casual Minecraft chat message (1-8 words) as if you are a real player on a Bedrock survival server. Vary the style randomly between these types: tpa offers ("tp for loot", "tpa for free stuff"), trading ("selling 64 diamonds 50k", "buying spawners dm me"), pvp ("1v1 me no pearls", "diamond pvp anyone"), flexing ("just got a netherite set", "finally hit 100k shards"), random reactions ("bruh", "lol", "gg", "wait what", "yo"), asking questions ("how do i get to spawn", "wheres the shop"), short callouts ("raid at coords", "griefer near base"), or general small talk ("this server is fire", "im so bored rn", "just vibing"). Use all lowercase. No emojis. No quotes. Just output the raw message. Never start with "anyone".'
      }],
      max_tokens: 30,
      temperature: 0.9
    }, {
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 10000
    });
    
    if (response.data?.choices?.[0]?.message?.content) {
      let message = response.data.choices[0].message.content.trim();
      // Remove quotes if present
      message = message.replace(/^["']|["']$/g, '');
      // Limit length
      if (message.length > 100) message = message.substring(0, 100);
      return message;
    }
  } catch (error) {
    console.log(chalk.gray(`[AI] Chat generation failed: ${error.message}`));
  }
  return null;
}

// ---- Settings Bandwidth Optimization Workflow ----
// Opens /settings once and clicks 5 toggles to reduce bandwidth:
// - Slot 18: Player Visibility OFF (stops player_skin, add_player, move_player packets)
// - Slot 0: Public Chat OFF (stops chat packets)
// - Slot 10: Totem Particles OFF (stops particle packets)
// - Slot 20: TPA Confirm Menus OFF (skips TPA confirm GUI popup)
// - Slot 35: Quiet Spawn OFF (stops spawn messages)
// Runs BEFORE /afk so the GUI loads quickly (AFK lobby is laggy).
// Returns a Promise that resolves when settings are done (or after retries exhausted).

// Helper: extract item display name from bedrock-protocol typed NBT structure
function getItemName(item) {
  try {
    const name = item?.extra?.nbt?.nbt?.value?.display?.value?.Name?.value;
    if (name) return stripMinecraftFormat(name);
  } catch (_) {}
  return item?.network_id ? `id:${item.network_id}` : 'empty';
}

// Helper: extract lore lines from bedrock-protocol typed NBT structure
function getItemLore(item) {
  try {
    const lore = item?.extra?.nbt?.nbt?.value?.display?.value?.Lore?.value?.value;
    if (Array.isArray(lore)) return lore;
  } catch (_) {}
  return [];
}

// Helper: strip ALL Minecraft formatting codes (§ followed by any character)
function stripMinecraftFormat(str) {
  return str.replace(/§./g, '');
}

// Helper: check if an item's NBT lore says "Currently: ON" (needs to be turned OFF)
function isSettingCurrentlyOn(item) {
  for (const line of getItemLore(item)) {
    if (stripMinecraftFormat(line).includes('Currently: ON')) return true;
  }
  return false;
}

// Helper: check if an item's NBT lore says "Currently: OFF"
function isSettingCurrentlyOff(item) {
  for (const line of getItemLore(item)) {
    if (stripMinecraftFormat(line).includes('Currently: OFF')) return true;
  }
  return false;
}

// Helper: get clean lore text from item for logging
function getSettingStatus(item) {
  for (const line of getItemLore(item)) {
    const clean = stripMinecraftFormat(line);
    if (clean.includes('Currently:')) return clean.trim();
  }
  return 'unknown';
}

async function checkAndSetBandwidthSettings(botState, client) {
  // Only check once per session
  if (botState.bandwidthSettingsChecked) return;
  if (botState.lootInProgress) return; // Skip during loot workflow
  botState.bandwidthSettingsChecked = true;
  
  // Check if already set in database
  const visibilityOff = await isPlayerVisibilityOff(botState.botNumber);
  const chatParticlesOff = await isChatParticlesOff(botState.botNumber);
  
  if (visibilityOff && chatParticlesOff) {
    console.log(chalk.gray(`[Bot ${botState.botNumber}] Bandwidth settings already configured`));
    return;
  }
  
  console.log(chalk.cyan(`[Bot ${botState.botNumber}] Setting up bandwidth optimization (visibility/chat/particles OFF)...`));
  
  await sleep(2000);
  
  botState.settingsRetryCount = 0;
  botState.performingSettingsWorkflow = true; // Prevent /afk during settings
  
  // Retry loop - up to 3 attempts
  while (botState.settingsRetryCount < 3) {
    if (botState.isShuttingDown || botState.isRestarting || botState.lootInProgress) return;
    
    // Close any existing open window first
    try { client.queue('container_close', { window_id: 'first', server: false }); } catch (_) {}
    await sleep(1000);
    
    // Send /settings and wait for GUI handler to complete (or timeout)
    const result = await new Promise((resolve) => {
      botState.settingsResolve = resolve;
      botState.waitingForSettingsGui = true;
      botState.sendChatCommand(client, '/settings');
      
      // Timeout after 30 seconds
      if (botState.settingsRetryTimer) clearTimeout(botState.settingsRetryTimer);
      botState.settingsRetryTimer = setTimeout(() => {
        if (botState.waitingForSettingsGui) {
          botState.waitingForSettingsGui = false;
          resolve('timeout');
        }
      }, 30000);
    });
    
    if (botState.settingsRetryTimer) {
      clearTimeout(botState.settingsRetryTimer);
      botState.settingsRetryTimer = null;
    }
    botState.settingsResolve = null;
    
    if (result === 'done') {
      return;
    }
    
    // Timeout - retry
    botState.settingsRetryCount++;
    if (botState.settingsRetryCount < 3) {
      console.log(chalk.yellow(`[Bot ${botState.botNumber}] Settings GUI timeout (retry #${botState.settingsRetryCount})`));
    }
  }
  
  console.log(chalk.red(`[Bot ${botState.botNumber}] Settings GUI timeout - giving up after 3 retries`));
  botState.performingSettingsWorkflow = false;
}

// ---- Human Behavior Simulation (Anti-Detection) ----
// Makes bots look like real AFK players instead of automated clients.
// Each bot gets unique timing based on botNumber so they don't all act in sync.

function randBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ---- Continuous player_auth_input (mimics real Bedrock client) ----
// Real clients send player_auth_input every tick (20 TPS = 50ms).
// This gives the bot server-side physics (gravity, etc.) and looks legitimate.
// Starts immediately on spawn, NOT only when AFK.
// OPTIMIZATION: When in stable AFK lobby (not looting/teleporting), skip every other tick
// to reduce load from 20 TPS to 10 TPS per bot.
//
// NOTE: Why direct bots cannot "stay ingame without keepalives" (unlike relay upstream):
// - A relay proxy maintains TWO connections: downstream (client→relay) and upstream (relay→server).
//   The relay can keep upstream alive even if downstream disconnects.
// - A direct bot IS the client endpoint. There's no proxy maintaining the connection.
// - Minecraft Bedrock servers require continuous player_auth_input packets (~1-20 TPS minimum).
// - RakNet transport also requires keepalive handling.
// - If we stop sending packets, the server will timeout and disconnect the bot.
// - The practical solution is fast disconnect detection + smooth reconnect (what we do).
// Reusable per-bot auth_input templates. We mutate fields in place each tick
// instead of allocating ~50 fields × 8 nested objects × 200 bots × 20 TPS = ~80k
// object allocations/sec. This was a major contributor to event-loop CPU + GC.
//
// Note on safety: bedrock-protocol's protodef encoder reads the object synchronously
// inside client.queue(), so mutating the template after the call would be wrong —
// but we only mutate *before* calling queue() each tick, so it's safe.
function _makeAuthInputTemplate() {
  return {
    ascend: false, descend: false, north_jump: false, jump_down: false,
    sprint_down: false, change_height: false, jumping: false,
    auto_jumping_in_water: false, sneaking: false, sneak_down: false,
    up: false, down: false, left: false, right: false,
    up_left: false, up_right: false, want_up: false, want_down: false,
    want_down_slow: false, want_up_slow: false, sprinting: false,
    ascend_block: false, descend_block: false, sneak_toggle_down: false,
    persist_sneak: true,
    start_sprinting: false, stop_sprinting: false,
    start_sneaking: false, stop_sneaking: false,
    start_swimming: false, stop_swimming: false,
    start_jumping: false, start_gliding: false, stop_gliding: false,
    item_interact: false, block_action: false, item_stack_request: false,
    handled_teleport: false,
    emoting: false, missed_swing: false,
    start_crawling: false, stop_crawling: false,
    start_flying: false, stop_flying: false,
    received_server_data: false, client_predicted_vehicle: false,
    paddling_left: false, paddling_right: false,
    block_breaking_delay_enabled: true,
    horizontal_collision: false,
    vertical_collision: false,
    down_left: false, down_right: false,
    start_using_item: false,
    camera_relative_movement_enabled: false,
    rot_controlled_by_move_direction: false,
    start_spin_attack: false, stop_spin_attack: false,
    hotbar_only_touch: false,
    jump_released_raw: false, jump_pressed_raw: false, jump_current_raw: false,
    sneak_released_raw: false, sneak_pressed_raw: false, sneak_current_raw: false,
  };
}

const _DEG2RAD = Math.PI / 180;

function startAuthInput(botState, client) {
  if (botState.authInputInterval) return; // Already running

  let tickCounter = 0n;
  let skipCounter = 0;

  // Per-bot template objects, allocated once. We mutate `inputData` and
  // `authInputPacket` in-place each tick to avoid per-tick allocations.
  const inputData = _makeAuthInputTemplate();
  const authInputPacket = {
    pitch: 0,
    yaw: 0,
    position: { x: 0, y: 0, z: 0 },
    move_vector: { x: 0, z: 0 },
    head_yaw: 0,
    input_data: inputData,
    input_mode: 'touch',
    play_mode: 'screen',
    interaction_model: 'touch',
    interact_rotation: { x: 0, z: 0 },
    tick: 0n,
    delta: { x: 0, y: 0, z: 0 },
    analogue_move_vector: { x: 0, z: 0 },
    camera_orientation: { x: 0, y: 0, z: 0 },
    raw_move_vector: { x: 0, z: 0 },
  };
  
  // Minecraft Bedrock physics constants
  const GRAVITY = 0.08;           // blocks/tick² downward
  const TERMINAL_VEL = 3.92;      // max fall speed (blocks/tick)
  const DRAG = 0.98;              // horizontal velocity multiplier per tick (air)
  const GROUND_DRAG = 0.6;        // horizontal velocity multiplier per tick (ground)
  const JUMP_VELOCITY = 0.42;     // blocks/tick upward (standard Minecraft jump)
  
  // Physics state
  let velX = 0, velY = 0, velZ = 0;
  let onGround = true;
  let pendingTeleportAck = false;
  let jumpHeld = false;           // Simulates holding spacebar (continuous jump)
  let prevJumpHeld = false;       // Track previous tick's jumpHeld for release edge detection
  let lastSentPos = { x: botState.pos.x, y: botState.pos.y, z: botState.pos.z };
  let knockbackUntil = 0; // Timestamp until which we ignore move_player corrections
  const KNOCKBACK_GRACE_MS = 300; // Ignore move_player for this long after knockback

  // Debug telemetry (guarded by DEBUG_AUTH_INPUT env flag)
  let debugLastSendTick = 0n;
  let debugLastError = '';
  let debugSendCount = 0;
  let debugFailCount = 0;
  if (DEBUG_AUTH_INPUT) {
    botState._authInputDebugInterval = setInterval(() => {
      console.log(chalk.gray(`[Bot ${botState.botNumber}] AUTH_INPUT tick=${debugLastSendTick} sent=${debugSendCount} fail=${debugFailCount} onGround=${onGround} pendingTP=${pendingTeleportAck} pos=(${botState.pos.x.toFixed(1)},${botState.pos.y.toFixed(1)},${botState.pos.z.toFixed(1)}) vel=(${velX.toFixed(2)},${velY.toFixed(2)},${velZ.toFixed(2)})${debugLastError ? ' lastErr=' + debugLastError : ''}`));
    }, 5000);
  }

  // Expose jump hold control on botState for external use (AFK actions, debug mode)
  botState.setJumpHeld = (held) => { jumpHeld = held; };

  // Expose on-ground forcing. The Bedrock server applies a flat 5× mining
  // speed penalty if isOnGround() is false (see Geyser's getPlayerDestroySpeed).
  // While farming blocks we KNOW the bot is on a floor block — force-tell the
  // server, otherwise breaks take 5× longer (and that's compounded with any
  // mining_fatigue debuff the server may apply).
  botState.setForceOnGround = (force) => {
    botState._forceOnGround = !!force;
    if (force) {
      onGround = true;
      velY = 0;
    }
  };

  botState.authInputInterval = setInterval(() => {
    if (botState.isShuttingDown) return;
    
    // Adaptive cadence: when in stable AFK lobby, throttle to AFK_AUTH_INPUT_TPS (default 10).
    // Bots actively doing workflow (loot, teleport, settings, respawn) stay at full 20 TPS.
    // This reduces outbound bandwidth and CPU load significantly for large bot farms.
    const isStableAfk = botState.isInAfkLobby && !botState.lootInProgress && 
                        !botState.awaitingAfkTeleport && !botState.performingSettingsWorkflow &&
                        !botState.killRespawnInProgress && !pendingTeleportAck;
    // Never skip when we have pending block actions to ship — those rely on
    // riding the next auth-input packet.
    const hasPendingBlockActions = botState._pendingBlockActions && botState._pendingBlockActions.length > 0;
    if (isStableAfk && !hasPendingBlockActions) {
      skipCounter++;
      // Send 1 of every AFK_AUTH_INPUT_SKIP_MODULO ticks (e.g. modulo=4 → 5 TPS).
      if (skipCounter % AFK_AUTH_INPUT_SKIP_MODULO !== 0) {
        return; // Skip this packet
      }
    } else if (skipCounter !== 0) {
      skipCounter = 0; // Reset when not in stable AFK
    }
    
    try {
      // Handle teleport ack: don't apply physics, just send ack and assume on ground
      let deltaX, deltaY, deltaZ;
      let jumpStartedThisTick = false;
      
      if (pendingTeleportAck) {
        // Teleport ack tick: don't move, don't apply physics, assume on ground
        deltaX = 0; deltaY = 0; deltaZ = 0;
        velX = 0; velY = 0; velZ = 0;
        onGround = true; // Assume teleport landed us on ground
      } else if (botState._forceOnGround) {
        // Block farming: force on_ground=true so server doesn't apply the
        // 5× airborne mining penalty.
        //
        // CRITICAL — Geyser's BedrockMovePlayer.java derives isOnGround as:
        //   isOnGround = vertical_collision && lastTickEndVelocity.y < 0
        // We must therefore ship a NEGATIVE delta.y, not zero. Zero would mean
        // "wasn't trying to fall" and Geyser would refuse to mark us on-ground.
        // Real Bedrock clients always send the gravity-tick value here while
        // standing on solid ground (the ground's collision then clamps the
        // position, but the *delta* is still the pre-collision negative Y).
        deltaX = 0;
        deltaY = -0.0784; // gravity × drag = 0.08 × 0.98
        deltaZ = 0;
        velX = 0; velY = 0; velZ = 0;
        onGround = true;
      } else {
        // Normal tick: handle jump and physics
        
        // Handle jump ("hold space" state machine)
        if (jumpHeld && onGround) {
          // Start a new jump: apply velocity
          velY = JUMP_VELOCITY;
          onGround = false;
          jumpStartedThisTick = true;
        }

        // Step 1: Update position using CURRENT velocity (pre-gravity)
        // Real client sends position = old_pos + velocity BEFORE gravity/drag
        botState.pos.x += velX;
        botState.pos.y += velY;
        botState.pos.z += velZ;

        // Void safety
        if (botState.pos.y < -64) {
          botState.pos.y = -64;
          velY = 0;
        }

        // Step 2: Apply gravity + drag AFTER position update
        // Gravity (applied every airborne tick, INCLUDING jump start tick)
        if (!onGround) {
          velY -= GRAVITY;
          if (velY < -TERMINAL_VEL) velY = -TERMINAL_VEL;
          // Vertical drag (real client applies 0.98 drag to Y velocity)
          velY *= DRAG;
        }

        // Horizontal drag
        const dragFactor = onGround ? GROUND_DRAG : DRAG;
        velX *= dragFactor;
        velZ *= dragFactor;
        if (Math.abs(velX) < 0.003) velX = 0;
        if (Math.abs(velZ) < 0.003) velZ = 0;

        // Step 3: Delta = post-gravity/drag velocity (matches real client)
        deltaX = velX;
        deltaY = velY;
        deltaZ = velZ;
      }
      
      // Jump flags: simulate "holding space" like a real client (matched to packet capture)
      const jumpReleasedThisTick = prevJumpHeld && !jumpHeld;
      prevJumpHeld = jumpHeld;

      // Mutate the per-bot template instead of re-allocating ~60 fields per tick.
      inputData.jump_down = jumpHeld;
      inputData.jumping = jumpHeld;
      inputData.want_up = jumpHeld;
      inputData.start_jumping = jumpStartedThisTick;
      inputData.handled_teleport = pendingTeleportAck;
      inputData.vertical_collision = onGround;
      inputData.jump_released_raw = jumpReleasedThisTick;
      inputData.jump_pressed_raw = jumpStartedThisTick;
      inputData.jump_current_raw = jumpHeld;

      if (pendingTeleportAck) pendingTeleportAck = false;

      // Cache trig (was 4× sin/cos per tick × 200 bots × 20 TPS = 16k trig calls/sec).
      const pitchRad = botState.rot.pitch * _DEG2RAD;
      const yawRad = botState.rot.yaw * _DEG2RAD;
      const sinPitch = Math.sin(pitchRad);
      const cosPitch = Math.cos(pitchRad);
      const sinYaw = Math.sin(yawRad);
      const cosYaw = Math.cos(yawRad);

      // Mutate the packet template in-place. bedrock-protocol's protodef encoder
      // reads synchronously inside client.queue(), so this is safe.
      authInputPacket.pitch = botState.rot.pitch;
      authInputPacket.yaw = botState.rot.yaw;
      authInputPacket.position.x = botState.pos.x;
      authInputPacket.position.y = botState.pos.y;
      authInputPacket.position.z = botState.pos.z;
      authInputPacket.head_yaw = botState.rot.headYaw;
      authInputPacket.interact_rotation.x = botState.rot.pitch;
      authInputPacket.interact_rotation.z = botState.rot.headYaw;
      authInputPacket.tick = tickCounter;
      authInputPacket.delta.x = deltaX;
      authInputPacket.delta.y = deltaY;
      authInputPacket.delta.z = deltaZ;
      authInputPacket.camera_orientation.x = -sinYaw * cosPitch;
      authInputPacket.camera_orientation.y = -sinPitch;
      authInputPacket.camera_orientation.z = cosYaw * cosPitch;

      // ---- BLOCK ACTION INJECTION (1.21+ digging API) ----
      // Bedrock 1.21+ deprecated the standalone player_action packet for
      // breaks. The break sequence is now ridden on top of player_auth_input
      // via input_data.block_action=true plus a block_action array. The
      // stats-grind module pushes {action, position, face} entries onto
      // botState._pendingBlockActions; we drain them here every tick.
      let _injectedBlockActions = false;
      let _injectedSnapshot = null;
      if (botState._pendingBlockActions && botState._pendingBlockActions.length > 0) {
        inputData.block_action = true;
        authInputPacket.block_action = botState._pendingBlockActions.slice();
        _injectedBlockActions = true;
        _injectedSnapshot = authInputPacket.block_action;
      }

      // ---- ITEM TRANSACTION INJECTION (1.21+ placement API) ----
      // Bedrock 1.21+ also deprecated standalone inventory_transaction for
      // block placement. The transaction now rides on top of player_auth_input
      // via input_data.item_interact=true + a `transaction` field that
      // contains TransactionLegacy + TransactionActions + TransactionUseItem.
      let _injectedTransaction = false;
      let _injectedTxSnapshot = null;
      if (botState._pendingItemTransaction) {
        inputData.item_interact = true;
        if (botState._pendingItemTransaction.startUsing) {
          inputData.start_using_item = true;
        }
        authInputPacket.transaction = {
          legacy: { legacy_request_id: 0, legacy_transactions: undefined },
          actions: [],
          data: botState._pendingItemTransaction.data,
        };
        _injectedTransaction = true;
        _injectedTxSnapshot = botState._pendingItemTransaction;
      }

      client.queue('player_auth_input', authInputPacket);

      if (_injectedBlockActions) {
        if (botState._debugGrind) {
          const summary = _injectedSnapshot.map(a => `${a.action}@(${a.position.x},${a.position.y},${a.position.z})f${a.face}`).join(', ');
          console.log(chalk.magenta(`[Bot ${botState.botNumber}] [auth_input] tick=${tickCounter} shipped block_action: ${summary}`));
        }
        // Clear the queue and reset flags for the next tick.
        botState._pendingBlockActions.length = 0;
        inputData.block_action = false;
        authInputPacket.block_action = undefined;
      }

      if (_injectedTransaction) {
        if (botState._debugGrind) {
          const td = _injectedTxSnapshot.data;
          const bp = td.block_position;
          console.log(chalk.magenta(`[Bot ${botState.botNumber}] [auth_input] tick=${tickCounter} shipped item_interact: ${td.action_type}@(${bp.x},${bp.y},${bp.z})f${td.face} startUsing=${!!_injectedTxSnapshot.startUsing}`));
        }
        // Consume the pending transaction (one-shot).
        botState._pendingItemTransaction = null;
        inputData.item_interact = false;
        inputData.start_using_item = false;
        authInputPacket.transaction = undefined;
      }

      debugSendCount++;
      debugLastSendTick = tickCounter;
      tickCounter++;
    } catch (err) {
      debugFailCount++;
      debugLastError = (err && err.message) ? err.message.slice(0, 80) : String(err).slice(0, 80);
      if (DEBUG_AUTH_INPUT) {
        console.error(chalk.red(`[Bot ${botState.botNumber}] AUTH_INPUT error: ${debugLastError}`));
      }
    }
  }, 50); // 20 TPS — same as real Bedrock client

  // Listen for server position corrections (move_player) to update our state
  const onMovePlayer = (packet) => {
    if (!packet) return;
    // Only process our own entity's position updates
    const ourEid = botState.runtimeEntityId || 0n;
    const packetEid = packet.runtime_id != null
      ? (typeof packet.runtime_id === 'bigint' ? packet.runtime_id : BigInt(packet.runtime_id))
      : 0n;
    if (packetEid !== ourEid && ourEid !== 0n) return;

    const now = Date.now();
    const inKnockback = now < knockbackUntil;

    // Handle teleport (always accept, clears knockback)
    if (packet.mode === 'teleport') {
      if (packet.position) {
        botState.pos.x = packet.position.x;
        botState.pos.y = packet.position.y;
        botState.pos.z = packet.position.z;
        lastSentPos.x = botState.pos.x;
        lastSentPos.y = botState.pos.y;
        lastSentPos.z = botState.pos.z;
      }
      pendingTeleportAck = true;
      velX = 0; velY = 0; velZ = 0;
      onGround = false;
      knockbackUntil = 0; // Clear knockback on teleport
      if (DEBUG_AUTH_INPUT) {
        console.log(chalk.yellow(`[Bot ${botState.botNumber}] AUTH_INPUT teleport → pos=(${botState.pos.x.toFixed(1)},${botState.pos.y.toFixed(1)},${botState.pos.z.toFixed(1)})`));
      }
      return;
    }

    // Accept server position correction
    if (packet.position) {
      if (DEBUG_AUTH_INPUT && (jumpHeld || !onGround)) {
        const posDiffY = packet.position.y - botState.pos.y;
        console.log(chalk.yellow(`[Bot ${botState.botNumber}] SERVER move_player mode=${packet.mode} on_ground=${packet.on_ground} server.y=${packet.position.y.toFixed(4)} bot.y=${botState.pos.y.toFixed(4)} diff=${posDiffY.toFixed(4)}`));
      }
      botState.pos.x = packet.position.x;
      botState.pos.y = packet.position.y;
      botState.pos.z = packet.position.z;
      lastSentPos.x = botState.pos.x;
      lastSentPos.y = botState.pos.y;
      lastSentPos.z = botState.pos.z;
      // During knockback: keep velocity so knockback continues to apply
      // Outside knockback: zero horizontal velocity on correction
      if (!inKnockback) {
        velX = 0; velZ = 0;
      }
    }

    // Accept rotation
    if (packet.pitch != null) botState.rot.pitch = packet.pitch;
    if (packet.yaw != null) {
      botState.rot.yaw = packet.yaw;
      botState.rot.headYaw = packet.head_yaw || packet.yaw;
    }

    // Accept ground state
    if (packet.on_ground === true) {
      if (!onGround) velY = 0;
      onGround = true;
    } else if (packet.on_ground === false) {
      onGround = false;
    }
  };
  client.on('move_player', onMovePlayer);

  // Listen for server velocity updates (knockback, explosions, etc.)
  const onSetEntityMotion = (packet) => {
    if (!packet || !packet.velocity) return;
    const ourEid = botState.runtimeEntityId || 0n;
    const packetEid = packet.runtime_entity_id != null
      ? (typeof packet.runtime_entity_id === 'bigint' ? packet.runtime_entity_id : BigInt(packet.runtime_entity_id))
      : 0n;
    if (packetEid !== ourEid && ourEid !== 0n) return;

    // Apply knockback velocity at full strength (real client uses 1:1)
    velX = packet.velocity.x;
    velY = packet.velocity.y;
    velZ = packet.velocity.z;
    onGround = false;
    knockbackUntil = Date.now() + KNOCKBACK_GRACE_MS;
  };
  client.on('set_entity_motion', onSetEntityMotion);

  // Store cleanup references
  botState._authInputMoveHandler = onMovePlayer;
  botState._authInputMotionHandler = onSetEntityMotion;
}

function stopAuthInput(botState) {
  if (botState.authInputInterval) {
    clearInterval(botState.authInputInterval);
    botState.authInputInterval = null;
  }
  if (botState._authInputDebugInterval) {
    clearInterval(botState._authInputDebugInterval);
    botState._authInputDebugInterval = null;
  }
  if (botState.client && botState._authInputMoveHandler) {
    try { botState.client.removeListener('move_player', botState._authInputMoveHandler); } catch (_) {}
  }
  if (botState.client && botState._authInputMotionHandler) {
    try { botState.client.removeListener('set_entity_motion', botState._authInputMotionHandler); } catch (_) {}
  }
  botState._authInputMoveHandler = null;
  botState._authInputMotionHandler = null;
}

function startAfkActions(botState, client) {
  if (botState.humanSimRunning) return;
  botState.humanSimRunning = true;
  console.log(chalk.gray(`[Bot ${botState.botNumber}] Human sim ON (pos: ${botState.pos.x.toFixed(0)},${botState.pos.y.toFixed(0)},${botState.pos.z.toFixed(0)})`));

  const eid = () => botState.runtimeEntityId || (client.entityId ? (typeof client.entityId === 'bigint' ? client.entityId : BigInt(client.entityId)) : 0n);
  const alive = () => botState.humanSimRunning && botState.isInAfkLobby && !botState.isShuttingDown;

  // Helper: schedule a recurring action with random interval jitter
  const scheduleLoop = (fn, minMs, maxMs) => {
    const run = () => {
      if (!alive()) return;
      try { fn(); } catch (_) {}
      const next = randBetween(minMs, maxMs);
      const t = setTimeout(run, next);
      botState.humanSimTimers.push(t);
    };
    // Initial delay: random offset so bots don't all start together
    const initDelay = randBetween(1000, maxMs);
    const t = setTimeout(run, initDelay);
    botState.humanSimTimers.push(t);
  };

  // 1) CONTINUOUS JUMPING — simulate holding spacebar while AFK
  if (botState.setJumpHeld) {
    if (JUMP_STATE) {
      botState.setJumpHeld(true);
      console.log(chalk.cyan(`[Bot ${botState.botNumber}] AFK JUMP: setJumpHeld(true) called — continuous jumping enabled`));
    } else {
      botState.setJumpHeld(false);
      console.log(chalk.cyan(`[Bot ${botState.botNumber}] AFK JUMP: JUMP_STATE=false — jumping disabled (physics still active)`));
    }
  }

}

// ---- Schedule AI Chat After AFK ----
function scheduleAIChat(botState, client) {
  if (!ENABLE_AI_CHAT || botState.aiChatTimer) return;
  
  // Initial delay: 2-4 hours after entering AFK
  const initialDelay = Math.floor(Math.random() * (AI_CHAT_INITIAL_DELAY_MAX - AI_CHAT_INITIAL_DELAY_MIN)) + AI_CHAT_INITIAL_DELAY_MIN;
  
  const sendAIChat = async () => {
    if (!botState.isInAfkLobby || botState.isShuttingDown) return;
    
    const message = await generateAIChat();
    if (message) {
      const playerName = botState.minecraftUsername || botState.authenticatedUsername || 'Player';
      console.log(chalk.cyan(`[Bot ${botState.botNumber}] ${playerName}: ${message}`));
      
      // Send chat message via text packet (NOT command_request - that's for /commands)
      try {
        client.queue('text', {
          needs_translation: false,
          category: 'authored',
          type: 'chat',
          source_name: playerName,
          message: message,
          xuid: '',
          platform_chat_id: '',
          has_filtered_message: false
        });
      } catch (err) {
        console.log(chalk.gray(`[Bot ${botState.botNumber}] Failed to send AI chat: ${err.message}`));
      }
      
      botState.lastAiChatTime = Date.now();
    }
    
    // Schedule next AI chat (12-18 hours)
    const nextInterval = Math.floor(Math.random() * (AI_CHAT_MAX_INTERVAL - AI_CHAT_MIN_INTERVAL)) + AI_CHAT_MIN_INTERVAL;
    botState.aiChatTimer = setTimeout(sendAIChat, nextInterval);
  };
  
  // Start initial timer
  botState.aiChatTimer = setTimeout(sendAIChat, initialDelay);
}

// ---- New OTC API Functions ----
async function sendOtcToWebhook(link, botNumber) {
  const loginWebhook = process.env.loginwebhook;
  
  // First try to send to API for auto-login
  const apiSuccess = await sendOtcToAPI(link, botNumber);
  
  // Then send to webhook if configured (for manual backup)
  if (loginWebhook) {
    try {
      const message = `Bot${botNumber}: ${link}`;
      await axios.post(loginWebhook, { content: message });
      console.log(chalk.green(`[Bot ${botNumber}] OTC link also sent to webhook`));
    } catch (error) {
      console.error(chalk.red(`[Bot ${botNumber}] Error sending to webhook:`), error.message);
    }
  }
  
  if (!apiSuccess && !loginWebhook) {
    console.log(chalk.yellow(`[Bot ${botNumber}] No OTC handler configured`));
  }
}

async function sendOtcToAPI(link, botNumber) {
  try {
    // Get account from .env (ACCOUNT1=email:password)
    const accountKey = `ACCOUNT${botNumber}`;
    const accountString = process.env[accountKey];
    
    if (!accountString || !accountString.includes('@') || !accountString.includes(':')) {
      console.log(chalk.yellow(`[Bot ${botNumber}] No email:password found for API login`));
      return false;
    }
    
    const [email, password] = accountString.split(':');
    const otcCode = extractOtcCode(link);
    
    if (!otcCode) {
      console.log(chalk.yellow(`[Bot ${botNumber}] Could not extract OTC code from: ${link}`));
      return false;
    }
    
    console.log(chalk.cyan(`[Bot ${botNumber}] Starting device code authentication for ${email}...`));
    
    // Use the complete authentication function
    const authSuccess = await completeMicrosoftAuth(
      email.trim(),
      password.trim(),
      otcCode,
      botNumber
    );
    
    return authSuccess;
    
  } catch (error) {
    console.error(chalk.red(`[Bot ${botNumber}] API error:`), error.message);
    return false;
  }
}

function extractOtcCode(url) {
  try {
    // Handle cases where link is just the code
    if (url.length <= 10 && /^[A-Z0-9]+$/.test(url)) {
      return url;
    }
    
    // Extract from URL parameters
    const urlObj = new URL(url);
    const otc = urlObj.searchParams.get('otc') || 
                urlObj.searchParams.get('code') ||
                urlObj.searchParams.get('user_code');
    
    return otc;
  } catch (error) {
    // If URL parsing fails, try regex
    const match = url.match(/[?&](?:otc|code|user_code)=([A-Z0-9]+)/i);
    return match ? match[1] : null;
  }
}

// ---- IP Verification ----
async function checkCurrentIP(botNumber) {
  try {
    console.log(chalk.cyan(`[Bot ${botNumber}] Checking current IP address...`));
    const ipServices = [
      'https://api.ipify.org?format=json',
      'https://ipapi.co/json/',
      'https://ifconfig.me/all.json'
    ];
    
    let publicIP = null;
    for (const service of ipServices) {
      try {
        const response = await axios.get(service, {
          timeout: 5000
        });
        const data = response.data;
        publicIP = data.ip;
        if (publicIP) break;
      } catch (error) {
        continue;
      }
    }
    
    if (publicIP) {
      console.log(chalk.green(`[Bot ${botNumber}] Connecting through VPN IP: ${publicIP}`));
      return publicIP;
    } else {
      console.log(chalk.yellow(`[Bot ${botNumber}] Could not determine public IP`));
      return null;
    }
  } catch (error) {
    console.error(chalk.red(`[Bot ${botNumber}] Error checking IP:`), error.message);
    return null;
  }
}

// ---- Bot Instance Management ----
const botInstances = new Map();
const connectingBots = new Set(); // Track bots currently connecting (for timeout detection)
const clientToBotNumber = new Map(); // Map client instance to bot number for error tracking

// ---- GLOBAL COUNTERS (O(1) monitoring instead of Array.filter) ----
let activeBotCount = 0;
let afkBotCount = 0;
let skippedBotCount = 0;
let gaveUpBotCount = 0;

// ---- BATCHED WEBHOOKS ----
// AFK status → WEBHOOK_URL (logToWebhook)
// Shard gate  → smp webhook (ChatLogsToWebhook)
const BATCH_INTERVAL = 30000; // 30 seconds

const afkWebhookBatch = [];
let afkWebhookTimer = null;
function batchAfkWebhook(message) {
  afkWebhookBatch.push(message);
  if (!afkWebhookTimer) afkWebhookTimer = setTimeout(flushAfkWebhookBatch, BATCH_INTERVAL);
}
function flushAfkWebhookBatch() {
  afkWebhookTimer = null;
  if (afkWebhookBatch.length === 0) return;
  logToWebhook(afkWebhookBatch.splice(0).join('\n'), 0).catch(() => {});
}

// Grind-start notifications (e.g. "[Bot 59] SpicyDonut480 now grinding").
// Batched + flushed to WEBHOOK_URL every BATCH_INTERVAL ms so we don't
// spam Discord one webhook call per bot when a whole batch starts grinding
// at the same time.
const grindWebhookBatch = [];
let grindWebhookTimer = null;
function batchGrindWebhook(message) {
  grindWebhookBatch.push(message);
  if (!grindWebhookTimer) grindWebhookTimer = setTimeout(flushGrindWebhookBatch, BATCH_INTERVAL);
}
function flushGrindWebhookBatch() {
  grindWebhookTimer = null;
  if (grindWebhookBatch.length === 0) return;
  logToWebhook(grindWebhookBatch.splice(0).join('\n'), 0).catch(() => {});
}

const shardGateWebhookBatch = [];
let shardGateWebhookTimer = null;
function batchShardGateWebhook(message) {
  shardGateWebhookBatch.push(message);
  if (!shardGateWebhookTimer) shardGateWebhookTimer = setTimeout(flushShardGateWebhookBatch, BATCH_INTERVAL);
}
function flushShardGateWebhookBatch() {
  shardGateWebhookTimer = null;
  if (shardGateWebhookBatch.length === 0) return;
  ChatLogsToWebhook(shardGateWebhookBatch.splice(0).join('\n'), 0).catch(() => {});
}

// ---- SHARD TRACKING SYSTEM ----
const botShards = new Map(); // botNumber -> { shards: number, lastUpdate: timestamp }
const botShardFirstSeen = new Set(); // Bots that have sent their first (baseline) shard report
const botShardBaseline = new Map(); // botNumber -> first shard value (baseline to subtract)
let shardUpdateCount = 0;
let shardRateStartTime = null; // When we first got a second report from any bot

function parseShardValue(shardString) {
  // Parse values like "1.45K", "2.5M", "500", etc.
  const match = shardString.match(/([\d.]+)\s*([KMB])?/i);
  if (!match) return 0;
  
  let value = parseFloat(match[1]);
  const suffix = (match[2] || '').toUpperCase();
  
  if (suffix === 'K') value *= 1000;
  else if (suffix === 'M') value *= 1000000;
  else if (suffix === 'B') value *= 1000000000;
  
  return value;
}

function formatShardValue(value) {
  if (value >= 1000000000) return (value / 1000000000).toFixed(2) + 'B';
  if (value >= 1000000) return (value / 1000000).toFixed(2) + 'M';
  if (value >= 1000) return (value / 1000).toFixed(2) + 'K';
  return value.toFixed(0);
}

function updateBotShards(botNumber, shardValue) {
  const parsedValue = parseShardValue(shardValue);
  botShards.set(botNumber, { shards: parsedValue, lastUpdate: Date.now() });
  
  if (!botShardFirstSeen.has(botNumber)) {
    // First report from this bot — store as baseline, don't count for rate
    botShardFirstSeen.add(botNumber);
    botShardBaseline.set(botNumber, parsedValue);
  } else if (!botShardBaseline.has(botNumber)) {
    botShardBaseline.set(botNumber, parsedValue);
  }
  
  shardUpdateCount++;
  
  // Log combined total every 10 updates
  if (shardUpdateCount % 10 === 0) {
    logCombinedShards();
  }
  
  // ---- SHARD GATE: trigger next bot if this bot crossed the threshold ----
  checkShardGate(botNumber, parsedValue);
  
  // ---- AUTO-LOOT: trigger loot for this bot if it reached the shard minimum ----
  checkBotLootTrigger(botNumber, parsedValue);
}

// ---- BALANCE TRACKING (from scoreboard) ----
const botBalances = new Map(); // botNumber -> { balance: number, lastUpdate: timestamp }

// Parse values like "$1,234,567", "$1.2M", "1.5K", etc.
function parseMoneyValue(moneyString) {
  if (moneyString === undefined || moneyString === null) return 0;
  const stripped = String(moneyString).replace(/[\$,]/g, '');
  const match = stripped.match(/([\d.]+)\s*([KMB])?/i);
  if (!match) return 0;
  let value = parseFloat(match[1]);
  if (!Number.isFinite(value)) return 0;
  const suffix = (match[2] || '').toUpperCase();
  if (suffix === 'K') value *= 1000;
  else if (suffix === 'M') value *= 1000000;
  else if (suffix === 'B') value *= 1000000000;
  return value;
}

function formatMoneyValue(value) {
  if (value >= 1000000000) return '$' + (value / 1000000000).toFixed(2) + 'B';
  if (value >= 1000000) return '$' + (value / 1000000).toFixed(2) + 'M';
  if (value >= 1000) return '$' + (value / 1000).toFixed(2) + 'K';
  return '$' + value.toFixed(0);
}

function updateBotBalance(botNumber, moneyString) {
  const value = parseMoneyValue(moneyString);
  const existed = botBalances.has(botNumber);
  botBalances.set(botNumber, { balance: value, lastUpdate: Date.now() });
  // Persist to disk so we keep a fleet-wide balance picture even when bots
  // are offline. Pulls username from the live bot state if available.
  try {
    const st = botInstances.get(botNumber);
    persistBotBalance(botNumber, st && st.minecraftUsername, value);
  } catch (_) {}
  // ANY first-time balance parse should kick the redistribute loop. The bot
  // might be a sender (above threshold → dump) OR a receiver (below threshold
  // → unlocks any waiting sender). We coalesce via a single-shot timer so
  // multiple bots spawning at once only trigger ONE tick ~1s after the last
  // login, instead of one tick per bot.
  if (!existed && PAY_REDISTRIBUTE_ENABLED) {
    if (_payLoginTriggerTimer) clearTimeout(_payLoginTriggerTimer);
    _payLoginTriggerTimer = setTimeout(() => {
      _payLoginTriggerTimer = null;
      try {
        // If THIS bot is rich enough to fan-out to many cached under-threshold
        // bots (online or not), do the blast first. It's much faster than the
        // one-receiver-per-tick redistribute loop.
        const blastSent = payBlastFromRichBot(botNumber);
        if (blastSent > 0) {
          console.log(chalk.gray(`[Pay] login-trigger blast for Bot ${botNumber}: ${blastSent} receivers`));
        }
        // Always also run the normal tick so any surplus on the sender or
        // other newly online bots gets handled.
        payRedistributeTick();
      } catch (e) {
        console.log(chalk.red(`[Pay] login-trigger error: ${e.message}`));
      }
    }, 1000); // 1s coalesce window — picks up any cluster of simultaneous logins
  }
}

let _payLoginTriggerTimer = null;

function getBotBalance(botNumber) {
  const entry = botBalances.get(botNumber);
  return entry ? entry.balance : null;
}

// ---- DEATHS TRACKING (from scoreboard) ----
const botDeaths = new Map(); // botNumber -> { deaths: number, lastUpdate: timestamp }

function parseDeathsValue(deathsString) {
  if (deathsString === undefined || deathsString === null) return 0;
  const stripped = String(deathsString).replace(/,/g, '');
  const value = parseInt(stripped, 10);
  return Number.isFinite(value) ? value : 0;
}

function updateBotDeaths(botNumber, deathsString) {
  const value = parseDeathsValue(deathsString);
  botDeaths.set(botNumber, { deaths: value, lastUpdate: Date.now() });
}

function getBotDeaths(botNumber) {
  const entry = botDeaths.get(botNumber);
  return entry ? entry.deaths : null;
}

// ---- SHARD GATE SYSTEM ----
// Next batch of bots starts once any bot in current batch reaches the shard threshold.
// Bots start in pairs (SHARD_GATE_BATCH_SIZE=2) with a random threshold of 56-110.
const SHARD_GATE_MIN = 5;
const SHARD_GATE_MAX = 10;
const SHARD_GATE_BATCH_SIZE = 50; // Start 7 bots at a time
const BOT_START_DELAY_MIN = 500; // 1.125s minimum between bots (4x shorter — auth uses proxy)
const BOT_START_DELAY_MAX = 1250; // 1.75s maximum between bots
const initBotQueue = []; // Bot numbers waiting to start (built during main())
const shardGateBotNumbers = new Set(); // Which bots we're waiting on (current batch)
let shardGateCurrentThreshold = 0; // Current batch's random threshold
let shardGateActive = false; // Whether the gate system is running
let shardGateRetries = 0; // How many times gate bots have been restarted
const SHARD_GATE_MAX_RETRIES = 5; // Max restart attempts per gate batch
const lastGateLogShards = new Map(); // botNumber -> last logged shard value (to avoid spam)
let globalNextBotDelay = 0; // Global cumulative delay for ALL bots
let lastBotStartTime = 0; // Track when last bot started
const pendingShardGateTimeouts = []; // Track scheduled bot start timeouts so we can cancel them

function randomGateThreshold() {
  return Math.floor(Math.random() * (SHARD_GATE_MAX - SHARD_GATE_MIN + 1)) + SHARD_GATE_MIN;
}

function startNextFromShardGate() {
  shardGateBotNumbers.clear();
  globalNextBotDelay = 0; // Reset delay per batch (was accumulating across all batches)

  if (initBotQueue.length === 0) {
    // All bots started — mark init complete
    shardGateActive = false;
    allBotsInitialized = true;
    console.log(chalk.green(`[ShardGate] All bots started. Restart queue enabled.`));
    processRestartQueue();
    return;
  }

  // Take up to SHARD_GATE_BATCH_SIZE bots from the queue
  const batch = [];
  for (let i = 0; i < SHARD_GATE_BATCH_SIZE && initBotQueue.length > 0; i++) {
    batch.push(initBotQueue.shift());
  }

  // Set threshold and gate bots BEFORE scheduling timeouts (prevents race condition
  // where an early bot crosses the OLD threshold before the batch is fully set up)
  shardGateCurrentThreshold = randomGateThreshold();
  shardGateRetries = 0;
  for (const botNum of batch) {
    shardGateBotNumbers.add(botNum);
  }

  const botList = batch.join(' & ');
  console.log(chalk.yellow(`[ShardGate] Starting batch (${botList}) — threshold: ${shardGateCurrentThreshold} shards (${initBotQueue.length} queued)`));

  // Start each bot with a 4.5-7s staggered delay within this batch
  batch.forEach((botNum, idx) => {
    const delayFromLastBot = Math.floor(Math.random() * (BOT_START_DELAY_MAX - BOT_START_DELAY_MIN + 1)) + BOT_START_DELAY_MIN;
    globalNextBotDelay += delayFromLastBot;
    
    const scheduledDelay = globalNextBotDelay;
    
    const timerId = setTimeout(() => {
      // Remove this timeout from pending list
      const pendingIdx = pendingShardGateTimeouts.findIndex(e => e.timerId === timerId);
      if (pendingIdx !== -1) pendingShardGateTimeouts.splice(pendingIdx, 1);
      
      try {
        lastBotStartTime = Date.now();
        createBot(botNum);
      } catch (err) {
        console.error(chalk.red(`[ShardGate] Failed to start bot ${botNum}: ${err.message}`));
        shardGateBotNumbers.delete(botNum);
        // If all gate bots failed, move to next batch
        if (shardGateBotNumbers.size === 0 && initBotQueue.length > 0) {
          setTimeout(() => startNextFromShardGate(), BOT_START_DELAY_MIN);
        }
      }
    }, scheduledDelay);
    
    // Track this timeout so it can be cancelled if a restart comes in
    pendingShardGateTimeouts.push({ timerId, botNum });
  });
}

function checkShardGate(botNumber, shardCount) {
  if (!shardGateActive) return;
  if (!shardGateBotNumbers.has(botNumber)) return;
  
  if (shardCount >= shardGateCurrentThreshold) {
    lastGateLogShards.delete(botNumber);
    const nextBots = initBotQueue.slice(0, SHARD_GATE_BATCH_SIZE);
    const nextStr = nextBots.length > 0 ? ` | Starting next batch (${nextBots.join(' & ')})` : ' | Last batch';
    const msg = `[Bot ${botNumber}] has shards: ${formatShardValue(shardCount)}${nextStr}`;
    console.log(chalk.green(`[ShardGate] ${msg}`));
    batchShardGateWebhook(msg);
    startNextFromShardGate();
  } else {
    // Log waiting status when shard value changes
    const formatted = formatShardValue(shardCount);
    if (lastGateLogShards.get(botNumber) !== formatted) {
      lastGateLogShards.set(botNumber, formatted);
      const nextBots = initBotQueue.slice(0, SHARD_GATE_BATCH_SIZE);
      const nextBot = nextBots.length > 0 ? nextBots[0] : null;
      const msg = `[Bot ${botNumber}] has shards: ${formatted} | waiting until shards is ${shardGateCurrentThreshold} before starting next bot (${nextBot || 'none'})`;
      console.log(chalk.gray(`[ShardGate] ${msg}`));
      batchShardGateWebhook(msg);
    }
  }
}

function logCombinedShards() {
  let totalShards = 0;
  const botList = [];
  const zeroShardBots = [];

  for (const [botNum, data] of botShards) {
    totalShards += data.shards;
    botList.push(`Bot ${botNum}: ${formatShardValue(data.shards)}`);
    if (data.shards === 0) zeroShardBots.push(botNum);
  }

  const spawners = (totalShards / 1500).toFixed(1);
  // Per-bot average across every tracked bot (includes 0-shard bots so the
  // number reflects fleet-wide performance, not just the productive ones).
  const trackedCount = botShards.size;
  const avgPerBot = trackedCount > 0 ? Math.round(totalShards / trackedCount) : 0;
  // Count grinding bots: any in-process bot whose runGrindCycle loop is
  // currently running. This is set/cleared by runGrindCycle itself.
  let grindingBotCount = 0;
  for (const state of botInstances.values()) {
    if (state && state.grindCycleRunning) grindingBotCount++;
  }

  console.log(chalk.magenta(`\n═══════════════════════════════════════`));
  console.log(chalk.magenta(`[Shard Tracker] ${botShards.size} bots tracked | Active: ${activeBotCount}/${TOTAL_BOTS} | AFK: ${afkBotCount}/${activeBotCount || 0}`));
  console.log(chalk.magenta(`Grinding: ${grindingBotCount} | Queue: ${restartQueue.length} | Skipped: ${skippedBotCount}`));
  // Calculate estimated shards/hour using per-bot deltas (ignoring first report)
  let earnedShards = 0;
  for (const [botNum, data] of botShards) {
    const baseline = botShardBaseline.get(botNum) || 0;
    const delta = data.shards - baseline;
    if (delta > 0) earnedShards += delta;
  }
  // Start rate timer on first non-zero earned shard
  if (shardRateStartTime === null && earnedShards > 0) {
    shardRateStartTime = Date.now();
  }
  const elapsedMs = shardRateStartTime ? Date.now() - shardRateStartTime : 0;
  const elapsedHours = elapsedMs / (1000 * 60 * 60);
  let shardsPerHour = 0;
  let spawnersPerHour = 0;
  if (elapsedHours > 0.01) {
    shardsPerHour = earnedShards / elapsedHours;
    spawnersPerHour = shardsPerHour / 1500;
  }

  console.log(chalk.magenta(`TOTAL SHARDS: ${formatShardValue(totalShards)} (${spawners} Spawners)`));
  console.log(chalk.magenta(`Estimated shards per bot: ${formatShardValue(avgPerBot)}`));
  console.log(chalk.magenta(`Estimated per hour: ${formatShardValue(shardsPerHour)} shards (${spawnersPerHour.toFixed(1)} spawners)`));
  if (zeroShardBots.length > 0) {
    zeroShardBots.sort((a, b) => a - b);
    console.log(chalk.red(`0 Shards bot: ${zeroShardBots.join(', ')}`));
  }
  console.log(chalk.magenta(`═══════════════════════════════════════\n`));

  // Send to webhook
  const rateStr = elapsedHours > 0.01 ? `Estimated per hour: ${formatShardValue(shardsPerHour)} shards (${spawnersPerHour.toFixed(1)} spawners)` : '';
  const zeroStr = zeroShardBots.length > 0 ? `\n0 Shards bot (Total ${zeroShardBots.length}): ${zeroShardBots.join(', ')}` : '';
  const webhookMsg = `════════════════════════════
# [${PM2_NAME}]

[Shard Tracker] **${botShards.size}** bots tracked
Active: **${activeBotCount}**/${TOTAL_BOTS}
AFK: **${afkBotCount}**/${activeBotCount || 0}
Grinding: **${grindingBotCount}**
Queue: ${restartQueue.length}
Skipped: ${skippedBotCount}
TOTAL SHARDS: **${formatShardValue(totalShards)}** (**${spawners}** Spawner)
Estimated shards per bot: **${formatShardValue(avgPerBot)}**
${rateStr}${zeroStr}
════════════════════════════`;
  ChatLogsToWebhook(webhookMsg, 0).catch(() => {});

}


// ---- AUTO-LOOT SYSTEM ----
// Each bot triggers loot individually when it reaches LOOT_SHARD_MINIMUM shards
const LOOT_SHARD_MINIMUM = parseInt(process.env.LOOT_SHARD_MINIMUM) || 1500; // Shards needed to trigger loot per bot
const AUTO_TPA_TARGET = process.env.AUTO_TPA_TARGET || ''; // Username of TPA host for first-time bots
const LOOT_CONCURRENCY = parseInt(process.env.LOOT_CONCURRENCY) || 10; // Max bots doing loot simultaneously
// Max home-set bots that may run /home 1 + loot at once (same coords → suffocation if too many)
const LOOT_HOME_LOOT_MAX = parseInt(process.env.LOOT_HOME_LOOT_MAX, 10) || 5; // concurrent /home 1 + loot for home-set bots
const LOOT_STAGGER_MS = parseInt(process.env.LOOT_STAGGER_MS) || 4000; // Delay between loot bot starts
const LOOT_CHAIN_BATCH = 6; // Bots per anchor batch (like bedhome.js)
const LOOT_TPA_CONCURRENCY = 2; // Max bots TPAing to anchor simultaneously
let lootActiveTpaCount = 0; // Currently TPAing bots (waiting for accept)

// ---- Scan MSA cache for known bot usernames (for anchor TPA accept) ----
// Async version to avoid blocking the event loop during large cache scans
const fsPromises = require('fs').promises;
async function getLootKnownUsernamesAsync(silent = false) {
  const usernames = new Set();
  try {
    const entries = await fsPromises.readdir(DATA_DIR);
    for (const entry of entries) {
      if (!entry.startsWith('.msa-cache-bedrock-')) continue;
      const cacheDir = path.join(DATA_DIR, entry);
      try {
        const files = (await fsPromises.readdir(cacheDir)).filter(f => f.endsWith('_bed-cache.json'));
        for (const file of files) {
          try {
            const data = JSON.parse(await fsPromises.readFile(path.join(cacheDir, file), 'utf8'));
            if (data.mca && data.mca.chain && data.mca.chain.length >= 2) {
              const decoded = JSON.parse(Buffer.from(data.mca.chain[1].split('.')[1], 'base64').toString('utf8'));
              if (decoded.extraData && decoded.extraData.displayName) {
                const name = decoded.extraData.displayName.replace(/ /g, '_');
                usernames.add(name);
                if (!name.startsWith('.')) usernames.add('.' + name);
              }
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
  } catch (_) {}
  if (!silent) console.log(chalk.cyan(`[AutoLoot] Loaded ${usernames.size} known bot usernames from MSA cache`));
  return usernames;
}

// Synchronous version for initial load only
function getLootKnownUsernamesSync() {
  const usernames = new Set();
  try {
    const entries = fs.readdirSync(DATA_DIR);
    for (const entry of entries) {
      if (!entry.startsWith('.msa-cache-bedrock-')) continue;
      const cacheDir = path.join(DATA_DIR, entry);
      try {
        const files = fs.readdirSync(cacheDir).filter(f => f.endsWith('_bed-cache.json'));
        for (const file of files) {
          try {
            const data = JSON.parse(fs.readFileSync(path.join(cacheDir, file), 'utf8'));
            if (data.mca && data.mca.chain && data.mca.chain.length >= 2) {
              const decoded = JSON.parse(Buffer.from(data.mca.chain[1].split('.')[1], 'base64').toString('utf8'));
              if (decoded.extraData && decoded.extraData.displayName) {
                const name = decoded.extraData.displayName.replace(/ /g, '_');
                usernames.add(name);
                if (!name.startsWith('.')) usernames.add('.' + name);
              }
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
  } catch (_) {}
  console.log(chalk.cyan(`[AutoLoot] Loaded ${usernames.size} known bot usernames from MSA cache`));
  return usernames;
}

let lootKnownUsernames = getLootKnownUsernamesSync();
// Refresh every 5 minutes (was 60s) - async to avoid blocking event loop
setInterval(async () => { 
  lootKnownUsernames = await getLootKnownUsernamesAsync(true); 
}, 300000);

// Live-register a bot's gamertag as soon as it's known (from MSA decode,
// player_name packet, or any other source). Without this, anchors reject
// incoming TPA requests from freshly-spawned bots whose names haven't been
// re-scanned from .msa-cache-bedrock-* yet — the 5-minute refresh interval
// is the racing factor. Cheap O(1) Set insert, so safe to call on every
// username-update event. Adds both the raw and dot-prefixed variants since
// Donut's chat formatter sometimes prefixes "."  for bot mentions.
function registerKnownUsername(name) {
  if (!name) return;
  const clean = String(name).replace(/ /g, '_').trim();
  if (!clean) return;
  if (!lootKnownUsernames.has(clean)) lootKnownUsernames.add(clean);
  const dotted = clean.startsWith('.') ? clean : '.' + clean;
  if (!lootKnownUsernames.has(dotted)) lootKnownUsernames.add(dotted);
}

// ---- PAY REDISTRIBUTION TICK ----
// Periodically scan in-process bots for balances over PAY_BALANCE_THRESHOLD.
// Each sender /pay (balance - PAY_RETAIN_AMOUNT) to a low-balance receiver.
// Receiver may be in-process (preferred) or a known gamertag from MSA cache
// (cross-process; that bot's own tick will forward the money further).
function getLowBalanceInProcessBot(excludeBotNumber) {
  for (const [botNum, state] of botInstances) {
    if (botNum === excludeBotNumber) continue;
    if (!state || !state.minecraftUsername) continue;
    if (!state.client) continue; // must be ONLINE (connected)
    if (state.isShuttingDown || state.isRestarting) continue;
    if (state.killRespawnInProgress || state.lootInProgress) continue;
    if (state.performingSellPrep || state.performingSettingsWorkflow) continue;
    const bal = getBotBalance(botNum);
    if (bal === null) continue;                          // balance not yet parsed → skip
    if (bal >= PAY_RECEIVER_MAX_BALANCE) continue;       // already rich → skip
    return state;
  }
  return null;
}

function pickFallbackReceiverName(excludeName) {
  if (!lootKnownUsernames || lootKnownUsernames.size === 0) return null;
  const names = [];
  for (const n of lootKnownUsernames) {
    if (!n) continue;
    if (!n.startsWith('.')) continue; // prefer the mention-formatted variants
    if (excludeName && (n === excludeName || n === '.' + excludeName)) continue;
    names.push(n);
  }
  if (names.length === 0) return null;
  return names[Math.floor(Math.random() * names.length)];
}

// One-shot "blast" pay: when a freshly-logged-in bot has WAY more than the
// retain amount, /pay every cached under-threshold bot (online or offline)
// exactly $PAY_RETAIN_AMOUNT each — Donut's /pay works for offline registered
// players, so the receivers will see the cash on their next login. After the
// blast, any surplus above retain is dumped to one online under-threshold bot
// via the normal redistribute path. Returns the number of /pay commands sent.
// Chain spreader: each rich bot pays a small number of cached bots
// (online or offline) PAY_RETAIN_AMOUNT each, removes those receivers from
// the cache so they can never be paid again, then forwards ALL remaining
// surplus to ONE online under-threshold bot. That online bot, on its next
// balance parse, repeats the same flow — paying another batch of cached
// bots and then forwarding to the next online bot in the chain.
const PAY_BLAST_CACHED_COUNT = Math.max(1, parseInt(process.env.PAY_BLAST_CACHED_COUNT, 10) || 3);

function payBlastFromRichBot(botNumber) {
  if (!PAY_REDISTRIBUTE_ENABLED) return 0;
  const senderState = botInstances.get(botNumber);
  if (!senderState || !senderState.client) return 0;
  if (senderState.isShuttingDown || senderState.isRestarting) return 0;
  if (senderState.killRespawnInProgress || senderState.lootInProgress) return 0;
  if (senderState.performingSellPrep || senderState.performingSettingsWorkflow) return 0;
  let bal = getBotBalance(botNumber);
  if (bal === null || bal <= PAY_BALANCE_THRESHOLD + PAY_RETAIN_AMOUNT) return 0; // not rich enough to fan-out

  const senderUsername = senderState.minecraftUsername || '';
  const senderMention = formatBedrockMention(senderUsername);

  // ── Step 1: pick up to PAY_BLAST_CACHED_COUNT cached receivers (online
  //    or offline) and pay each PAY_RETAIN_AMOUNT. Skip ourselves, anyone
  //    already seeded by a previous blast (paySeededBotNumbers/Usernames),
  //    and anyone whose balance is already ≥ PAY_RECEIVER_MAX_BALANCE.
  const candidates = [];
  for (const [bn, entry] of cachedBotBalances) {
    if (bn === botNumber) continue;
    if (!entry || !entry.username) continue;
    if (paySeededBotNumbers.has(bn)) continue;
    if (paySeededUsernames.has(String(entry.username).toLowerCase())) continue;
    if (entry.balance >= PAY_RECEIVER_MAX_BALANCE) continue;
    const liveBal = getBotBalance(bn);
    if (liveBal !== null && liveBal >= PAY_RECEIVER_MAX_BALANCE) continue;
    candidates.push({ botNum: bn, username: entry.username, knownBal: liveBal ?? entry.balance });
  }
  candidates.sort((a, b) => (a.knownBal || 0) - (b.knownBal || 0));

  const now = Date.now();
  let cachedSent = 0;
  for (const r of candidates) {
    if (cachedSent >= PAY_BLAST_CACHED_COUNT) break;
    // Need to keep enough to also forward the chain (≥ PAY_RETAIN_AMOUNT).
    if (bal - PAY_RETAIN_AMOUNT < PAY_RETAIN_AMOUNT) break;
    const mention = formatBedrockMention(r.username);
    if (!mention || mention === senderMention) continue;
    const command = `/pay ${mention} ${PAY_RETAIN_AMOUNT}`;
    try {
      senderState.sendChatCommand(senderState.client, command);
      senderState.lastPayAttempt = now;
      bal -= PAY_RETAIN_AMOUNT;
      cachedSent++;
      botBalances.set(botNumber, { balance: bal, lastUpdate: now });
      const onlineMark = (botInstances.get(r.botNum) && botInstances.get(r.botNum).client) ? '(online)' : '(offline-cached)';
      console.log(chalk.magenta(`[PayBlast] Bot ${botNumber} (${senderUsername || '?'}) -> ${mention} ${onlineMark} (had ${formatMoneyValue(r.knownBal || 0)}) ${formatMoneyValue(PAY_RETAIN_AMOUNT)} | sender now ${formatMoneyValue(bal)}`));
      // Remove receiver from balance cache + mark as seeded so no bot
      // ever pays them the seed again (in this run or after a restart).
      removeCachedBotBalance(r.botNum, r.username);
    } catch (err) {
      console.log(chalk.red(`[PayBlast] Bot ${botNumber} failed to send /pay: ${err.message}`));
    }
  }

  // ── Step 2: forward ALL remaining surplus to ONE online under-threshold
  //    bot so it inherits the spreader role. The receiver bot will trigger
  //    its own blast on the next balance parse (or via the scheduled
  //    follow-up below as a fallback for the case where the scoreboard is
  //    slow to refresh).
  let chainSent = 0;
  let chainReceiverBn = null;
  if (bal > PAY_BALANCE_THRESHOLD + PAY_RETAIN_AMOUNT) {
    const onlineReceiver = getLowBalanceInProcessBot(botNumber);
    if (onlineReceiver) {
      const amount = Math.floor(bal - PAY_RETAIN_AMOUNT);
      const receiverName = formatBedrockMention(onlineReceiver.minecraftUsername);
      if (receiverName && receiverName !== senderMention && amount >= PAY_MIN_AMOUNT) {
        const receiverPrevBal = getBotBalance(onlineReceiver.botNumber) || 0;
        const command = `/pay ${receiverName} ${amount}`;
        try {
          senderState.sendChatCommand(senderState.client, command);
          senderState.lastPayAttempt = now;
          bal -= amount;
          chainSent = 1;
          chainReceiverBn = onlineReceiver.botNumber;
          botBalances.set(botNumber, { balance: bal, lastUpdate: now });
          botBalances.set(onlineReceiver.botNumber, { balance: receiverPrevBal + amount, lastUpdate: now });
          console.log(chalk.magenta(`[PayBlast] Bot ${botNumber} -> ${receiverName} (online, had ${formatMoneyValue(receiverPrevBal)}) ${formatMoneyValue(amount)} ← chain spreader handoff | sender now ${formatMoneyValue(bal)}`));
        } catch (err) {
          console.log(chalk.red(`[PayBlast] Bot ${botNumber} chain forward failed: ${err.message}`));
        }
      }
    } else {
      console.log(chalk.gray(`[PayBlast] Bot ${botNumber} has $${formatMoneyValue(bal)} surplus but no online under-${formatMoneyValue(PAY_RECEIVER_MAX_BALANCE)} bot to chain to`));
    }
  }

  // Refresh sender's persisted balance.
  persistBotBalance(botNumber, senderUsername, bal);

  // ── Step 3: schedule a follow-up blast on the chain receiver. The
  //    receiver's own `updateBotBalance` will normally fire its blast on
  //    the next scoreboard parse, but that's only triggered on the FIRST
  //    parse of the process lifetime — so for a receiver that's already
  //    been on the server for a while, we need to kick it ourselves.
  if (chainReceiverBn != null) {
    setTimeout(() => {
      try {
        const sent = payBlastFromRichBot(chainReceiverBn);
        if (sent > 0) console.log(chalk.gray(`[PayBlast] chain-tick from Bot ${chainReceiverBn}: ${sent} pays sent`));
      } catch (e) {
        console.log(chalk.red(`[PayBlast] chain-tick error on Bot ${chainReceiverBn}: ${e.message}`));
      }
    }, 4000);
  }

  return cachedSent + chainSent;
}

function payRedistributeTick() {
  if (!PAY_REDISTRIBUTE_ENABLED) return;
  const now = Date.now();
  // Snapshot of senders sorted by balance desc so the richest pays first
  const senders = [];
  for (const [botNum, state] of botInstances) {
    if (!state || !state.client) continue;
    if (state.isShuttingDown || state.isRestarting) continue;
    if (state.killRespawnInProgress || state.lootInProgress) continue;
    if (state.performingSellPrep || state.performingSettingsWorkflow) continue;
    if (now - (state.lastPayAttempt || 0) < PAY_PER_BOT_COOLDOWN_MS) continue;
    const bal = getBotBalance(botNum);
    if (bal === null) continue;
    if (bal <= PAY_BALANCE_THRESHOLD) continue;
    senders.push({ botNum, state, bal });
  }
  if (senders.length === 0) return;
  senders.sort((a, b) => b.bal - a.bal);

  let sent = 0;
  for (const sender of senders) {
    if (sent >= PAY_MAX_PER_TICK) break;
    const amount = Math.floor(sender.bal - PAY_RETAIN_AMOUNT);
    if (amount < PAY_MIN_AMOUNT) continue;
    // Prefer in-process receiver so we can immediately update local balance cache
    let receiverName = null;
    let receiverState = getLowBalanceInProcessBot(sender.botNum);
    if (receiverState) {
      receiverName = formatBedrockMention(receiverState.minecraftUsername);
    }
    if (!receiverName) {
      // No in-process bot is online + balance-parsed + under threshold. Skip this /pay
      // instead of falling back to an external player so we don't leak money outside
      // the farm.
      continue;
    }
    // Capture receiver's pre-pay balance for the log line.
    const receiverPrevBal = receiverState ? (getBotBalance(receiverState.botNumber) || 0) : null;
    const command = `/pay ${receiverName} ${amount}`;
    try {
      sender.state.sendChatCommand(sender.state.client, command);
      sender.state.lastPayAttempt = now;
      sent++;
      // Optimistically update cached balances; next scoreboard read corrects truth
      botBalances.set(sender.botNum, { balance: PAY_RETAIN_AMOUNT, lastUpdate: now });
      if (receiverState) {
        botBalances.set(receiverState.botNumber, { balance: (receiverPrevBal || 0) + amount, lastUpdate: now });
      }
      const recvBalStr = receiverPrevBal !== null ? formatMoneyValue(receiverPrevBal) : '?';
      console.log(chalk.magenta(`[Pay] Bot ${sender.botNum} (${sender.state.minecraftUsername || '?'}) -> ${receiverName} (has ${recvBalStr}) ${formatMoneyValue(amount)} (was ${formatMoneyValue(sender.bal)})`));
    } catch (err) {
      console.log(chalk.red(`[Pay] Bot ${sender.botNum} failed to send /pay: ${err.message}`));
    }
  }

  // CASCADE: if we sent any /pay this tick, the receiver(s) are now likely
  // ABOVE the threshold themselves. Schedule a fresh tick so they immediately
  // forward the surplus to the next under-threshold bot. The chain stops
  // naturally when every online + balance-parsed bot is at/above retain.
  if (sent > 0 && !_payCascadeScheduled) {
    _payCascadeScheduled = true;
    setTimeout(() => {
      _payCascadeScheduled = false;
      try { payRedistributeTick(); } catch (_) {}
    }, PAY_CASCADE_DELAY_MS);
  }
}

let _payCascadeScheduled = false;

if (PAY_REDISTRIBUTE_ENABLED) {
  setInterval(payRedistributeTick, PAY_TICK_MS);
}

// bedhome.db — tracks which bots have completed home setup
const BEDHOME_DB_PATH = path.join(DATA_DIR, 'bedhome.db');
const bedhomeDb = new sqlite3.Database(BEDHOME_DB_PATH, (err) => {
  if (err) console.error(chalk.red(`[BedhomeDB] Failed to open bedhome.db: ${err.message}`));
});
bedhomeDb?.serialize(() => {
  bedhomeDb.run(`
    CREATE TABLE IF NOT EXISTS bedhome (
      bot_number INTEGER PRIMARY KEY,
      username TEXT,
      home_set INTEGER NOT NULL DEFAULT 0,
      set_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `, (err) => {
    if (err) console.error(chalk.red(`[BedhomeDB] Failed to create table: ${err.message}`));
  });
});

function isBotHomeSet(botNumber) {
  return new Promise((resolve) => {
    bedhomeDb.get('SELECT home_set FROM bedhome WHERE bot_number = ?', [botNumber], (err, row) => {
      if (err) return resolve(false);
      resolve(!!(row && row.home_set));
    });
  });
}

function markBotHomeSet(botNumber, username) {
  return new Promise((resolve, reject) => {
    bedhomeDb.run(
      `INSERT INTO bedhome (bot_number, username, home_set, set_at)
       VALUES (?, ?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(bot_number) DO UPDATE SET home_set = 1, username = ?, set_at = CURRENT_TIMESTAMP`,
      [botNumber, username, username],
      (err) => {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

function unmarkBotHomeSet(botNumber) {
  return new Promise((resolve) => {
    bedhomeDb.run('DELETE FROM bedhome WHERE bot_number = ?', [botNumber], (err) => {
      if (err) console.error(chalk.red(`[BedhomeDB] Failed to delete bot ${botNumber}: ${err.message}`));
      resolve();
    });
  });
}

// ---- Loot wave state ----
let lootWaveActive = false;
let lootWaveNumber = 0;
let lootBotsInProgress = 0;
let lootBotsCompleted = 0;
let lootBotsTotal = 0;
let lootTotalSpawnersBought = 0;
let lootWaveTriggeredAt = 0;
const LOOT_WAVE_COOLDOWN_MS = 10 * 60 * 1000;

// ---- Anchor chain state (for first-time bots without homes) ----
let lootAnchor = null;                  // { botNumber, username, botState }
let lootAnchorAcceptCount = 0;          // how many TPAs current anchor has accepted
const ANCHOR_MAX_ACCEPTS = 5;           // rotate anchor after this many accepts
const ANCHOR_HEALTH_INTERVAL = 30000;   // check anchor health every 30s
let lootAnchorHealthTimer = null;       // interval timer for anchor health checks
let lootFirstBotStarted = false;        // true while first bot is working on becoming anchor (prevents duplicates)
let lootPendingFirstTime = [];          // first-time bot numbers waiting for chain
let lootCurrentBatch = [];              // current batch of up to LOOT_CHAIN_BATCH bots
let lootBatchCompleted = new Set();     // completed bots in current batch
let lootNextAnchorBot = null;           // last bot in batch becomes next anchor
const lootHomeSetQueue = [];            // home-set bots queued for direct /home 1 flow

// ---- /home 1 loot concurrency (home-set bots share one spot; cap simultaneous /home 1 + loot) ----
let lootHomeLootActiveCount = 0;
const lootHomeLootQueue = []; // bot numbers waiting for a /home 1 slot

// ---- Anchor TPA accept queue (sequential, one at a time) ----
const lootAcceptQueue = [];
const lootAcceptSeen = new Set();
let lootAcceptBusy = false;
let lootAcceptTimeout = null;
let lootLastHomeDoneTime = Date.now();
const ANCHOR_STUCK_TIMEOUT = 90000;

function lootQueueAccept(requester, botState, client, botNumber) {
  const key = requester.replace(/^\./, '').toLowerCase();
  if (lootAcceptSeen.has(key)) return;
  lootAcceptSeen.add(key);
  lootAcceptQueue.push({ requester, botState, client, botNumber, retries: 0 });
  console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] [Anchor] Queued accept for ${requester} (${lootAcceptQueue.length} in queue)`));
  lootProcessAcceptQueue();
}

function lootProcessAcceptQueue() {
  if (lootAcceptBusy || lootAcceptQueue.length === 0) return;
  lootAcceptBusy = true;
  const item = lootAcceptQueue[0];
  const { requester, client, botNumber } = item;
  console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] [Anchor] → /tpaccept ${requester}`));
  try {
    client.queue('command_request', {
      command: `/tpaccept ${requester}`,
      origin: { type: 'player', uuid: uuidv4(), request_id: uuidv4().replace(/-/g, '').slice(0, 16), player_entity_id: 0n },
      internal: false, version: '82'
    });
  } catch (err) {
    console.log(chalk.red(`[AutoLoot] [Bot ${botNumber}] [Anchor] FAILED /tpaccept: ${err.message}`));
    lootAcceptBusy = false;
    lootAcceptQueue.shift();
    lootProcessAcceptQueue();
    return;
  }
  // Timeout: retry up to 3 times, then skip
  lootAcceptTimeout = setTimeout(() => {
    if (!lootAcceptBusy) return;
    item.retries++;
    try { item.client.queue('container_close', { window_id: 255 }); } catch (_) {}
    if (item.retries < 3) {
      console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] [Anchor] Accept timeout for ${requester} — retry ${item.retries}/3`));
      lootAcceptBusy = false;
      setTimeout(() => lootProcessAcceptQueue(), 1500);
    } else {
      console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] [Anchor] Accept failed 3x — skipping ${requester}`));
      lootAcceptBusy = false;
      const skipped = lootAcceptQueue.shift();
      if (skipped) lootAcceptSeen.delete(skipped.requester.replace(/^\./, '').toLowerCase());
      lootProcessAcceptQueue();
    }
  }, 10000);
}

function lootOnAcceptComplete(botNumber) {
  if (lootAcceptTimeout) { clearTimeout(lootAcceptTimeout); lootAcceptTimeout = null; }
  const completed = lootAcceptQueue.shift();
  lootAcceptBusy = false;
  if (completed) {
    const key = completed.requester.replace(/^\./, '').toLowerCase();
    lootAcceptSeen.delete(key);
    console.log(chalk.green(`[AutoLoot] [Bot ${botNumber}] [Anchor] ✓ Accepted ${completed.requester} (${lootAcceptQueue.length} remaining)`));
  }
  lootProcessAcceptQueue();
}

// ---- Anchor health check — detect dead/stuck anchors and replace them ----
function lootStartAnchorHealthCheck() {
  if (lootAnchorHealthTimer) return;
  lootLastHomeDoneTime = Date.now();
  lootAnchorHealthTimer = setInterval(() => {
    if (!lootAnchor) {
      lootStopAnchorHealthCheck();
      return;
    }

    const bs = lootAnchor.botState;
    const anchorDead = !bs || bs.isShuttingDown || bs.isRestarting || !bs.client;
    const hasPending = lootPendingFirstTime.length > 0 || lootActiveTpaCount > 0;
    const timeSinceLastHome = Date.now() - lootLastHomeDoneTime;
    const anchorStuck = hasPending && timeSinceLastHome > ANCHOR_STUCK_TIMEOUT;

    if (anchorDead && hasPending) {
      console.log(chalk.red(`[AutoLoot] [Anchor Failsafe] Anchor Bot ${lootAnchor.botNumber} (${lootAnchor.username}) is DEAD/DISCONNECTED — pending: ${lootPendingFirstTime.length}, active TPAs: ${lootActiveTpaCount}`));
      lootReplaceDeadAnchor();
    } else if (anchorStuck) {
      console.log(chalk.red(`[AutoLoot] [Anchor Failsafe] Anchor Bot ${lootAnchor.botNumber} (${lootAnchor.username}) is STUCK — no home done in ${Math.round(timeSinceLastHome / 1000)}s, pending: ${lootPendingFirstTime.length}, active TPAs: ${lootActiveTpaCount}, queue: ${lootAcceptQueue.length}`));
      lootReplaceDeadAnchor();
    }
  }, ANCHOR_HEALTH_INTERVAL);
}

function lootStopAnchorHealthCheck() {
  if (lootAnchorHealthTimer) {
    clearInterval(lootAnchorHealthTimer);
    lootAnchorHealthTimer = null;
  }
}

function lootReplaceDeadAnchor() {
  const deadAnchor = lootAnchor;
  lootAnchor = null;
  lootAnchorAcceptCount = 0;
  lootActiveTpaCount = 0;
  lootAcceptQueue.length = 0;
  lootAcceptSeen.clear();
  lootAcceptBusy = false;
  if (lootAcceptTimeout) { clearTimeout(lootAcceptTimeout); lootAcceptTimeout = null; }

  if (deadAnchor && deadAnchor.botState) {
    deadAnchor.botState.lootIsAnchor = false;
  }

  // CRITICAL: Cancel TPA retries and reset ALL bots in tpa_wait phase
  // so they don't flood AUTO_TPA_TARGET when their retry timers fire
  let resetCount = 0;
  for (const [botNum, bs] of botInstances) {
    if (bs.lootInProgress && bs.lootPhase === 'tpa_wait' && !bs.isShuttingDown) {
      if (bs._lootTpaRetryTimer) { clearTimeout(bs._lootTpaRetryTimer); bs._lootTpaRetryTimer = null; }
      bs._lootTpaRetryCount = 0;
      bs.lootInProgress = false;
      bs.lootPhase = null;
      bs.lootTriggered = false;
      bs.homeCheckDone = false;
      bs.lootWaitingForTpaGui = false;
      lootBotsInProgress = Math.max(0, lootBotsInProgress - 1);
      resetCount++;
    }
  }
  if (resetCount > 0) {
    console.log(chalk.yellow(`[AutoLoot] [Anchor Failsafe] Reset ${resetCount} bots from tpa_wait → will re-queue for new anchor`));
  }

  // Move any current batch bots back to pending (they may need to re-TPA)
  for (const botNum of lootCurrentBatch) {
    if (!lootBatchCompleted.has(botNum)) {
      const bs = botInstances.get(botNum);
      if (bs && !bs.isShuttingDown) {
        if (bs._lootTpaRetryTimer) { clearTimeout(bs._lootTpaRetryTimer); bs._lootTpaRetryTimer = null; }
        bs.lootTriggered = false;
        bs.homeCheckDone = false;
        bs.lootInProgress = false;
        bs.lootPhase = null;
        lootBotsInProgress = Math.max(0, lootBotsInProgress - 1);
      }
    }
  }
  lootCurrentBatch = [];
  lootBatchCompleted.clear();
  lootNextAnchorBot = null;

  // Pick a new first bot from pending queue to become anchor via AUTO_TPA_TARGET
  if (lootPendingFirstTime.length > 0 && AUTO_TPA_TARGET) {
    lootFirstBotStarted = true;
    const newFirstBot = lootPendingFirstTime.shift();
    const bs = botInstances.get(newFirstBot);
    if (bs && !bs.isShuttingDown) {
      const username = bs.minecraftUsername || bs.authenticatedUsername || 'unknown';
      console.log(chalk.green(`[AutoLoot] [Anchor Failsafe] Bot ${newFirstBot} (${username}) → new first bot, TPA to ${AUTO_TPA_TARGET} (${lootPendingFirstTime.length} still pending)`));
      bs.lootTriggered = true;
      bs.lootInProgress = false;
      bs.homeCheckDone = false;
      lootBotsInProgress++;
      startBotLootWorkflow(newFirstBot, false).catch(err => {
        console.error(chalk.red(`[AutoLoot] [Anchor Failsafe] Bot ${newFirstBot} error: ${err.message}`));
        onBotLootComplete(newFirstBot, 0);
      });
    } else {
      lootFirstBotStarted = false;
      console.log(chalk.yellow(`[AutoLoot] [Anchor Failsafe] Bot ${newFirstBot} unavailable, retrying...`));
      setTimeout(() => lootReplaceDeadAnchor(), 5000);
    }
  } else {
    lootFirstBotStarted = false;
    lootStopAnchorHealthCheck();
    console.log(chalk.yellow(`[AutoLoot] [Anchor Failsafe] No pending bots or no AUTO_TPA_TARGET — anchor cleared`));
  }
}

// ---- Chain TPA target resolution ----
// Bedrock usernames: dot prefix + spaces→underscores for /tpa commands
function lootGetChainTarget(botUsername) {
  if (!lootAnchor) return AUTO_TPA_TARGET;
  // Normalize both for comparison (strip dots, lowercase)
  const normAnchor = (lootAnchor.username || '').replace(/^\./, '').replace(/ /g, '_');
  const normBot = (botUsername || '').replace(/^\./, '').replace(/ /g, '_');
  if (normBot && normAnchor === normBot) return AUTO_TPA_TARGET;
  let name = lootAnchor.username.replace(/ /g, '_');
  if (!name.startsWith('.')) name = '.' + name;
  return name;
}

// ---- Per-bot loot trigger: starts loot for a single bot when it hits LOOT_SHARD_MINIMUM ----
async function checkBotLootTrigger(botNumber, shards) {
  if (shards < LOOT_SHARD_MINIMUM) return;
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.isInAfkLobby || botState.isShuttingDown || botState.isRestarting) return;
  if (botState.lootInProgress || botState.lootTriggered) return;
  if (lootBotsInProgress >= LOOT_CONCURRENCY) return;

  botState.lootTriggered = true;
  lootWaveActive = true;
  lootBotsTotal++;
  lootBotsInProgress++;

  const hasHome = await isBotHomeSet(botNumber);
  const username = botState.minecraftUsername || botState.authenticatedUsername || 'unknown';
  console.log(chalk.magenta(`[AutoLoot] Bot ${botNumber} (${username}) reached ${shards} shards — starting loot (home=${hasHome ? 'yes' : 'no'})`));

  if (hasHome) {
    startBotLootWorkflow(botNumber, true).catch(err => {
      console.error(chalk.red(`[AutoLoot] Bot ${botNumber} loot error: ${err.message}`));
      onBotLootComplete(botNumber, 0);
    });
  } else if (AUTO_TPA_TARGET) {
    startBotLootWorkflow(botNumber, false).catch(err => {
      console.error(chalk.red(`[AutoLoot] Bot ${botNumber} loot error: ${err.message}`));
      onBotLootComplete(botNumber, 0);
    });
  } else {
    console.log(chalk.yellow(`[AutoLoot] Bot ${botNumber} has no home and no AUTO_TPA_TARGET — skipping`));
    lootBotsInProgress--;
    lootBotsTotal--;
    botState.lootTriggered = false;
  }
}

// ---- Start loot wave ----
async function startLootWave() {
  lootWaveActive = true;
  lootWaveNumber++;
  lootBotsCompleted = 0;
  lootBotsInProgress = 0;
  lootTotalSpawnersBought = 0;
  lootHomeLootActiveCount = 0;
  lootHomeLootQueue.length = 0;
  lootAnchor = null;
  lootAnchorAcceptCount = 0;
  lootActiveTpaCount = 0;
  lootStopAnchorHealthCheck();
  lootFirstBotStarted = false;
  lootPendingFirstTime = [];
  lootCurrentBatch = [];
  lootBatchCompleted.clear();
  lootNextAnchorBot = null;
  lootHomeSetQueue.length = 0;
  lootAcceptQueue.length = 0;
  lootAcceptSeen.clear();
  lootAcceptBusy = false;
  if (lootAcceptTimeout) { clearTimeout(lootAcceptTimeout); lootAcceptTimeout = null; }

  // Collect qualifying bots and split into home-set vs first-time
  const homeSetBots = [];
  const firstTimeBots = [];
  const skipped = [];
  for (const [botNum, data] of botShards) {
    const botState = botInstances.get(botNum);
    if (!botState || !botState.isInAfkLobby || botState.isShuttingDown || botState.isRestarting) continue;
    if (botState.lootInProgress) continue;
    if (data.shards < LOOT_SHARD_MINIMUM) { skipped.push(botNum); continue; }
    const hasHome = await isBotHomeSet(botNum);
    if (hasHome) {
      homeSetBots.push(botNum);
    } else {
      firstTimeBots.push(botNum);
    }
  }

  lootBotsTotal = homeSetBots.length + firstTimeBots.length;

  console.log(chalk.magenta(`[AutoLoot] Wave #${lootWaveNumber}: ${lootBotsTotal} qualify (${homeSetBots.length} home-set, ${firstTimeBots.length} first-time, ${skipped.length} skipped)`));
  if (AUTO_TPA_TARGET) console.log(chalk.magenta(`[AutoLoot] TPA target: ${AUTO_TPA_TARGET}`));
  console.log(chalk.magenta(`[AutoLoot] Chain: Bot1→${AUTO_TPA_TARGET || 'HOST'} (anchor), batches of ${LOOT_CHAIN_BATCH}→anchor`));
  console.log(chalk.magenta(`[AutoLoot] ═══════════════════════════════════════\n`));

  ChatLogsToWebhook(`🎯 **Auto-Loot Wave #${lootWaveNumber}**\n${homeSetBots.length} home-set + ${firstTimeBots.length} first-time | ${skipped.length} skipped\nTPA: ${AUTO_TPA_TARGET || 'N/A'}`, 0).catch(() => {});

  if (lootBotsTotal === 0) {
    console.log(chalk.yellow(`[AutoLoot] No qualifying bots — wave cancelled`));
    lootWaveActive = false;
    lootWaveTriggeredAt = Date.now();
    return;
  }

  // 1) Start home-set bots directly (concurrency-limited, no chain needed)
  homeSetBots.forEach(b => lootHomeSetQueue.push(b));
  processHomeSetQueue();

  // 2) Start first-time bots via anchor chain
  if (firstTimeBots.length > 0 && AUTO_TPA_TARGET) {
    lootPendingFirstTime = firstTimeBots.slice(1);
    const firstBot = firstTimeBots[0];
    console.log(chalk.cyan(`[AutoLoot] [Chain] First bot: ${firstBot} → TPA to ${AUTO_TPA_TARGET}`));
    startBotLootWorkflow(firstBot, false).catch(err => {
      console.error(chalk.red(`[AutoLoot] First chain bot ${firstBot} error: ${err.message}`));
      onBotLootComplete(firstBot, 0);
    });
  } else if (firstTimeBots.length > 0 && !AUTO_TPA_TARGET) {
    console.log(chalk.yellow(`[AutoLoot] ${firstTimeBots.length} first-time bots skipped (no AUTO_TPA_TARGET)`));
    lootBotsTotal -= firstTimeBots.length;
    if (lootBotsTotal === 0) {
      lootWaveActive = false;
      lootWaveTriggeredAt = Date.now();
    }
  }
}

// ---- Process home-set bots queue (concurrency-limited) ----
async function processHomeSetQueue() {
  while (lootHomeSetQueue.length > 0 && lootBotsInProgress < LOOT_CONCURRENCY) {
    const botNum = lootHomeSetQueue.shift();
    const botState = botInstances.get(botNum);
    if (!botState || !botState.isInAfkLobby || botState.isShuttingDown) continue;
    lootBotsInProgress++;
    startBotLootWorkflow(botNum, true).catch(err => {
      console.error(chalk.red(`[AutoLoot] Bot ${botNum} loot error: ${err.message}`));
      onBotLootComplete(botNum, 0);
    });
    if (lootHomeSetQueue.length > 0 && lootBotsInProgress < LOOT_CONCURRENCY) {
      await sleep(LOOT_STAGGER_MS);
    }
  }
}

// ---- Throttled TPA dispatcher — only LOOT_TPA_CONCURRENCY bots TPA at once ----
function lootDispatchNextTpa() {
  if (!lootAnchor) return;
  while (lootActiveTpaCount < LOOT_TPA_CONCURRENCY && lootPendingFirstTime.length > 0) {
    const botNum = lootPendingFirstTime.shift();
    const bs = botInstances.get(botNum);
    if (!bs || bs.isShuttingDown || !bs.client) {
      continue;
    }
    lootActiveTpaCount++;
    lootCurrentBatch.push(botNum);
    lootBotsInProgress++;
    const anchorInfo = `${lootAnchor.username} (Bot ${lootAnchor.botNumber})`;
    console.log(chalk.cyan(`[AutoLoot] [Chain] Dispatching Bot ${botNum} → ${anchorInfo} (active TPAs: ${lootActiveTpaCount}/${LOOT_TPA_CONCURRENCY}, ${lootPendingFirstTime.length} queued)`));
    startBotLootWorkflow(botNum, false).catch(err => {
      console.error(chalk.red(`[AutoLoot] Chain bot ${botNum} error: ${err.message}`));
      onBotLootComplete(botNum, 0);
    });
  }
  if (lootPendingFirstTime.length === 0 && lootActiveTpaCount === 0 && lootCurrentBatch.length === 0) {
    if (lootAnchor && lootAnchor.botState) {
      console.log(chalk.cyan(`[AutoLoot] [Chain] No pending bots — anchor Bot ${lootAnchor.botNumber} (${lootAnchor.username}) waiting`));
      if (lootAnchor._debugWaitTimer) clearTimeout(lootAnchor._debugWaitTimer);
      lootAnchor._debugWaitTimer = setTimeout(() => {
        if (lootAnchor && lootPendingFirstTime.length === 0 && lootActiveTpaCount === 0) {
          console.log(chalk.yellow(`[AutoLoot] [Chain] Anchor timeout — no more bots arrived, proceeding anchor to shardshop`));
          const anchor = lootAnchor;
          lootAnchor = null;
          lootAnchorAcceptCount = 0;
          lootActiveTpaCount = 0;
          lootFirstBotStarted = false;
          if (anchor.botState) {
            anchor.botState.lootIsAnchor = false;
            lootProceedToShardshop(anchor.botNumber);
          }
        }
      }, 120000);
    }
  }
}

// Backward compat wrapper — old call sites just call this
function lootStartNextBatch() {
  lootBatchCompleted.clear();
  lootDispatchNextTpa();
}

// ---- Called when a first-time bot finishes home set — determine anchor or proceed ----
function lootOnChainBotHomeDone(botNumber, username, botState) {
  if (!lootAnchor) {
    // First bot becomes anchor — clear the "first bot in progress" flag
    lootFirstBotStarted = false;
    lootAnchor = { botNumber, username, botState };
    lootAnchorAcceptCount = 0;
    botState.lootIsAnchor = true;
    try { botState.client?.queue('container_close', { window_id: 255 }); } catch (_) {}
    console.log(chalk.green(`[AutoLoot] [Chain] Bot ${botNumber} (${username}) is FIRST ANCHOR`));
    lootStartAnchorHealthCheck();
    lootStartNextBatch();
    return;
  }
  lootBatchCompleted.add(botNumber);
  lootAnchorAcceptCount++;
  lootLastHomeDoneTime = Date.now();
  console.log(chalk.cyan(`[AutoLoot] [Chain] Bot ${botNumber} home done (${lootBatchCompleted.size}/${lootCurrentBatch.length}) | Anchor accepts: ${lootAnchorAcceptCount}/${ANCHOR_MAX_ACCEPTS}`));

  const shouldRotate = lootAnchorAcceptCount >= ANCHOR_MAX_ACCEPTS;

  if (shouldRotate) {
    // This bot becomes new anchor — old anchor proceeds to shardshop
    const oldAnchor = lootAnchor;
    lootAnchor = { botNumber, username, botState };
    lootAnchorAcceptCount = 0;
    botState.lootIsAnchor = true;
    try { botState.client?.queue('container_close', { window_id: 255 }); } catch (_) {}
    console.log(chalk.green(`[AutoLoot] [Chain] Bot ${botNumber} (${username}) is NEW ANCHOR (after ${oldAnchor ? oldAnchor.botNumber : '?'} accepted ${ANCHOR_MAX_ACCEPTS})`));
    if (oldAnchor && oldAnchor.botState) {
      oldAnchor.botState.lootIsAnchor = false;
      console.log(chalk.cyan(`[AutoLoot] [Chain] Old anchor Bot ${oldAnchor.botNumber} → proceeding to shardshop`));
      lootProceedToShardshop(oldAnchor.botNumber);
    }
    if (lootBatchCompleted.size >= lootCurrentBatch.length) lootStartNextBatch();
  } else {
    // Not anchor — proceed to shardshop immediately
    lootProceedToShardshop(botNumber);
    if (lootBatchCompleted.size >= lootCurrentBatch.length) lootStartNextBatch();
  }
}

// ---- Bot loot complete (slot release) ----
function onBotLootComplete(botNumber, spawnersBought) {
  lootBotsInProgress = Math.max(0, lootBotsInProgress - 1);
  lootBotsCompleted++;
  lootTotalSpawnersBought += spawnersBought;

  const botState = botInstances.get(botNumber);
  lootHomeLootRelease(botNumber);
  const hq = lootHomeLootQueue.indexOf(botNumber);
  if (hq !== -1) lootHomeLootQueue.splice(hq, 1);
  if (botState) {
    botState.lootInProgress = false;
    botState.lootIsAnchor = false;
    botState.lootGuiSlots = null;
    botState.lootShardshopWindowId = null;
    botState.lootTriggered = false;
  }

  console.log(chalk.magenta(`[AutoLoot] Bot ${botNumber} done (${spawnersBought} spawners) | ${lootBotsCompleted}/${lootBotsTotal} complete | Total: ${lootTotalSpawnersBought}`));

  // Start next home-set bot from queue
  processHomeSetQueue();

  if (lootBotsCompleted >= lootBotsTotal && lootHomeSetQueue.length === 0 && lootPendingFirstTime.length === 0) {
    lootWaveActive = false;
    lootWaveTriggeredAt = Date.now();
    botShardBaseline.clear();
    botShardFirstSeen.clear();
    shardRateStartTime = null;
    console.log(chalk.magenta(`\n[AutoLoot] ═══════════════════════════════════════`));
    console.log(chalk.magenta(`[AutoLoot] Wave #${lootWaveNumber} COMPLETE! ${lootTotalSpawnersBought} spawners total`));
    console.log(chalk.magenta(`[AutoLoot] ═══════════════════════════════════════\n`));
    ChatLogsToWebhook(`✅ **Auto-Loot Wave #${lootWaveNumber} Complete!**\n${lootBotsCompleted} bots | ${lootTotalSpawnersBought} spawners bought & dropped`, 0).catch(() => {});
  }
}

// ---- Init loot state on a bot ----
function lootInitBotState(botState) {
  botState.lootInProgress = true;
  botState.lootPhase = 'starting';
  botState.lootGuiSlots = new Map();
  botState.lootInventoryItems = new Map();
  botState.lootShardshopWindowId = null;
  botState.lootSpawnersBought = 0;
  botState.lootServerConfirmed = 0;
  botState.lootOutOfShards = false;
  botState.lootBuyGeneration = Date.now();
  botState.lootLastPurchaseTime = Date.now();
  botState.lootNextInventorySlot = 17;
  botState.lootIsAnchor = false;
  botState.lootWaitingForTpaGui = false;
  botState.lootWaitingForHomesGui = false;
  botState.lootWaitingForShardshopGui = false;
  botState._lootHomeSlotHeld = false;
  if (botState._lootTpaRetryTimer) { clearTimeout(botState._lootTpaRetryTimer); botState._lootTpaRetryTimer = null; }
  // Stop human sim during loot
  botState.humanSimRunning = false;
  if (botState.setJumpHeld) botState.setJumpHeld(false);
}

// ---- Schedule TPA retry: resends /tpa after 30s if no response (max 2 retries) ----
const MAX_TPA_RETRIES = 2;
function lootScheduleTpaRetry(botNumber, botState) {
  if (botState._lootTpaRetryTimer) clearTimeout(botState._lootTpaRetryTimer);
  if (!botState._lootTpaRetryCount) botState._lootTpaRetryCount = 0;
  botState._lootTpaRetryTimer = setTimeout(() => {
    if (!botState.lootInProgress || botState.lootPhase !== 'tpa_wait' || botState.isShuttingDown) return;
    botState._lootTpaRetryCount++;
    if (botState._lootTpaRetryCount > MAX_TPA_RETRIES) {
      console.log(chalk.red(`[AutoLoot] [Bot ${botNumber}] TPA failed after ${MAX_TPA_RETRIES} retries — aborting loot`));
      botState._lootTpaRetryCount = 0;
      lootAbortAndReturn(botNumber);
      return;
    }
    const retryTarget = lootGetChainTarget(botState.minecraftUsername || botState.authenticatedUsername || 'unknown');
    console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] TPA timeout (30s) — retry ${botState._lootTpaRetryCount}/${MAX_TPA_RETRIES} /tpa ${retryTarget}`));
    botState.sendChatCommand(botState.client, `/tpa ${retryTarget}`);
    lootScheduleTpaRetry(botNumber, botState);
  }, 30000);
}

// ---- Start loot workflow for a single bot ----
// Trigger the first-time bedhome setup workflow for a bot if it isn't yet in
// bedhome.db. Centralizes the queueing logic so it can be called from
// multiple entry points:
//   - When the bot enters the AFK lobby (existing path, requireAfkLobby=true)
//   - Directly at spawn after the settings workflow (new path, requireAfkLobby=false)
// The latter is what the user requested: skip /afk entirely and have the
// bot /tpa <AUTO_TPA_TARGET> as soon as it's connected and configured.
function triggerHomeSetupIfNeeded(botState, opts = {}) {
  const { delayMs = 0, requireAfkLobby = false } = opts;
  if (!botState || !botState.client) return false;
  if (botState.lootInProgress || botState.lootTriggered || botState.homeCheckDone) return false;
  if (botState.isShuttingDown || botState.isRestarting) return false;
  botState.homeCheckDone = true;
  const doTrigger = async () => {
    try {
      if (botState.isShuttingDown || botState.isRestarting) return;
      if (botState.lootInProgress) return;
      if (requireAfkLobby && !botState.isInAfkLobby) return;
      const hasHome = await isBotHomeSet(botState.botNumber);
      if (hasHome) return;
      if (!AUTO_TPA_TARGET) {
        console.log(chalk.yellow(`[AutoLoot] [Bot ${botState.botNumber}] Not in bedhome.db but no AUTO_TPA_TARGET — skipping home setup`));
        return;
      }
      const username = botState.minecraftUsername || botState.authenticatedUsername || 'unknown';
      console.log(chalk.magenta(`[AutoLoot] [Bot ${botState.botNumber}] ${username} not in bedhome.db — queuing for home setup`));
      botState.lootTriggered = true;
      lootWaveActive = true;
      lootBotsTotal++;
      if (!lootAnchor && !lootFirstBotStarted) {
        lootFirstBotStarted = true;
        lootBotsInProgress++;
        console.log(chalk.cyan(`[AutoLoot] [Bot ${botState.botNumber}] ${username} → first bot, TPA to ${AUTO_TPA_TARGET}`));
        startBotLootWorkflow(botState.botNumber, false).catch(err => {
          console.error(chalk.red(`[AutoLoot] [Bot ${botState.botNumber}] Home setup error: ${err.message}`));
          onBotLootComplete(botState.botNumber, 0);
        });
      } else {
        lootPendingFirstTime.push(botState.botNumber);
        console.log(chalk.cyan(`[AutoLoot] [Bot ${botState.botNumber}] ${username} queued for chain (${lootPendingFirstTime.length} pending)`));
        if (lootAnchor) lootDispatchNextTpa();
      }
    } catch (err) {
      console.error(chalk.red(`[AutoLoot] [Bot ${botState.botNumber}] triggerHomeSetupIfNeeded error: ${err.message}`));
    }
  };
  if (delayMs > 0) setTimeout(doTrigger, delayMs);
  else doTrigger();
  return true;
}

async function startBotLootWorkflow(botNumber, isHomeSet) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.client) throw new Error('Bot not connected');
  const client = botState.client;
  lootInitBotState(botState);
  const username = botState.minecraftUsername || botState.authenticatedUsername || 'unknown';

  if (isHomeSet) {
    // Home already set — /home 1 → shardshop (cap concurrent /home 1 to avoid suffocation at shared home)
    botState.setAfkLobby(false);
    if (lootHomeLootActiveCount >= LOOT_HOME_LOOT_MAX) {
      console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] ${username} — /home 1 loot slots full (${lootHomeLootActiveCount}/${LOOT_HOME_LOOT_MAX}), queued`));
      botState.lootPhase = 'home_queued';
      lootHomeLootQueue.push(botNumber);
    } else {
      lootHomeLootStartHome1(botNumber, botState, client, username);
    }
  } else {
    // First-time — TPA via chain target → sethome → shardshop (or become anchor)
    const target = lootGetChainTarget(username);
    console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] ${username} → /tpa ${target} (first time)`));
    botState.lootPhase = 'tpa_wait';
    botState.setAfkLobby(false);
    botState.lootWaitingForTpaGui = true;
    botState._lootTpaRetryCount = 0;
    botState.sendChatCommand(client, `/tpa ${target}`);
    lootScheduleTpaRetry(botNumber, botState);
  }

  // Safety timeout: 5 minutes (anchors get 10 minutes)
  const timeoutMs = 5 * 60 * 1000;
  botState.lootTimeout = setTimeout(() => {
    if (botState.lootInProgress && !botState.lootIsAnchor) {
      console.log(chalk.red(`[AutoLoot] [Bot ${botNumber}] Loot timeout — aborting`));
      lootAbortAndReturn(botNumber);
    }
  }, timeoutMs);
}

// ---- After teleport detected ----
async function lootOnTeleportDetected(botNumber) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.lootInProgress || !botState.client) return;
  if (botState._lootTeleportHandled) return; // prevent double-fire
  botState._lootTeleportHandled = true;
  setTimeout(() => { if (botState) botState._lootTeleportHandled = false; }, 5000);

  const phase = botState.lootPhase;

  if (phase === 'tpa_wait') {
    // TPA accepted text → wait for actual teleport ("You teleported")
    botState.lootWaitingForTpaGui = false;
    lootActiveTpaCount = Math.max(0, lootActiveTpaCount - 1);
    console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] TPA accepted → waiting for teleport (active TPAs: ${lootActiveTpaCount})`));
    botState.lootPhase = 'tpa_accepted';
    lootDispatchNextTpa();
    botState._lootTeleportHandled = false; // Reset so "You teleported" can fire
    return;
  } else if (phase === 'tpa_accepted') {
    // Actual teleport arrived → wait 6s for combat immunity then /sethome 1
    console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Teleported → waiting 6s (combat immunity)`));
    botState.lootPhase = 'sethome';
    await sleep(6000);
    if (!botState.lootInProgress || botState.isShuttingDown) return;
    console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Sending /sethome 1`));
    botState.sendChatCommand(botState.client, '/sethome 1');
    // Fallback: if no "Home set" text within 10s, assume success
    botState._lootHomeSetFallback = setTimeout(() => {
      if (botState.lootInProgress && botState.lootPhase === 'sethome') {
        console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] Home set fallback (no text msg) — assuming success`));
        lootOnHomeSet(botNumber);
      }
    }, 10000);
  } else if (phase === 'home_wait') {
    // /home 1 teleport → go to shardshop
    if (botState._lootHomeTeleportTimeout) { clearTimeout(botState._lootHomeTeleportTimeout); botState._lootHomeTeleportTimeout = null; }
    lootProceedToShardshop(botNumber);
  }
}

// ---- After home set confirmed (first-time bot) ----
async function lootOnHomeSet(botNumber) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.lootInProgress || !botState.client) return;

  const username = botState.minecraftUsername || botState.authenticatedUsername || 'unknown';
  try {
    await markBotHomeSet(botNumber, username);
    console.log(chalk.green(`[AutoLoot] [Bot ${botNumber}] ✓ Home set saved to bedhome.db`));
  } catch (err) {
    console.log(chalk.red(`[AutoLoot] [Bot ${botNumber}] Failed to save home: ${err.message}`));
  }

  // Determine anchor role via chain logic
  lootOnChainBotHomeDone(botNumber, username, botState);
}

// ---- Home-set /home 1 slot (limits bots at shared home coords during loot) ----
function lootHomeLootStartHome1(botNumber, botState, client, username) {
  lootHomeLootActiveCount++;
  botState._lootHomeSlotHeld = true;
  console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] ${username} → /home 1 (home set) [${lootHomeLootActiveCount}/${LOOT_HOME_LOOT_MAX} at home]`));
  botState.lootPhase = 'home_wait';
  botState.sendChatCommand(client, '/home 1');
  botState._lootHomeTeleportTimeout = setTimeout(() => {
    if (botState.lootInProgress && botState.lootPhase === 'home_wait') {
      console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] /home 1 teleport timeout (10s) — home may not exist, aborting`));
      lootAbortAndReturn(botNumber);
    }
  }, 10000);
}

function lootHomeLootRelease(botNumber) {
  const bs = botInstances.get(botNumber);
  if (!bs || !bs._lootHomeSlotHeld) return;
  bs._lootHomeSlotHeld = false;
  lootHomeLootActiveCount = Math.max(0, lootHomeLootActiveCount - 1);
  lootHomeLootDrainQueue();
}

function lootHomeLootDrainQueue() {
  while (lootHomeLootQueue.length > 0 && lootHomeLootActiveCount < LOOT_HOME_LOOT_MAX) {
    const next = lootHomeLootQueue.shift();
    const nbs = botInstances.get(next);
    if (!nbs || !nbs.lootInProgress || !nbs.client || nbs.isShuttingDown) continue;
    const u = nbs.minecraftUsername || nbs.authenticatedUsername || 'unknown';
    lootHomeLootStartHome1(next, nbs, nbs.client, u);
  }
}

// ---- Proceed to shardshop (after home teleport or after anchor replacement) ----
async function lootProceedToShardshop(botNumber) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.lootInProgress || !botState.client) return;

  console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] → opening shardshop (10s delay)`));
  botState.lootPhase = 'shardshop_wait';
  botState.lootWaitingForShardshopGui = true;
  await sleep(10000);
  if (!botState.lootInProgress || !botState.client) return;
  botState.sendChatCommand(botState.client, '/shardshop');
}

// ---- Shardshop buy loop ----
async function lootStartBuying(botNumber) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.lootInProgress || !botState.client) return;

  botState.lootPhase = 'buying';
  botState.lootOutOfShards = false;
  botState.lootSpawnersBought = 0;
  botState.lootServerConfirmed = 0;
  botState.lootLastPurchaseTime = Date.now();
  const myGen = botState.lootBuyGeneration;

  while (!botState.lootOutOfShards && botState.client && botState.lootInProgress && myGen === botState.lootBuyGeneration) {
    try {
      lootClickGuiSlot(botState, 13);
      await sleep(1000);
      if (myGen !== botState.lootBuyGeneration) break;
      lootClickGuiSlot(botState, 15);
      await sleep(1000);
      if (myGen !== botState.lootBuyGeneration) break;
      botState.lootSpawnersBought++;
      if (Date.now() - botState.lootLastPurchaseTime > 15000) {
        console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] No purchase response 15s — stopping`));
        break;
      }
      if (botState.lootSpawnersBought >= 200) {
        console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] Hit 200 purchase cap`));
        break;
      }
    } catch (_) { break; }
  }
  if (myGen !== botState.lootBuyGeneration) return;

  const actualBought = botState.lootServerConfirmed;
  console.log(chalk.green(`[AutoLoot] [Bot ${botNumber}] ✓ Bought ${actualBought} spawners`));

  await sleep(1000);
  try { botState.client.queue('container_close', { window_id: botState.lootShardshopWindowId || 'first', server: false }); } catch (_) {}
  await sleep(1000);
  botState.lootPhase = 'dropping';
  await lootDropAllItems(botNumber);
  await sleep(2000);
  lootReturnToAfk(botNumber, actualBought);
}

function lootClickGuiSlot(botState, slot) {
  if (!botState.client) return;
  const slotItem = botState.lootGuiSlots?.get(slot);
  const stackId = slotItem?.stack_id || 0;
  botState.client.queue('item_stack_request', {
    requests: [{
      request_id: -Math.floor(Math.random() * 1000) - 1,
      actions: [{
        type_id: 'place',
        count: 1,
        source: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot, stack_id: stackId },
        destination: { slot_type: { container_id: 'hotbar_and_inventory', dynamic_container_id: undefined }, slot: botState.lootNextInventorySlot, stack_id: 0 }
      }],
      custom_names: [],
      cause: -1
    }]
  });
}

async function lootDropAllItems(botNumber) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.client) return;
  for (let slot = 0; slot < 36; slot++) {
    const item = botState.lootInventoryItems?.get(slot);
    if (item && item.has_stack_id && item.stack_id) {
      try {
        const containerId = slot < 9 ? 'hotbar' : 'inventory';
        botState.client.queue('item_stack_request', {
          requests: [{
            request_id: -Math.floor(Math.random() * 1000) - 1,
            actions: [{
              type_id: 'drop',
              count: item.count || 1,
              source: { slot_type: { container_id: containerId, dynamic_container_id: undefined }, slot, stack_id: item.stack_id },
              randomly: false
            }],
            custom_names: [],
            cause: -1
          }]
        });
        await sleep(200);
      } catch (_) {}
    }
  }
}

async function lootReturnToAfk(botNumber, spawnersBought) {
  const botState = botInstances.get(botNumber);
  if (!botState || !botState.client) { onBotLootComplete(botNumber, spawnersBought); return; }

  lootHomeLootRelease(botNumber);
  botState.lootPhase = 'returning';
  if (botState.lootTimeout) { clearTimeout(botState.lootTimeout); botState.lootTimeout = null; }

  console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] → Returning to AFK lobby`));
  botState.sendChatCommand(botState.client, botState.afkCommand);
  botState.awaitingAfkTeleport = true;
  botState.afkAnnounced = false;
  botState.waitingForAfkGui = true;

  const checkInterval = setInterval(() => {
    if (botState.isInAfkLobby || botState.isShuttingDown || !botState.lootInProgress) {
      clearInterval(checkInterval);
      if (botState.isInAfkLobby) {
        console.log(chalk.green(`[AutoLoot] [Bot ${botNumber}] ✓ Back in AFK lobby`));
        startAfkActions(botState, botState.client);
      }
      onBotLootComplete(botNumber, spawnersBought);
    }
  }, 2000);
  setTimeout(() => {
    clearInterval(checkInterval);
    if (botState.lootInProgress) {
      console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] AFK return timeout — disconnecting & reconnecting`));
      onBotLootComplete(botNumber, spawnersBought);
      botState.scheduleRestart('loot_afk_return_timeout');
    }
  }, 60000);
}

function lootAbortAndReturn(botNumber) {
  const botState = botInstances.get(botNumber);
  if (!botState) { onBotLootComplete(botNumber, 0); return; }
  const hq = lootHomeLootQueue.indexOf(botNumber);
  if (hq !== -1) lootHomeLootQueue.splice(hq, 1);
  const wasInTpaWait = botState.lootPhase === 'tpa_wait';
  const wasFirstBot = !lootAnchor && lootFirstBotStarted;
  if (wasInTpaWait) {
    lootActiveTpaCount = Math.max(0, lootActiveTpaCount - 1);
  }
  if (botState.lootTimeout) { clearTimeout(botState.lootTimeout); botState.lootTimeout = null; }
  if (botState._lootTpaRetryTimer) { clearTimeout(botState._lootTpaRetryTimer); botState._lootTpaRetryTimer = null; }
  if (botState._lootHomeTeleportTimeout) { clearTimeout(botState._lootHomeTeleportTimeout); botState._lootHomeTeleportTimeout = null; }
  botState.lootBuyGeneration = Date.now();
  try { botState.client?.queue('container_close', { window_id: 'first', server: false }); } catch (_) {}
  lootReturnToAfk(botNumber, botState.lootServerConfirmed || 0);

  if (wasFirstBot) {
    lootFirstBotStarted = false;
    if (lootPendingFirstTime.length > 0 && AUTO_TPA_TARGET) {
      const nextBot = lootPendingFirstTime.shift();
      const bs = botInstances.get(nextBot);
      if (bs && !bs.isShuttingDown && bs.client) {
        const username = bs.minecraftUsername || bs.authenticatedUsername || 'unknown';
        console.log(chalk.green(`[AutoLoot] [Anchor Failsafe] First bot failed — promoting Bot ${nextBot} (${username}) to TPA ${AUTO_TPA_TARGET}`));
        lootFirstBotStarted = true;
        lootBotsInProgress++;
        startBotLootWorkflow(nextBot, false).catch(err => {
          console.error(chalk.red(`[AutoLoot] [Anchor Failsafe] Bot ${nextBot} error: ${err.message}`));
          onBotLootComplete(nextBot, 0);
        });
      } else {
        console.log(chalk.yellow(`[AutoLoot] [Anchor Failsafe] Next bot ${nextBot} unavailable, retrying...`));
        setTimeout(() => lootAbortAndReturn(nextBot), 5000);
      }
    } else {
      console.log(chalk.yellow(`[AutoLoot] [Anchor Failsafe] First bot failed, no pending bots left`));
    }
  } else if (wasInTpaWait) {
    lootDispatchNextTpa();
  }
}

// ---- Restart Queue System ----
const restartQueue = [];
let isProcessingQueue = false;
let allBotsInitialized = false;
let lastAuthAttemptTime = 0;
const AUTH_RATE_LIMIT_MS = 950; // Minimum 0.75s between auth attempts (4x shorter — auth uses proxy)
const RESTART_GAP_MS = 950; // 0.5s between each createBot (per-bot reconnect delay runs in parallel from disconnect time)

// Mark auth attempt time
function markAuthAttempt() {
  lastAuthAttemptTime = Date.now();
}

async function addToRestartQueue(botNumber, restartFunction) {
  // During shard gate: gate bots also go through the queue (they get priority treatment too)
  if (shardGateActive && shardGateBotNumbers.has(botNumber)) {
    shardGateRetries++;
    if (shardGateRetries > SHARD_GATE_MAX_RETRIES) {
      console.log(chalk.red(`[ShardGate] Gate bot ${botNumber} failed ${SHARD_GATE_MAX_RETRIES} retries — skipping to next batch`));
      startNextFromShardGate();
      return;
    }
  }
  
  // Deduplication: skip if this bot is already in the queue
  if (restartQueue.some(entry => entry.botNumber === botNumber)) {
    console.log(chalk.gray(`[Queue] Bot ${botNumber} already in restart queue - skipping duplicate`));
    return;
  }
  
  // Add to queue (FIFO)
  restartQueue.push({ botNumber, restartFunction });
  console.log(chalk.yellow(`[Queue] Bot ${botNumber} queued for restart (${restartQueue.length} in queue)`));
  
  // Start processing immediately
  processRestartQueue();
}

async function processRestartQueue() {
  if (isProcessingQueue || restartQueue.length === 0) return;
  
  isProcessingQueue = true;
  
  while (restartQueue.length > 0) {
    const { botNumber, restartFunction } = restartQueue.shift();
    console.log(chalk.cyan(`[Queue] ▶ Restarting Bot ${botNumber} (${restartQueue.length} remaining in queue)`));
    
    // Mark auth attempt
    markAuthAttempt();
    
    try {
      await restartFunction();
    } catch (err) {
      console.error(chalk.red(`[Queue] Error restarting Bot ${botNumber}: ${err.message}`));
    }
    
    // Gap before next restart (serializes createBot / network to avoid races)
    if (restartQueue.length > 0) {
      console.log(chalk.gray(`[Queue] Waiting ${RESTART_GAP_MS/1000}s before next restart...`));
      await new Promise(resolve => setTimeout(resolve, RESTART_GAP_MS));
    }
  }
  
  isProcessingQueue = false;
}

// ---- Bot State Class ----
class BotState {
  constructor(botNumber) {
    this.botNumber = botNumber;
    this.processStartMs = Date.now();
    this.connectionStartTime = null; // Track when connection was established
    this.spawnTime = null; // Track when bot spawned
    this.lastPacketTime = null; // Track last packet received
    this.awaitingAfkTeleport = false;
    this.afkAnnounced = false;
    this.afkTimer = null;
    this.scannedPlayers = new Set();
    this.didEnableTeamChat = false;
    this.triedCreateTeam = false;
    this.client = null;
    this.accountConfig = null;
    this.isShuttingDown = false;
    this.connectionAttempts = 0;
    this.maxConnectionAttempts = 50;
    this.isRestarting = false;
    this.chatMessageCount = 0;
    this.lastTeamChatAttempt = 0;
    this.msaCodeExpiryTimer = null;
    this.afkCommand = getAfkCommand(botNumber);
    this.afkRetryTimer = null; // Timer for AFK teleport retry
    this.afkRetryCount = 0; // Track retry attempts
    this.waitingForAfkGui = false; // Waiting for AFK GUI to appear
    this.debugTpaWaitingForConfirm = false; // DEBUG_TPA_MODE: waiting for TPA GUI confirm
    this.debugTpaAwaitingTeleport = false; // DEBUG_TPA_MODE: waiting for move_player after TPA confirm
    this._debugTpaFarmStarted = false; // DEBUG_TPA_MODE: block farm has been kicked off this session
    this.isInAfkLobby = false;
    this.authenticatedUsername = null;
    this.minecraftUsername = null; // ADDED: Track Minecraft username separately
    this.lastCommandTime = 0;
    this.commandCooldown = 2000;
    this.lastCommandRequestId = null;
    this.lastCommand = null;
    this.isReady = false;
    this.readinessChecked = false;
    this.performingSellPrep = false;
    this.awaitingSellGui = false;
    this.awaitingSellResult = false;
    this.sellGuiProcessing = false;
    this.sellWindowId = null;
    this.sellWorkflowPromise = null;
    this.sellResolve = null;
    this.sellReject = null;
    this.sellTimeout = null;
    this.inventoryCache = new Map();
    this.postSpawnInitialized = false;
    this.standardRoutineStarted = false;
    this.sellAttempt = 0;
    this.keepaliveInterval = null;
    this.lastPingTime = null;
    this.currentPing = null;
    this.memoryCycleTimer = null; // Periodic restart to release accumulated memory
    this.connectionTimeout = null; // 2-minute spawn timeout (must be cleared on spawn + disconnect)
    this.banReason = null; // Store ban reason if bot gets banned
    // Anti-detection properties
    this.aiChatTimer = null; // Timer for AI-generated chat messages
    this.afkActionsInterval = null; // Interval for jump/attack in AFK lobby
    this.humanSimTimers = []; // All human simulation setTimeout handles
    this.humanSimRunning = false;
    this.authInputInterval = null; // Continuous player_auth_input tick timer (starts on spawn)
    this._authInputMoveHandler = null; // move_player listener for auth input position sync
    this.lastAiChatTime = 0; // Track last AI chat time
    // Position/rotation tracking for human simulation
    this.pos = { x: 0, y: 0, z: 0 };
    this.rot = { pitch: 0, yaw: 0, headYaw: 0 };
    this.runtimeEntityId = 0n;
    // Bandwidth settings workflow (visibility/chat/particles all in one /settings GUI)
    this.waitingForSettingsGui = false; // Waiting for /settings GUI to appear
    this.bandwidthSettingsChecked = false; // Have we checked the database for this session?
    this.settingsRetryCount = 0; // Track /settings retry attempts
    this.settingsRetryTimer = null; // Timer for /settings retry
    this.settingsResolve = null; // Promise resolve for settings workflow
    this.performingSettingsWorkflow = false; // True during entire settings workflow (prevents /afk during settings)
    this.isConnected = false; // Track connection state for counter idempotency
    this.killRespawnInProgress = false; // True during /kill -> respawn -> kit click -> re-sell flow
    this.killRespawnAttempt = 0; // Track kill/respawn retry count (max 3)
    this.waitingForKillGui = false; // Waiting for /kill confirmation GUI
    this._killGuiResolve = null; // Promise resolve for kill confirmation GUI
    this._deathInfoResolve = null; // Promise resolve for waiting on death_info packet
    this._disconnectHandled = false; // Prevents duplicate disconnect handling from close+disconnect events
    // ---- Stats grind state ----
    this.grindCycleRunning = false;
    this.blockFarmInProgress = false;
    this.totemBuyCompleted = false;
    this.deathGrindInProgress = false;
    this.deathGrindStartCount = 0;
    this.deathGrindTarget = 0;
    this.world = new Map(); // 'x,y,z' -> { name, runtimeId }
    this.worldChunks = new Map(); // 'cx,cz' -> ChunkColumn | parsed surface map
    this.lastPayAttempt = 0; // timestamp of last outgoing /pay
    // Block actions to inject into the next player_auth_input packet (1.21+ break API)
    this._pendingBlockActions = [];
    // Pending item-use transaction to inject into the next player_auth_input packet
    // (1.21+ placement API). One transaction at a time; consumed after one tick.
    this._pendingItemTransaction = null;
  }

  // ---- Counter management helpers (O(1) monitoring) ----
  setAfkLobby(value) {
    if (this.isInAfkLobby === value) return; // No change
    if (value && !this.isInAfkLobby) {
      afkBotCount++;
    } else if (!value && this.isInAfkLobby) {
      afkBotCount = Math.max(0, afkBotCount - 1);
    }
    this.isInAfkLobby = value;
  }
  
  setConnected(value) {
    if (this.isConnected === value) return; // No change - prevent drift
    if (value && !this.isConnected) {
      activeBotCount++;
    } else if (!value && this.isConnected) {
      activeBotCount = Math.max(0, activeBotCount - 1);
    }
    this.isConnected = value;
  }

  ensureClient(client) {
    if (!client) {
      throw new Error('Client not initialized');
    }
    return client;
  }

  setInventoryCache(windowId, items) {
    if (!items || !Array.isArray(items)) return;
    this.inventoryCache.set(windowId, items);
  }

  getCachedInventory(windowId) {
    return this.inventoryCache.get(windowId) || [];
  }

  // Unified disconnect handler - ensures one canonical log line and one scheduleRestart call
  handleDisconnect(source, data = {}) {
    // Prevent duplicate handling (close often fires after disconnect/kick_disconnect)
    if (this._disconnectHandled || this.isShuttingDown) return false;
    this._disconnectHandled = true;
    
    connectingBots.delete(this.botNumber);
    this.setConnected(false);
    
    const username = this.minecraftUsername || this.authenticatedUsername || 'unknown';
    const wasSpawned = !!this.spawnTime;
    
    // Build human-readable reason
    const { reason, bucket } = buildDisconnectReason(source, { ...data, username, wasSpawned });
    
    // Record for diagnostics
    recordDisconnect(bucket, this.botNumber, reason);
    checkDisconnectBurst();
    
    // Handle bans specially (shutdown instead of restart)
    if (bucket === 'banned') {
      const { packet } = data;
      const banMsg = packet?.message ? stripColorCodes(typeof packet.message === 'string' ? packet.message : JSON.stringify(packet.message)) : reason;
      const filteredMessage = banMsg.split('\n').filter(line => !line.includes('discord.gg')).join('\n').trim();
      this.banReason = filteredMessage;
      
      console.log(chalk.red(`[Bot ${this.botNumber}] Disconnected: "${reason}" (${username}) source=${source} - BANNED, shutting down`));
      addFaultyBot(this.botNumber);
      
      const shutdownMessage = `🚫 Bot ${this.botNumber} (${username}) has been banned: ${filteredMessage}`;
      sendToGiveupWebhook(shutdownMessage).catch(() => {});
      
      if (this.minecraftUsername) {
        ChatLogsToWebhook(`🚫 Bot ${this.botNumber} (${this.minecraftUsername}) was BANNED: ${filteredMessage}`, this.botNumber).catch(() => {});
      }
      
      botInstances.delete(this.botNumber);
      this.gracefulShutdown('banned');
      return true;
    }
    
    // Log canonical disconnect line
    console.log(chalk.yellow(`[Bot ${this.botNumber}] Disconnected: "${reason}" (${username}) source=${source} - scheduling restart`));
    
    // Schedule restart with human-readable reason
    this.scheduleRestart(reason);
    return true;
  }

  // Reset disconnect handled flag (called when creating new client)
  resetDisconnectState() {
    this._disconnectHandled = false;
    // Clear grind-related caches so new client doesn't leak memory across reconnects
    this.grindCycleRunning = false;
    this.blockFarmInProgress = false;
    this.deathGrindInProgress = false;
    this.totemBuyCompleted = false;
    this._debugTpaFarmStarted = false;
    this.deathGrindStartCount = 0;
    this.deathGrindTarget = 0;
    if (this.world && this.world.size) this.world.clear();
    if (this.worldChunks && this.worldChunks.size) this.worldChunks.clear();
  }

  resetSellWorkflow(reason = 'reset') {
    this.performingSellPrep = false;
    this.awaitingSellGui = false;
    this.awaitingSellResult = false;
    this.sellGuiProcessing = false;
    this.sellWindowId = null;
    if (this.sellTimeout) {
      clearTimeout(this.sellTimeout);
      this.sellTimeout = null;
    }
    if (reason !== 'completed' && this.sellWorkflowPromise && this.sellReject) {
      try {
        this.sellReject(new Error(`Sell workflow reset: ${reason}`));
      } catch (_) {}
    }
    this.sellWorkflowPromise = null;
    this.sellResolve = null;
    this.sellReject = null;
  }

  async startKillRespawnWorkflow(client, options = {}) {
    const { skipSell = false, resetAttempts = false } = options;
    if (resetAttempts) this.killRespawnAttempt = 0;
    if (this.killRespawnInProgress || this.isShuttingDown || this.isRestarting) return;
    this.killRespawnAttempt++;
    if (this.killRespawnAttempt > 3) {
      console.log(chalk.red(`[Bot ${this.botNumber}] [KillRespawn] Max attempts (3) reached — marking ready and continuing`));
      this.killRespawnInProgress = false;
      return false;
    }
    this.killRespawnInProgress = true;
    this.ensureClient(client);
    console.log(chalk.magenta(`[Bot ${this.botNumber}] [KillRespawn] No items detected — /kill + confirm + respawn + re-sell (attempt ${this.killRespawnAttempt}/3)`));

    try {
      // 1. Close any open windows (sell GUI)
      try { client.queue('container_close', { window_id: 'first', server: false }); } catch (_) {}
      await sleep(1000);

      // 2. Send /kill — opens a confirmation GUI on the server
      this.waitingForKillGui = true;
      const guiPromise = new Promise((resolve) => {
        this._killGuiResolve = resolve;
        setTimeout(() => resolve(null), 15000);
      });
      this.sendChatCommand(client, '/kill');
      console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Sent /kill, waiting for confirmation GUI...`));

      // 3. Wait for the kill confirmation GUI (inventory_content handler resolves this)
      const guiData = await guiPromise;
      this._killGuiResolve = null;
      this.waitingForKillGui = false;

      if (!guiData && !this.isShuttingDown) {
        console.log(chalk.yellow(`[Bot ${this.botNumber}] [KillRespawn] Kill confirmation GUI not received — retrying`));
        this.killRespawnInProgress = false;
        return this.startKillRespawnWorkflow(client, options);
      }
      if (this.isShuttingDown || this.isRestarting) return false;

      const { windowId: killWinId, items: killItems } = guiData;
      console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Confirmed kill GUI (window=${killWinId}, ${killItems.length} slots)`));
      await sleep(1500);

      // 4. Click slot 15 in the confirmation GUI to confirm /kill (take + place to hotbar)
      const confirmItem = killItems[15];
      if (confirmItem && confirmItem.stack_id && confirmItem.network_id) {
        console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Clicking confirm at slot 15 (${getItemName(confirmItem)})`));

        // Set up death detection BEFORE clicking so we don't miss the packet
        const deathPromise = new Promise((resolve) => {
          this._deathInfoResolve = resolve;
          setTimeout(() => resolve(false), 15000);
        });

        client.queue('item_stack_request', {
          requests: [{
            request_id: -900,
            actions: [{
              type_id: 'take',
              count: 1,
              source: { slot_type: { container_id: 'container' }, slot: 15, stack_id: confirmItem.stack_id },
              destination: { slot_type: { container_id: 'cursor' }, slot: 0, stack_id: 0 }
            }],
            custom_names: [],
            cause: -1
          }]
        });
        await sleep(2000);
        client.queue('item_stack_request', {
          requests: [{
            request_id: -901,
            actions: [{
              type_id: 'place',
              count: 1,
              source: { slot_type: { container_id: 'cursor' }, slot: 0, stack_id: confirmItem.stack_id },
              destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: 1, stack_id: 0 }
            }],
            custom_names: [],
            cause: -1
          }]
        });
        console.log(chalk.green(`[Bot ${this.botNumber}] [KillRespawn] Kill confirm clicked (slot 15 → hotbar 1)`));

        // 5. Wait for death signal (death_info, set_health=0, or respawn state=1)
        console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Waiting for death signal...`));
        const gotDeath = await deathPromise;
        this._deathInfoResolve = null;

        if (!gotDeath && !this.isShuttingDown) {
          console.log(chalk.yellow(`[Bot ${this.botNumber}] [KillRespawn] No death signal after confirm — retrying`));
          this.killRespawnInProgress = false;
          return this.startKillRespawnWorkflow(client, options);
        }
      } else {
        console.log(chalk.yellow(`[Bot ${this.botNumber}] [KillRespawn] No item at slot 15 in kill GUI — retrying`));
        try { client.queue('container_close', { window_id: killWinId, server: false }); } catch (_) {}
        this.killRespawnInProgress = false;
        return this.startKillRespawnWorkflow(client, options);
      }
      if (this.isShuttingDown || this.isRestarting) return false;

      console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Death confirmed, sending respawn packets`));
      await sleep(1000);

      // 6. Send respawn state=2 (click respawn button on death screen)
      const eid = this.runtimeEntityId ? this.runtimeEntityId.toString() : (client.entityId?.toString() || '0');
      client.queue('respawn', {
        position: { x: 0, y: 0, z: 0 },
        state: 2,
        runtime_entity_id: eid
      });
      await sleep(500);

      // 7. Send player_action respawn to finalize
      client.queue('player_action', {
        runtime_entity_id: eid,
        action: 'respawn',
        position: { x: 0, y: 0, z: 0 },
        result_position: { x: 0, y: 0, z: 0 },
        face: -1
      });

      console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Respawn packets sent, waiting for spawn...`));
      await sleep(8000);

      if (skipSell) {
        // Caller (grind loop) will handle the next /rtp west + /sell itself.
        // Just clear state and return success.
        console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Skip-sell mode — handing back to caller`));
        this.killRespawnInProgress = false;
        this.performingSellPrep = false;
        this.awaitingSellGui = false;
        this.sellGuiProcessing = false;
        return true;
      }

      // 8. Bot spawns in lobby after respawn — need /rtp west then /sell
      console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Sending /rtp west...`));
      markRtpSent(this, '/rtp west');
      this.sendChatCommand(client, '/rtp west');
      await sleep(10000);

      // 9. Re-trigger sell workflow
      console.log(chalk.cyan(`[Bot ${this.botNumber}] [KillRespawn] Sending /sell...`));
      this.killRespawnInProgress = false;
      this.performingSellPrep = false;
      this.awaitingSellGui = false;
      this.sellGuiProcessing = false;

      this.sendChatCommand(client, '/sell');
      this.awaitingSellGui = true;
      this.awaitingSellResult = true;
      return true;

    } catch (err) {
      console.error(chalk.red(`[Bot ${this.botNumber}] [KillRespawn] Error: ${err.message}`));
      this.killRespawnInProgress = false;
      this.waitingForKillGui = false;
      return false;
    }
  }

  async startReadinessSellWorkflow(client) {
    if (this.performingSellPrep || this.isReady) return;
    this.ensureClient(client);

    this.performingSellPrep = true;
    this.sellAttempt += 1;
    console.log(chalk.cyan(withPing(this, `[Bot ${this.botNumber}] [ReadyWorkflow] Starting readiness sell workflow (attempt ${this.sellAttempt})`)));

    this.sellWorkflowPromise = new Promise((resolve, reject) => {
      this.sellResolve = resolve;
      this.sellReject = reject;
    });

    try {
      await sleep(2000);
      markRtpSent(this, '/rtp west');
      this.sendChatCommand(client, '/rtp west');
      console.log(chalk.cyan(withPing(this, `[Bot ${this.botNumber}] [ReadyWorkflow] Sent /rtp west`)));

      await sleep(10000);
      this.sendChatCommand(client, '/sell');
      console.log(chalk.cyan(withPing(this, `[Bot ${this.botNumber}] [ReadyWorkflow] Sent /sell command`)));

      this.awaitingSellGui = true;
      this.awaitingSellResult = true;

      this.sellTimeout = setTimeout(() => {
        console.log(chalk.yellow(`[Bot ${this.botNumber}] [ReadyWorkflow] Sell workflow timed out`));
        this.resetSellWorkflow('timeout');
        this.scheduleRestart('ready_workflow_timeout');
      }, 60000);

      return await this.sellWorkflowPromise;
    } catch (err) {
      console.log(chalk.red(`[Bot ${this.botNumber}] [ReadyWorkflow] Error starting workflow: ${err.message}`));
      this.resetSellWorkflow('start_error');
      throw err;
    }
  }

  async putAllInventoryIntoSellGui(client, windowId, playerInventory) {
    if (!this.awaitingSellGui || this.sellGuiProcessing) return;
    this.ensureClient(client);
    this.sellGuiProcessing = true;
    this.sellWindowId = windowId;

    try {
      const inventoryItems = Array.isArray(playerInventory) ? playerInventory : [];
      const actions = [];
      let itemsMoved = 0;

      inventoryItems.forEach((item, slot) => {
        if (!item || !item.stack_id || !item.count || item.count <= 0 || !item.network_id) return;
        actions.push({
          type_id: 'place',
          count: item.count,
          source: {
            slot_type: {
              container_id: 'hotbar_and_inventory',
              dynamic_container_id: undefined
            },
            slot,
            stack_id: item.stack_id
          },
          destination: {
            slot_type: {
              container_id: 'container',
              dynamic_container_id: undefined
            },
            slot: itemsMoved,
            stack_id: 0
          }
        });
        itemsMoved++;
      });

      if (actions.length === 0) {
        console.log(chalk.yellow(`[Bot ${this.botNumber}] [ReadyWorkflow] No items in player inventory to sell`));
        client.queue('container_close', { window_id: windowId, server: false });
        console.log(chalk.cyan(`[Bot ${this.botNumber}] [ReadyWorkflow] Closed sell GUI (no items)`));
        this.awaitingSellGui = false;
        this.sellGuiProcessing = false;
        
        if (!this.isReady && this.killRespawnAttempt < 3) {
          // Trigger /kill -> respawn -> kit click -> re-sell
          const success = await this.startKillRespawnWorkflow(client);
          if (success) {
            // Re-sell was triggered, workflow continues via sell GUI handler
            return;
          }
          // Kill/respawn failed after retries — fall through to mark ready
        }

        if (!this.isReady) {
          console.log(chalk.yellow(`[Bot ${this.botNumber}] Bot is NOT READY and has no items - marking as READY and continuing`));
          await sendNoItemsWebhook(this.botNumber);
          try {
            await new Promise((resolve, reject) => {
              readinessDb.run(
                `INSERT OR REPLACE INTO bot_readiness (bot_number, ready) VALUES (?, ?)`,
                [this.botNumber, 1],
                (err) => {
                  if (err) reject(err);
                  else resolve();
                }
              );
            });
            this.isReady = true;
            console.log(chalk.green(`[Bot ${this.botNumber}] Successfully marked as READY in database`));
          } catch (err) {
            console.error(chalk.red(`[Bot ${this.botNumber}] Failed to mark as ready: ${err.message}`));
          }
          if (this.sellResolve) {
            this.sellResolve();
            this.sellResolve = null;
          }
          this.resetSellWorkflow('completed');
        } else {
          console.log(chalk.green(`[Bot ${this.botNumber}] Bot is READY - no items is normal (already sold everything)`));
          if (this.sellResolve) {
            this.sellResolve();
            this.sellResolve = null;
          }
          this.resetSellWorkflow('no_items_ready_bot');
        }
      }

      const packet = {
        requests: [
          {
            request_id: -Math.floor(Math.random() * 1000) - 1,
            actions,
            custom_names: [],
            cause: -1
          }
        ]
      };

      console.log(chalk.cyan(`[Bot ${this.botNumber}] [ReadyWorkflow] Moving ${actions.length} items from inventory into sell GUI`));
      client.queue('item_stack_request', packet);
      await sleep(2000);

      client.queue('container_close', { window_id: windowId, server: false });
      console.log(chalk.cyan(`[Bot ${this.botNumber}] [ReadyWorkflow] Closed sell GUI manually`));

      this.awaitingSellGui = false;
      this.sellGuiProcessing = false;
    } catch (err) {
      console.log(chalk.red(`[Bot ${this.botNumber}] [ReadyWorkflow] Error moving items to sell GUI: ${err.message}`));
      this.sellGuiProcessing = false;
    }
  }

  async handleReadyWorkflowSuccess() {
    if (this.sellTimeout) {
      clearTimeout(this.sellTimeout);
      this.sellTimeout = null;
    }

    this.isReady = true;
    await markBotReady(this.botNumber).catch((err) => {
      console.log(chalk.red(`[Bot ${this.botNumber}] [ReadyWorkflow] Failed to mark ready in DB: ${err.message}`));
    });

    console.log(chalk.green(`[Bot ${this.botNumber}] [ReadyWorkflow] Sell workflow complete. Bot marked as ready.`));
    
    this.setAfkLobby(false);
    this.afkAnnounced = false;
    
    if (this.sellResolve) {
      this.sellResolve();
    }
    this.resetSellWorkflow('completed');
  }

  waitForAfkTeleport() {
    this.awaitingAfkTeleport = true;
    this.afkAnnounced = false;
    this.waitingForAfkGui = true; // Wait for GUI to appear
    if (this.afkRetryTimer) clearTimeout(this.afkRetryTimer);
    
    // Set 15-second timeout to detect if GUI didn't appear
    this.afkRetryTimer = setTimeout(() => {
      if (this.isShuttingDown || this.isRestarting) return;
      // Don't retry /afk while a grind cycle owns the bot — it does its own
      // /rtp + break/place loop and we don't want to interrupt with /afk
      // teleports halfway through a workflow.
      if (this.grindCycleRunning) {
        this.waitingForAfkGui = false;
        this.awaitingAfkTeleport = false;
        return;
      }
      if (this.waitingForAfkGui && !this.isInAfkLobby) {
        this.afkRetryCount++;
        
        // Max 30 retries — if /afk still doesn't work, restart the bot
        if (this.afkRetryCount >= 30) {
          console.log(chalk.red(`[Bot ${this.botNumber}] AFK retry limit (30) reached — restarting bot`));
          this.awaitingAfkTeleport = false;
          this.waitingForAfkGui = false;
          this.scheduleRestart('afk_retry_limit');
          return;
        }
        
        console.log(chalk.yellow(`[Bot ${this.botNumber}] No AFK GUI detected (retry #${this.afkRetryCount}/30)`));
        this.sendChatCommand(this.client, this.afkCommand);
        this.waitForAfkTeleport(); // Recursively retry
      }
    }, 15000); // 15 seconds
  }

  randomTeamName(len = 8) {
    return uuidv4().replace(/-/g, '').slice(0, len);
  }

  scheduleCodeExpiry(expiresIn) {
    if (this.msaCodeExpiryTimer) {
      clearTimeout(this.msaCodeExpiryTimer);
    }
    const restartDelay = Math.max(0, (expiresIn * 1000) - 30000);
    this.msaCodeExpiryTimer = setTimeout(() => {
      console.log(chalk.yellow(`[Bot ${this.botNumber}] MSA code expired or about to expire, restarting...`));
      this.scheduleRestart('msa_code_expired');
    }, restartDelay);
  }

  async gracefulShutdown(reason = 'shutdown') {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    
    // Stop the AFK-mode grind scheduler poller so it doesn't try to start
    // a new grind cycle on a dead client.
    if (this._afkGrindPollTimer) {
      clearInterval(this._afkGrindPollTimer);
      this._afkGrindPollTimer = null;
    }
    if (this.connectionTimeout) {
      clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
    }
    if (this.msaCodeExpiryTimer) {
      clearTimeout(this.msaCodeExpiryTimer);
      this.msaCodeExpiryTimer = null;
    }
    
    if (this.sellTimeout) {
      clearTimeout(this.sellTimeout);
      this.sellTimeout = null;
    }

    if (this.keepaliveInterval) {
      clearInterval(this.keepaliveInterval);
      this.keepaliveInterval = null;
    }
    
    if (this.gcInterval) {
      clearInterval(this.gcInterval);
      this.gcInterval = null;
    }
    
    if (this.memoryCycleTimer) {
      clearTimeout(this.memoryCycleTimer);
      this.memoryCycleTimer = null;
    }
    
    // Clean up AFK retry timers (prevents zombie /afk loops after disconnect)
    if (this.afkRetryTimer) {
      clearTimeout(this.afkRetryTimer);
      this.afkRetryTimer = null;
    }
    if (this.afkTimer) {
      clearTimeout(this.afkTimer);
      this.afkTimer = null;
    }
    this.waitingForAfkGui = false;
    this.awaitingAfkTeleport = false;
    this.afkRetryCount = 0;
    this.waitingForSettingsGui = false;
    this.settingsRetryCount = 0;
    this.performingSettingsWorkflow = false;
    this.killRespawnInProgress = false;
    this.waitingForKillGui = false;
    this._killGuiResolve = null;
    this._deathInfoResolve = null;
    if (this.settingsRetryTimer) {
      clearTimeout(this.settingsRetryTimer);
      this.settingsRetryTimer = null;
    }
    if (this.settingsResolve) {
      this.settingsResolve('shutdown');
      this.settingsResolve = null;
    }

    // Clean up anti-detection timers
    if (this.aiChatTimer) {
      clearTimeout(this.aiChatTimer);
      this.aiChatTimer = null;
    }
    if (this.afkActionsInterval) {
      clearInterval(this.afkActionsInterval);
      this.afkActionsInterval = null;
    }
    // Clean up human simulation timers
    this.humanSimRunning = false;
    if (this.setJumpHeld) this.setJumpHeld(false);
    for (const t of this.humanSimTimers) clearTimeout(t);
    this.humanSimTimers = [];
    stopAuthInput(this);

    this.performingSellPrep = false;
    this.awaitingSellGui = false;
    this.awaitingSellResult = false;
    this.sellGuiProcessing = false;
    this.sellWindowId = null;
    this.sellWorkflowPromise = null;
    this.sellResolve = null;
    this.sellReject = null;
    this.postSpawnInitialized = false;
    this.standardRoutineStarted = false;
    
    // Clean up loot state
    if (this.lootTimeout) { clearTimeout(this.lootTimeout); this.lootTimeout = null; }
    if (this.lootIsAnchor && lootAnchor && lootAnchor.botNumber === this.botNumber) {
      console.log(chalk.yellow(`[AutoLoot] Anchor Bot ${this.botNumber} shutting down — clearing anchor`));
      lootAnchor = null;
      lootAnchorAcceptCount = 0;
      lootActiveTpaCount = 0;
      lootFirstBotStarted = false;
    }
    if (this.lootPhase === 'tpa_wait') {
      lootActiveTpaCount = Math.max(0, lootActiveTpaCount - 1);
    }
    if (this.lootInProgress) {
      this.lootBuyGeneration = Date.now(); // Kill buy loop
      onBotLootComplete(this.botNumber, this.lootServerConfirmed || 0);
    }
    this.lootInProgress = false;
    this.lootIsAnchor = false;
    this.lootPhase = null;
    this.lootGuiSlots = null;
    this.lootInventoryItems = null;
    this.homeCheckDone = false;
    this.lootTriggered = false;

    const mins = Math.max(0, Math.round((Date.now() - this.processStartMs) / 60000));
    const usernameForWebhook = this.minecraftUsername || this.authenticatedUsername || 'unknown'; // Use Minecraft username
    try {
      await logToWebhook(`Bot ${usernameForWebhook} has been shut down (Total uptime: ${mins} minutes) - Reason: ${reason}`, this.botNumber);
    } catch (_) {}
    
    // Remove from restart queue if present
    const queueIndex = restartQueue.findIndex(entry => entry.botNumber === this.botNumber);
    if (queueIndex !== -1) {
      restartQueue.splice(queueIndex, 1);
      console.log(chalk.gray(`[Queue] Removed Bot ${this.botNumber} from restart queue during shutdown`));
    }
    
    // Decrement counters before removing listeners (close handler won't fire)
    this.setConnected(false);
    this.setAfkLobby(false);

    if (this.client) {
      this.client.removeAllListeners();
      try { this.client.close(); } catch (_) {}
    }
    
    console.log(chalk.yellow(`[Bot ${this.botNumber}] Shutdown complete (${reason})`));
  }

  scheduleRestart(reason = 'disconnected') {
    if (this.isShuttingDown || this.isRestarting) return;
    this.isRestarting = true; // Set immediately to prevent duplicate calls from close+disconnect events

    // Stop the AFK-mode grind scheduler poller so it doesn't try to launch
    // a grind cycle on a client that's about to be torn down.
    if (this._afkGrindPollTimer) {
      clearInterval(this._afkGrindPollTimer);
      this._afkGrindPollTimer = null;
    }

    // Record diagnostics for internal restarts (not already recorded by handleDisconnect)
    if (!this._disconnectHandled) {
      const { reason: normalizedReason, bucket } = buildDisconnectReason('internal', { internalReason: reason });
      recordDisconnect(bucket, this.botNumber, normalizedReason);
      checkDisconnectBurst();
    }

    // Check if error is about missing Xbox profile - shutdown instead of restart
    if (reason && reason.toLowerCase().includes('xbox profile')) {
      console.error(chalk.red(`[Bot ${this.botNumber}] Xbox profile error detected. Shutting down bot instead of restarting.`));
      console.error(chalk.red(`[Bot ${this.botNumber}] Reason: ${reason}`));
      addFaultyBot(this.botNumber);
      botInstances.delete(this.botNumber);
      this.gracefulShutdown('xbox_profile_missing');
      return;
    }

    // Check if error is authentication-related (429/401) - add extra delay to prevent simultaneous retries
    let authErrorDelay = 0;
    if (reason && (reason.includes('429') || reason.includes('401') || reason.includes('Unauthorized') || reason.includes('Too Many Requests'))) {
      // Stagger auth retries by bot number to prevent memory corruption from simultaneous auth requests
      // Use larger stagger (0-119 seconds) to prevent crashes across all processes
      authErrorDelay = (this.botNumber * 2000) + Math.floor(Math.random() * 5000); // 0-119s + random 0-5s
      console.warn(chalk.yellow(`[Bot ${this.botNumber}] Auth error detected - adding ${(authErrorDelay/1000).toFixed(1)}s stagger to prevent crash`));
    }

    // Policy kick backoff: when server says "max accounts online" or "internet provider" block,
    // add significant delay + stagger to prevent reconnect storms that hit the same limit
    let policyKickDelay = 0;
    const reasonLower = (reason || '').toLowerCase();
    if (reasonLower.includes('max accounts') || reasonLower.includes('max number of accounts')) {
      // Max accounts policy: longer backoff (30-90s base + stagger)
      const recentMaxAccountKicks = disconnectBuckets.policy_max_accounts.filter(e => Date.now() - e.ts < 60000).length;
      const backoffMultiplier = Math.min(recentMaxAccountKicks + 1, 5); // Progressive backoff
      policyKickDelay = (30000 + Math.random() * 60000) * backoffMultiplier + (this.botNumber % 30) * 1000;
      console.warn(chalk.yellow(`[Bot ${this.botNumber}] Max accounts policy kick - backing off ${(policyKickDelay/1000).toFixed(1)}s (${recentMaxAccountKicks} recent kicks)`));
    } else if (reasonLower.includes('internet provider') || reasonLower.includes('provider')) {
      // Provider block: very long backoff (2-5 minutes)
      policyKickDelay = 120000 + Math.random() * 180000 + (this.botNumber % 30) * 2000;
      console.warn(chalk.yellow(`[Bot ${this.botNumber}] Provider policy kick - backing off ${(policyKickDelay/1000).toFixed(1)}s`));
    }

    // Clear AFK retry timers to stop zombie /afk loops
    if (this.afkRetryTimer) {
      clearTimeout(this.afkRetryTimer);
      this.afkRetryTimer = null;
    }
    if (this.afkTimer) {
      clearTimeout(this.afkTimer);
      this.afkTimer = null;
    }
    this.waitingForAfkGui = false;
    this.awaitingAfkTeleport = false;
    this.afkRetryCount = 0;

    this.setAfkLobby(false);
    this.didEnableTeamChat = false;
    this.triedCreateTeam = false;
    this.chatMessageCount = 0;
    this.lastTeamChatAttempt = 0;
    this.performingSellPrep = false;
    this.awaitingSellGui = false;
    this.awaitingSellResult = false;
    this.sellGuiProcessing = false;
    this.sellWindowId = null;
    this.postSpawnInitialized = false;
    this.standardRoutineStarted = false;

    if (this.sellTimeout) {
      clearTimeout(this.sellTimeout);
      this.sellTimeout = null;
    }

    this.resetSellWorkflow('restart');

    // Clean up loot state on restart
    if (this.lootTimeout) { clearTimeout(this.lootTimeout); this.lootTimeout = null; }
    if (this.lootIsAnchor && lootAnchor && lootAnchor.botNumber === this.botNumber) {
      console.log(chalk.yellow(`[AutoLoot] Anchor Bot ${this.botNumber} restarting — clearing anchor`));
      lootAnchor = null;
      lootAnchorAcceptCount = 0;
      lootActiveTpaCount = 0;
      lootFirstBotStarted = false;
    }
    if (this.lootPhase === 'tpa_wait') {
      lootActiveTpaCount = Math.max(0, lootActiveTpaCount - 1);
    }
    if (this.lootInProgress) {
      this.lootBuyGeneration = Date.now();
      onBotLootComplete(this.botNumber, this.lootServerConfirmed || 0);
    }
    this.lootInProgress = false;
    this.lootIsAnchor = false;
    this.lootPhase = null;
    this.lootGuiSlots = null;
    this.lootInventoryItems = null;
    this.lootWaitingForTpaGui = false;
    this.lootWaitingForHomesGui = false;
    this.lootWaitingForShardshopGui = false;
    this.homeCheckDone = false;
    this.lootTriggered = false;

    // ---- IMMEDIATE MEMORY CLEANUP ----
    // Kill old client NOW instead of waiting for createBot (prevents memory buildup in restart queue)
    // close() chains: bedrock close() → this.connection?.close() → jsp-raknet close()
    //   jsp-raknet close() stops tick interval, closes UDP socket, nulls connection
    if (this.client) {
      const oldClient = this.client;
      this.client = null;
      try {
        clientToBotNumber.delete(oldClient);
        oldClient.close(); // Properly chains through bedrock → jsp-raknet cleanup
      } catch (_) {}
      try { oldClient.removeAllListeners(); } catch (_) {}
    }

    // Clear accumulated data structures
    this.inventoryCache.clear();
    this.scannedPlayers.clear();

    // Clear all intervals/timers to stop background work
    if (this.connectionTimeout) {
      clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
    }
    if (this.keepaliveInterval) {
      clearInterval(this.keepaliveInterval);
      this.keepaliveInterval = null;
    }
    if (this.memoryCycleTimer) {
      clearTimeout(this.memoryCycleTimer);
      this.memoryCycleTimer = null;
    }
    if (this.msaCodeExpiryTimer) {
      clearTimeout(this.msaCodeExpiryTimer);
      this.msaCodeExpiryTimer = null;
    }
    // Clean up anti-detection timers
    if (this.aiChatTimer) {
      clearTimeout(this.aiChatTimer);
      this.aiChatTimer = null;
    }
    if (this.afkActionsInterval) {
      clearInterval(this.afkActionsInterval);
      this.afkActionsInterval = null;
    }
    this.humanSimRunning = false;
    if (this.setJumpHeld) this.setJumpHeld(false);
    for (const t of this.humanSimTimers) clearTimeout(t);
    this.humanSimTimers = [];
    stopAuthInput(this);
    if (this.settingsRetryTimer) {
      clearTimeout(this.settingsRetryTimer);
      this.settingsRetryTimer = null;
    }
    if (this.settingsResolve) {
      this.settingsResolve('restart');
      this.settingsResolve = null;
    }
    this.waitingForSettingsGui = false;
    this.performingSettingsWorkflow = false;
    this.killRespawnInProgress = false;
    this.waitingForKillGui = false;
    this._killGuiResolve = null;
    this._deathInfoResolve = null;
    this.bandwidthSettingsChecked = false;
    this.readinessChecked = false;

    this.connectionAttempts++;
    
    // Calculate total delay (base delay + auth error stagger + policy kick backoff)
    const totalDelay = RESTART_DELAY_MS + authErrorDelay + policyKickDelay;
    
    // Earliest time this bot may reconnect — counted from disconnect, not from queue position
    const earliestRestartAt = Date.now() + totalDelay;
    
    if (policyKickDelay > 0) {
      console.log(chalk.yellow(`[Bot ${this.botNumber}] Policy kick - queued restart; earliest reconnect in ${(totalDelay/1000).toFixed(1)}s (Attempt ${this.connectionAttempts}/${this.maxConnectionAttempts})`));
    } else if (authErrorDelay > 0) {
      console.log(chalk.yellow(`[Bot ${this.botNumber}] Auth error - queued restart; earliest reconnect in ${(totalDelay/1000).toFixed(1)}s (Attempt ${this.connectionAttempts}/${this.maxConnectionAttempts})`));
    } else {
      console.log(chalk.yellow(`[Bot ${this.botNumber}] Queued restart; earliest reconnect in ${RESTART_DELAY_MS/1000}s (Reason: ${reason}) - Attempt ${this.connectionAttempts}/${this.maxConnectionAttempts}`));
    }
    
    // Queue serializes createBot with RESTART_GAP_MS; per-bot delay is parallel (earliestRestartAt)
    addToRestartQueue(this.botNumber, async () => {
      // Safety: if max attempts exceeded, shut down permanently
      if (this.connectionAttempts >= this.maxConnectionAttempts) {
        console.error(chalk.red(`[Bot ${this.botNumber}] Max connection attempts (${this.maxConnectionAttempts}) reached. Giving up.`));
        const usernameForGiveup = this.minecraftUsername || this.authenticatedUsername || this.accountConfig?.label || 'unknown';
        const giveupMessage = `🚨 Bot ${this.botNumber} (${usernameForGiveup}) GAVE UP after ${this.maxConnectionAttempts} failed connection attempts. Last reason: ${reason}`;
        sendToGiveupWebhook(giveupMessage).catch(() => {});
        gaveUpBotCount++;
        botInstances.delete(this.botNumber);
        this.gracefulShutdown('max_attempts_reached');
        return;
      }
      
      const waitMs = Math.max(0, earliestRestartAt - Date.now());
      if (waitMs > 0) {
        console.log(chalk.gray(`[Queue] Bot ${this.botNumber}: waiting ${(waitMs / 1000).toFixed(1)}s until scheduled reconnect time...`));
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
      
      console.log(chalk.cyan(`[Bot ${this.botNumber}] ▶ Restarting NOW (Attempt ${this.connectionAttempts}/${this.maxConnectionAttempts})`));
      if (this.client) {
        this.client.removeAllListeners();
        try { this.client.close(); } catch (_) {}
        this.client = null;
      }
      try {
        await createBot(this.botNumber);
      } catch (err) {
        console.error(chalk.red(`[Bot ${this.botNumber}] Restart failed: ${err.message}`));
        this.isRestarting = false; // Reset so future restarts can happen
      }
    });
  }


  sendChatCommand(client, command, silent = false) {
    if (this.isShuttingDown || this.isRestarting) return;
    const now = Date.now();
    if (now - this.lastCommandTime < this.commandCooldown) {
      setTimeout(() => {
        if (!this.isShuttingDown && !this.isRestarting) {
          this.sendChatCommand(client, command, silent);
        }
      }, this.commandCooldown - (now - this.lastCommandTime));
      return;
    }

    this.lastCommandTime = now;
    if (!silent) {
      console.log(chalk.cyan(withPing(this, `[Bot ${this.botNumber}] Sending command: "${command}"`)));
    }
    
    // Use Minecraft username if available, otherwise fallback
    const playerName = this.minecraftUsername || this.authenticatedUsername || this.accountConfig?.label || 'Player';
    
    try {
      const originUuid = client?.profile?.uuid || uuidv4();
      const requestId = uuidv4().replace(/-/g, '').slice(0, 16);
      this.lastCommandRequestId = requestId;
      this.lastCommand = command;
      const commandPacket = {
        command: command,
        origin: {
          type: 'player',
          uuid: originUuid,
          request_id: requestId,
          player_entity_id: 0n
        },
        internal: false,
        version: '82'
      };
      client.queue('command_request', commandPacket);
      if (!silent) {
        console.log(chalk.cyan(withPing(this, `[Bot ${this.botNumber}] Command sent via command_request: "${command}" (as ${playerName})`)));
      }
      return;
    } catch (err1) {
      console.log(chalk.yellow(`[Bot ${this.botNumber}] command_request failed: ${err1.message}`));
    }
    
    try {
      const textPacket = {
        needs_translation: false,
        category: 'authored',
        type: 'chat',
        source_name: playerName,
        message: command,
        xuid: '',
        platform_chat_id: '',
        has_filtered_message: false
      };
      client.queue('text', textPacket);
      console.log(chalk.green(withPing(this, `[Bot ${this.botNumber}] Command sent via text packet: "${command}" (as ${playerName})`)));
      return;
    } catch (err2) {
      console.log(chalk.yellow(`[Bot ${this.botNumber}] text packet failed: ${err2.message}`));
    }
    
    console.error(chalk.red(`[Bot ${this.botNumber}] All methods failed for command: "${command}"`));
  }
}

// ---- Create and manage individual bot ----
async function createBedrockClient(botState) {
  try {
    // Rotate skin session token so Floodgate/Geyser treat this connection as a new
    // skin upload rather than serving its cached fallback for the previous SkinId.
    rotateSkinSessionToken(botState.botNumber);

    // Check auth cache status before connecting
    checkAuthCacheStatus(botState.botNumber, botState.accountConfig.cacheFolder);
    
    // Proxy is already configured globally at module load time
    if (USE_PROXY) {
      // Calculate which proxy config to use (3 bots per proxy)
      const proxyIndex = Math.floor((botState.botNumber - 1) / 3) + 1;
      const proxyEnvKey = `PROXY${proxyIndex}`;
      const proxyString = process.env[proxyEnvKey];
      
      if (proxyString) {
        // Parse format: host:port:username:password
        // Username may contain colons (e.g., session-X-ttl-Y), so split carefully
        const parts = proxyString.split(':');
        const proxyConfig = {
          host: parts[0],
          port: parseInt(parts[1]),
          username: parts.slice(2, -1).join(':'), // Join all middle parts (handles colons in username)
          password: parts[parts.length - 1]
        };
        
        // Only verify proxy IP if DEBUG_IP=true (saves HTTP calls in production)
        if (DEBUG_IP) {
          Promise.resolve(checkIPThroughSocks5(proxyConfig))
            .then(proxyIP => {
              console.log(chalk.green(`[Bot ${botState.botNumber}] Proxy IP: ${proxyIP} (using ${proxyEnvKey})`));
            })
            .catch(ipErr => {
              console.log(chalk.yellow(`[Bot ${botState.botNumber}] Could not verify proxy IP: ${ipErr.message}`));
            })
            .catch(() => {});
        }
      } else {
        console.log(chalk.yellow(`[Bot ${botState.botNumber}] ${proxyEnvKey} not found in .env`));
      }
    }
    
    // Connection logging removed for cleaner output
    
    // Calculate proxy port based on bot number (3 bots per port)
    // Bots 1-3 → 19134, Bots 4-6 → 19135, Bots 7-9 → 19136, etc.
    const RELAY_PORT_START = parseInt(process.env.PORT_START) || 19134;
    const RELAY_START_BOT = parseInt(process.env.RELAY_START_BOT) || 1;
    const BOTS_PER_PORT = parseInt(process.env.BOTS_PER_PORT) || 3;
    const proxyPort = USE_PROXY ? RELAY_PORT_START + Math.floor((botState.botNumber - RELAY_START_BOT) / BOTS_PER_PORT) : 19132;
    
    
    const options = {
      host: USE_PROXY ? '127.0.0.1' : SERVER_DOMAIN,
      port: proxyPort,
      // Real server IP for jsp-raknet OCRQ2 when using proxy (must be IP, not domain)
      realHost: USE_PROXY ? resolvedServerIP : undefined,
      realPort: USE_PROXY ? 19132 : undefined,
      version: '1.26.0',
      offline: false,
      username: botState.accountConfig.label, // Use fixed label for cache compatibility
      flow: 'live',
      deviceType: 'Nintendo',
      profilesFolder: botState.accountConfig.cacheFolder,
      authTitle: Titles.MinecraftNintendoSwitch,
      connectTimeout: 30000,
      skipPing: true,
      uniqueId: uuidv4(),
      viewDistance: 0,  // Minimum to reduce RakNet chunk memory
      platform: {
        type: 'Desktop',
        version: '1.26.0',
        os: 'Linux',
      },
      skinData: getClientBrandProfile(botState.botNumber),
      authTimeout: 25000,
      raknetBackend: RAKNET_BACKEND,
      useRaknetWorkers: USE_RAKNET_WORKERS,
      raknetWorkerCount: RAKNET_WORKER_COUNT,
      // AFK Bot Optimizations - reduce CPU and bandwidth
      skipUnneededPackets: true,  // Skip parsing heavy packets like level_chunk
      batchingInterval: AFK_BATCHING_INTERVAL,  // ms. Higher = fewer encrypted datagrams = less outbound bandwidth + CPU
      emitSkippedPackets: false,  // Don't emit events for skipped packets
      debugPacketFilter: process.env.DEBUG_PACKET_FILTER === 'true',  // Enable with DEBUG_PACKET_FILTER=true
      onMsaCode: async (code) => {
  // MSA cache is missing or invalid - this bot should have been skipped
  console.error(chalk.red(`[Bot ${botState.botNumber}] ERROR: Device code requested but cache should exist!`));
  console.error(chalk.red(`[Bot ${botState.botNumber}] This indicates MSA cache is corrupted or expired`));
  console.error(chalk.red(`[Bot ${botState.botNumber}] Marking as faulty - regenerate cache externally with Playwright`));
  
  // Mark this bot as faulty
  addFaultyBot(botState.botNumber);
  
  // Close the client
  if (botState.client) {
    try { botState.client.close(); } catch (_) {}
  }
},
      cache: true,
      autoInitAuth: true
    };
    
    let client;
    try {
      client = authBotContext.run({ botNumber: botState.botNumber }, () => {
        return bedrock.createClient(options);
      });
    } catch (createError) {
      console.error(chalk.red(`[Bot ${botState.botNumber}] Error during client creation:`), createError.message);
      throw createError;
    }

    // ---- LOGIN JWT DIAGNOSTIC ------------------------------------------------
    // Set DUMP_LOGIN_JWT=true to dump the actual outgoing user-chain JWT (with skin
    // fields) to /tmp/login_jwt_bot_<N>.json. Use this to PROVE what skin data the
    // server actually receives in the login packet. Decoded payload only — no signing key.
    if (process.env.DUMP_LOGIN_JWT === 'true' && client) {
      try {
        const _origCreateUserChain = client.createClientUserChain;
        const _botN = botState.botNumber;
        client.createClientUserChain = function (privateKey) {
          _origCreateUserChain.call(this, privateKey);
          try {
            const jwtStr = this.clientUserChain;
            const parts = jwtStr.split('.');
            const decoded = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
            // Truncate the giant SkinData/SkinGeometryData b64 strings for readability,
            // but keep their lengths and first/last few chars so we can verify content.
            const summarize = (k, v) => {
              if (typeof v === 'string' && v.length > 200) {
                return { _truncated: true, _length: v.length, _head: v.slice(0, 80), _tail: v.slice(-40) };
              }
              return v;
            };
            const summary = {};
            for (const [k, v] of Object.entries(decoded)) summary[k] = summarize(k, v);
            const outPath = `/tmp/login_jwt_bot_${_botN}.json`;
            fs.writeFileSync(outPath, JSON.stringify({
              _meta: { botNumber: _botN, ts: new Date().toISOString() },
              critical_skin_fields: {
                SkinId: decoded.SkinId,
                ArmSize: decoded.ArmSize,
                PersonaSkin: decoded.PersonaSkin,
                PremiumSkin: decoded.PremiumSkin,
                TrustedSkin: decoded.TrustedSkin,
                OverrideSkin: decoded.OverrideSkin,
                SkinImageWidth: decoded.SkinImageWidth,
                SkinImageHeight: decoded.SkinImageHeight,
                SkinData_length_b64: decoded.SkinData ? decoded.SkinData.length : 0,
                SkinData_expected_rgba_bytes: decoded.SkinImageWidth * decoded.SkinImageHeight * 4,
                SkinResourcePatch_decoded: decoded.SkinResourcePatch ? Buffer.from(decoded.SkinResourcePatch, 'base64').toString('utf8') : null,
                SkinGeometryData_length_b64: decoded.SkinGeometryData ? decoded.SkinGeometryData.length : 0,
                SkinGeometryData_present: !!(decoded.SkinGeometryData && decoded.SkinGeometryData.length > 0),
                SkinGeometryDataEngineVersion_b64: decoded.SkinGeometryDataEngineVersion,
                SkinGeometryDataEngineVersion_decoded: decoded.SkinGeometryDataEngineVersion ? Buffer.from(decoded.SkinGeometryDataEngineVersion, 'base64').toString('utf8') : null,
                PersonaPieces_count: (decoded.PersonaPieces || []).length,
                PieceTintColors_count: (decoded.PieceTintColors || []).length,
                CapeData_length: (decoded.CapeData || '').length,
                CapeId: decoded.CapeId,
                CapeOnClassicSkin: decoded.CapeOnClassicSkin,
                AnimatedImageData_count: (decoded.AnimatedImageData || []).length,
              },
              full_payload_summary: summary,
            }, null, 2));
            console.log(chalk.magentaBright(`[Bot ${_botN}] [JWT-DUMP] Decoded user-chain JWT written to ${outPath}`));
            console.log(chalk.magentaBright(`[Bot ${_botN}] [JWT-DUMP] SkinId=${decoded.SkinId} Persona=${decoded.PersonaSkin} Trusted=${decoded.TrustedSkin} Override=${decoded.OverrideSkin} SkinData=${decoded.SkinData?.length||0}b GeoData=${decoded.SkinGeometryData?.length||0}b`));
          } catch (e) {
            console.error(chalk.red(`[Bot ${botState.botNumber}] [JWT-DUMP] failed: ${e.message}`));
          }
        };
      } catch (hookErr) {
        console.error(chalk.red(`[Bot ${botState.botNumber}] [JWT-DUMP] hook install failed: ${hookErr.message}`));
      }
    }
    // -------------------------------------------------------------------------
    
    // Smart connection timeout: only act if bot hasn't spawned within 1 minute
    // Stored on botState so it can be cleared on spawn + disconnect (prevents race conditions)
    if (botState.connectionTimeout) clearTimeout(botState.connectionTimeout);
    botState.connectionTimeout = setTimeout(() => {
      botState.connectionTimeout = null;
      if (botState.isConnected) return; // Already spawned - do nothing
      if (botState.isRestarting || botState.isShuttingDown) return; // Already being handled
      if (client) {
        try { client.removeAllListeners(); client.close(); } catch (_) {}
      }
      // Use unified disconnect handler with internal reason
      botState.handleDisconnect('internal', { internalReason: 'connect_timeout' });
    }, 60000);

    const brandProfile = getClientBrandProfile(botState.botNumber);
    // Show which real-player skin (if any) this bot got assigned, so you can verify TOGGLE_SKIN is working
    if (TOGGLE_SKIN) {
      const _assignedSkin = getCustomSkinForBot(botState.botNumber);
      if (_assignedSkin) {
        console.log(chalk.cyan(`[Bot ${botState.botNumber}] Skin: ${_assignedSkin.file} (${_assignedSkin.slim ? 'slim' : 'wide'}) SkinId=${brandProfile.SkinId}`));
      } else {
        console.log(chalk.yellow(`[Bot ${botState.botNumber}] TOGGLE_SKIN=true but no skin assigned (empty pool) — using default`));
      }
    }
    client.once('connect', () => {
      console.log(chalk.green(`[Bot ${botState.botNumber}] Connected as ${brandProfile.DeviceModel} (OS=${brandProfile.DeviceOS})`));
    });
    
    client.on('msa_code', (code) => {
      console.error(chalk.red(`[Bot ${botState.botNumber}] MSA code requested - cache invalid/missing`));
      addFaultyBot(botState.botNumber);
      if (client) { try { client.close(); } catch (_) {} }
    });
    
    client.on('error', (err) => {
      const errMsg = err.message || '';
      
      // Check for fatal auth errors that indicate permanently broken account
      if (errMsg.includes('service abuse mode') || 
          errMsg.includes('invalid_grant') ||
          errMsg.includes('Unauthorized') ||
          errMsg.includes('banned') ||
          errMsg.includes('does the account own minecraft') ||
          errMsg.includes('2148916222')) {
        console.error(chalk.red(`[Bot ${botState.botNumber}] FATAL Auth Error: ${errMsg}`));
        console.error(chalk.red(`[Bot ${botState.botNumber}] Marking as faulty - account is permanently broken`));
        addFaultyBot(botState.botNumber);
        botState.isRestarting = false;
        botInstances.delete(botState.botNumber);
        botState.gracefulShutdown('fatal_auth_error');
        return;
      } else if (errMsg.includes('auth') || errMsg.includes('Auth') || errMsg.includes('flow')) {
        console.error(chalk.red(`[Bot ${botState.botNumber}] Auth Error:`), errMsg);
      }
    });
    
    return client;
  } catch (error) {
    console.error(chalk.red(`[Bot ${botState.botNumber}] Error creating client:`), error.message);
    throw error;
  }
}

async function createBot(botNumber) {
  // Check if bot is in faulty database
  if (faultyBots.has(botNumber)) {
    skippedBotCount++;
    // Reset isRestarting so bot doesn't get stuck
    const existingState = botInstances.get(botNumber);
    if (existingState) existingState.isRestarting = false;
    return;
  }
  
  // Check if MSA cache exists
  if (!hasMsaCache(botNumber)) {
    console.log(chalk.gray(`[Bot ${botNumber}] Skipping - MSA cache file not found (.msa-cache-bedrock-${botNumber})`));
    skippedBotCount++;
    // Reset isRestarting so bot doesn't get stuck
    const existingState = botInstances.get(botNumber);
    if (existingState) existingState.isRestarting = false;
    return;
  }
  
  let botState;
  
  if (botInstances.has(botNumber)) {
    botState = botInstances.get(botNumber);
    console.log(chalk.cyan(`[Bot ${botNumber}] Reusing existing BotState (Attempt ${botState.connectionAttempts}/${botState.maxConnectionAttempts})`));
    botState.setAfkLobby(false);
    botState.didEnableTeamChat = false;
    botState.triedCreateTeam = false;
    botState.awaitingAfkTeleport = false;
    botState.afkAnnounced = false;
    botState.chatMessageCount = 0;
    botState.lastTeamChatAttempt = 0;
    // Clean up anti-detection timers on restart
    if (botState.aiChatTimer) {
      clearTimeout(botState.aiChatTimer);
      botState.aiChatTimer = null;
    }
    if (botState.afkActionsInterval) {
      clearTimeout(botState.afkActionsInterval);
      botState.afkActionsInterval = null;
    }
    stopAuthInput(botState);
  } else {
    botState = new BotState(botNumber);
    botInstances.set(botNumber, botState);
    // Startup logging moved to after username extraction
  }

  if (botState.client) {
    console.log(chalk.yellow(`[Bot ${botNumber}] Cleaning up previous client instance...`));
    const oldClient = botState.client;
    botState.client = null;
    try {
      clientToBotNumber.delete(oldClient);
      oldClient.close(); // Chains: bedrock close() → jsp-raknet close()
    } catch (_) {}
    try { oldClient.removeAllListeners(); } catch (_) {}
  }
  
  // Force garbage collection hint by clearing all timers
  if (botState.connectionTimeout) {
    clearTimeout(botState.connectionTimeout);
    botState.connectionTimeout = null;
  }
  if (botState.keepaliveInterval) {
    clearInterval(botState.keepaliveInterval);
    botState.keepaliveInterval = null;
  }
  if (botState.gcInterval) {
    clearInterval(botState.gcInterval);
    botState.gcInterval = null;
  }
  if (botState.shardsInterval) {
    clearInterval(botState.shardsInterval);
    botState.shardsInterval = null;
  }
  if (botState.afkTeleportTimeout) {
    clearTimeout(botState.afkTeleportTimeout);
    botState.afkTeleportTimeout = null;
  }
  if (botState.memoryCycleTimer) {
    clearTimeout(botState.memoryCycleTimer);
    botState.memoryCycleTimer = null;
  }

  botState.isRestarting = false;

  try {
    botState.accountConfig = getAccountConfig(botNumber);

    // Username extraction below, then simplified startup log

    // Try to get username from MSA cache file (bed-cache.json contains JWT with displayName)
    try {
      const cacheFolder = botState.accountConfig.cacheFolder;
      const cacheFiles = fs.readdirSync(cacheFolder).filter(f => f.endsWith('_bed-cache.json'));
      for (const cacheFile of cacheFiles) {
        try {
          const cacheData = JSON.parse(fs.readFileSync(path.join(cacheFolder, cacheFile), 'utf8'));
          // The chain array contains JWTs - the second one has extraData.displayName
          if (cacheData.mca && cacheData.mca.chain && cacheData.mca.chain.length >= 2) {
            const jwt = cacheData.mca.chain[1]; // Second JWT has player info
            const payload = jwt.split('.')[1]; // Get payload part
            const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
            if (decoded.extraData && decoded.extraData.displayName) {
              botState.minecraftUsername = decoded.extraData.displayName;
              botState.authenticatedUsername = decoded.extraData.displayName;
              registerKnownUsername(decoded.extraData.displayName);
              hydrateRtpState(botState);
              botState._persistRtpState = persistRtpState;
              break;
            }
          }
        } catch (e) {
          // Try next cache file
        }
      }
    } catch (err) {
      // Silent - username will be unknown
    }

    // Compact startup log — one line with all key info
    const RELAY_PORT_START_LOG = parseInt(process.env.PORT_START) || 19134;
    const RELAY_START_BOT_LOG = parseInt(process.env.RELAY_START_BOT) || 1;
    const BOTS_PER_PORT_LOG = parseInt(process.env.BOTS_PER_PORT) || 3;
    const proxyPort = USE_PROXY ? RELAY_PORT_START_LOG + Math.floor((botNumber - RELAY_START_BOT_LOG) / BOTS_PER_PORT_LOG) : 19132;
    const bp = getClientBrandProfile(botNumber);
    console.log(chalk.cyan(`[Bot ${botNumber}] ${botState.minecraftUsername || 'Unknown'} → :${proxyPort} | ${bp.DeviceModel} (OS=${bp.DeviceOS}) | Heap:${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(0)}MB Active:${botInstances.size}`));

    // Track this bot as connecting (for timeout detection)
    connectingBots.add(botNumber);
    
    botState.client = await createBedrockClient(botState);
    botState.resetDisconnectState(); // Reset for new connection
    const client = botState.client;
    
    // Track client-to-bot mapping for timeout error identification
    clientToBotNumber.set(client, botNumber);
    
    // ---- UNIFIED DISCONNECT HANDLING ----
    // All disconnect events (error, kick_disconnect, disconnect, close) funnel through
    // botState.handleDisconnect() which ensures one canonical log line and one restart call.
    
    client.on('error', (err) => {
      botState.handleDisconnect('error', { err });
    });

    client.on('kick_disconnect', (packet) => {
      botState.handleDisconnect('kick_disconnect', { packet });
    });

    client.on('close', () => {
      // close often fires after disconnect/kick_disconnect - handleDisconnect is idempotent
      botState.handleDisconnect('close', {});
    });
    
    client.on('disconnect', (packet) => {
      botState.handleDisconnect('disconnect', { packet });
    });

    // ---- STALE-CONNECTION WATCHDOG ----
    // RakNet has a silent failure mode (seen as "Datagram seq=0 outside window"
    // spam in jsp-raknet logs) where incoming packets are dropped because the
    // session resequenced server-side (commonly after /tpa, /home, or a chunk
    // reset). From that point on:
    //   - Outgoing packets still flow (commands, break/place actions)
    //   - Every incoming packet is dropped at the RakNet layer
    //   - The local cycle code shouts into a UDP void for 60-90s until
    //     RakNet's own inactivity timeout finally trips
    // Detect this proactively: stamp lastServerPacketAt on every decoded
    // server packet, then poll. If >STALE_CONN_TIMEOUT_MS elapses without
    // ANY decoded packet, force-disconnect immediately so the cycle bails
    // and we restart against a fresh session.
    const STALE_CONN_TIMEOUT_MS = Math.max(15_000, parseInt(process.env.STALE_CONN_TIMEOUT_MS, 10) || 30_000);
    botState.lastServerPacketAt = Date.now();
    // Catch-all: bedrock-protocol fires this for EVERY decoded inbound packet.
    // Cheap (just a Date.now() write), runs once per packet regardless of name.
    const onAnyPacket = () => { botState.lastServerPacketAt = Date.now(); };
    client.on('packet', onAnyPacket);
    // Some packet names also have to be wired directly because raw 'packet'
    // event may not fire for every type depending on the client version.
    for (const evName of ['text', 'update_block', 'update_block_synced', 'level_event', 'move_player', 'set_player_game_type', 'inventory_content', 'inventory_slot', 'container_open', 'container_close', 'add_player', 'add_entity', 'remove_entity', 'network_chunk_publisher_update', 'level_chunk', 'subchunk', 'update_subchunk_blocks']) {
      try { client.on(evName, onAnyPacket); } catch (_) {}
    }
    const staleCheckTimer = setInterval(() => {
      if (botState.isShuttingDown || botState.isRestarting) {
        clearInterval(staleCheckTimer);
        return;
      }
      const idle = Date.now() - (botState.lastServerPacketAt || 0);
      if (idle > STALE_CONN_TIMEOUT_MS) {
        console.log(chalk.red(`[Bot ${botNumber}] Stale connection — no server packets in ${Math.round(idle/1000)}s (>${Math.round(STALE_CONN_TIMEOUT_MS/1000)}s) — forcing disconnect`));
        clearInterval(staleCheckTimer);
        try { botState.handleDisconnect('stale_connection', {}); } catch (_) {}
      }
    }, 5_000);
    if (!botState._grindTimers) botState._grindTimers = [];
    botState._grindTimers.push(staleCheckTimer);

    // ---- NEARBY PLAYER TRACKER + LOBBY WATCHDOG ----
    // Track other players within 100 blocks. If 10+ are visible AND the bot
    // isn't currently grinding (i.e. it's stuck in the spawn lobby or some
    // hub world), force a /rtp regardless of the 1 h cooldown gate. This
    // catches edge-cases not covered by the death-respawn path:
    //   - Bot gets server-side teleported to lobby (ban evasion, anti-cheat
    //     reset, server restart) without going through our death handler
    //   - Bot finishes a workflow (e.g. shardshop) that dumps it in lobby
    //   - Manual /spawn from staff
    botState.nearbyPlayers = new Map(); // eid -> { name, x, y, z }
    const LOBBY_PLAYER_THRESHOLD = Math.max(2, parseInt(process.env.LOBBY_PLAYER_THRESHOLD, 10) || 10);
    const LOBBY_DETECT_RADIUS = Math.max(10, parseInt(process.env.LOBBY_DETECT_RADIUS, 10) || 100);
    client.on('add_player', (packet) => {
      if (!packet || packet.runtime_entity_id == null) return;
      const eid = String(packet.runtime_entity_id);
      const pos = packet.position || {};
      botState.nearbyPlayers.set(eid, {
        name: packet.username || packet.player_name || '?',
        x: pos.x ?? 0, y: pos.y ?? 0, z: pos.z ?? 0,
      });
    });
    client.on('move_player', (packet) => {
      if (!packet || packet.runtime_id == null) return;
      const eid = String(packet.runtime_id);
      const entry = botState.nearbyPlayers.get(eid);
      if (!entry) return;
      const p = packet.position || {};
      entry.x = p.x ?? entry.x; entry.y = p.y ?? entry.y; entry.z = p.z ?? entry.z;
    });
    client.on('remove_entity', (packet) => {
      if (!packet) return;
      const eid = String(packet.entity_id_self ?? packet.runtime_entity_id ?? packet.entity_unique_id ?? '');
      if (eid) botState.nearbyPlayers.delete(eid);
    });
    // Returns the count of OTHER players (excluding the bot itself) within
    // LOBBY_DETECT_RADIUS blocks of the bot's current eye position. Uses
    // Chebyshev distance (max of |dx|, |dz|) for cheap horizontal box check.
    botState.getNearbyPlayerCount = (radius = LOBBY_DETECT_RADIUS) => {
      if (!botState.pos || !botState.nearbyPlayers) return 0;
      const bx = botState.pos.x, bz = botState.pos.z;
      let n = 0;
      for (const e of botState.nearbyPlayers.values()) {
        if (Math.abs(e.x - bx) <= radius && Math.abs(e.z - bz) <= radius) n++;
      }
      return n;
    };
    const lobbyWatchdog = setInterval(async () => {
      if (botState.isShuttingDown || botState.isRestarting) {
        clearInterval(lobbyWatchdog);
        return;
      }
      // Skip if bot is doing real work — only trigger when idle/stuck.
      if (botState.grindCycleRunning) return;
      if (botState._naturalDeathInProgress) return; // death handler owns the /rtp
      if (botState.lootInProgress) return;
      if (botState.performingSettingsWorkflow) return;
      if (botState.waitingForAfkGui || botState.awaitingAfkTeleport) return;
      if (botState.killRespawnInProgress) return;
      // CRITICAL: bot parked in the AFK lobby is BY DESIGN surrounded by
      // tons of other AFK bots/players. Without this guard the watchdog
      // would yank every AFK bot out of the lobby on a 60s cadence,
      // breaking the entire AFK + shard-earning workflow. The AFK lobby
      // is where they're supposed to be — not a spawn-lobby trap.
      if (botState.isInAfkLobby) return;
      // Already in cooldown for the /rtp gate? Still force a send — lobby
      // escape always overrides the 1h cooldown (same rationale as the
      // death-respawn bypass).
      const n = botState.getNearbyPlayerCount();
      if (n < LOBBY_PLAYER_THRESHOLD) return;
      // Debounce: don't fire more than once per minute even if the lobby
      // detection keeps tripping (e.g. /rtp didn't land yet, players still
      // visible from the lobby chunk).
      const sinceLast = Date.now() - (botState._lastLobbyRtpAt || 0);
      if (sinceLast < 60_000) return;
      botState._lastLobbyRtpAt = Date.now();
      console.log(chalk.yellow(`[Bot ${botNumber}] LOBBY DETECTED — ${n} players within ${LOBBY_DETECT_RADIUS} blocks (≥${LOBBY_PLAYER_THRESHOLD}) and bot is idle — forcing /rtp (cooldown bypassed)`));
      try {
        markRtpSent(botState, 'lobby-escape');
        await sendRtpNetherGated(botState, client, 'lobby-escape', { bypassCooldown: true });
      } catch (e) {
        console.log(chalk.red(`[Bot ${botNumber}] Lobby-escape /rtp error: ${e.message}`));
      }
    }, 10_000);
    botState._grindTimers.push(lobbyWatchdog);

    // ---- OPTIMIZED PACKET HANDLING ----
    // Ping tracking is disabled by default (ENABLE_PING_TRACKING=true to enable)
    // This saves significant CPU by not wrapping every packet
    
    if (ENABLE_PING_TRACKING) {
      const packetTimestamps = new Map();
      let packetIdCounter = 0;
      
      const originalQueue = client.queue.bind(client);
      client.queue = function(name, params) {
        const sendTime = Date.now();
        packetTimestamps.set(packetIdCounter++, sendTime);
        if (packetTimestamps.size > 50) {
          const firstKey = packetTimestamps.keys().next().value;
          packetTimestamps.delete(firstKey);
        }
        return originalQueue(name, params);
      };
      
      // Only track ping occasionally, not every packet
      let pingCheckCounter = 0;
      client.on('packet', (packet) => {
        pingCheckCounter++;
        if (pingCheckCounter % 50 === 0) { // Only check every 50th packet
          const oldestTimestamp = packetTimestamps.values().next().value;
          if (oldestTimestamp) {
            botState.currentPing = Date.now() - oldestTimestamp;
            const firstKey = packetTimestamps.keys().next().value;
            packetTimestamps.delete(firstKey);
          }
        }
      });
    }
    
    // Aggressive packet filtering when in AFK lobby
    // This is the BIGGEST CPU optimization - skip processing 90%+ of packets
    client.on('packet', (packet) => {
      if (!packet || !packet.data) return;
      const packetName = packet.data.name;
      
      // Update last packet time for disconnect diagnostics
      botState.lastPacketTime = Date.now();
      
      // When in AFK lobby, ignore almost all packets
      if (botState.isInAfkLobby && AFK_IGNORED_PACKETS.has(packetName)) {
        return; // Skip entirely - massive CPU reduction
      }
    });

    // Respond to Boar anticheat latency probes — use write() not queue() for immediate send.
    // queue() batches for next tick flush; under heavy event-loop lag batches stall and
    // Boar's timeout can expire before the response is actually sent.
    const _botDeviceOs = getClientBrandProfile(botNumber).DeviceOS;
    client.on('network_stack_latency', (packet) => {
      try {
        if (!packet.needs_response) return;
        client.write('network_stack_latency', {
          timestamp: boarNetworkStackLatencyReply(packet.timestamp, _botDeviceOs),
          needs_response: 0
        });
      } catch (_) {}
    });

    client.on('spawn', async () => {
      connectingBots.delete(botNumber); // Successfully connected - remove from connecting set
      if (botState.connectionTimeout) { clearTimeout(botState.connectionTimeout); botState.connectionTimeout = null; }
      botState.setConnected(true); // Increment active bot counter
      botState.connectionAttempts = 0;
      botState.isShuttingDown = false;
      botState.spawnTime = Date.now(); // Track spawn time for disconnect logging
      botState.isRestarting = false;

      // Start continuous player_auth_input immediately on spawn (real client behavior)
      startAuthInput(botState, client);

      // Skin: some hosts only reconcile classic skins after serialized `player_skin` (login JWT isn't enough).
      if (TOGGLE_SKIN) {
        // Reduced retry schedule (was 4 retries: 200/2200/6000/12000ms).
        // Each retry allocates the full ~26KB skin payload; 4× per bot × N bots was
        // generating significant GC pressure during spawn waves. 2 retries cover the
        // typical "first-fail then-success" case servers actually need.
        for (const delayMs of [200, 6000]) {
          setTimeout(() => {
            if (botState.isShuttingDown || botState.isRestarting) return;
            if (!botState.client || botState.client !== client) return;
            try {
              sendCustomPlayerSkinPacket(client, botNumber);
            } catch (e) {
              console.log(chalk.yellow(`[Bot ${botNumber}] player_skin (${delayMs}ms): ${e.message}`));
            }
          }, delayMs);
        }
      }

      // Bandwidth Optimization: Tell server to reduce packet sending
      // Stagger by bot number (0-2s spread) to avoid synchronized bursts after restart waves
      const staggerDelay = 1000 + (botNumber % 20) * 100;
      setTimeout(() => {
        if (botState.isShuttingDown || botState.isRestarting) return;
        try {
          // Disable client cache to prevent chunk/entity caching packets
          client.write('client_cache_status', { enabled: false });
          
          // Request minimal chunk radius to match viewDistance: 0 setting
          // (was 12, which contradicted low-bandwidth intent and caused extra level_chunk packets)
          client.write('request_chunk_radius', { chunk_radius: 2 });
          
          // Disable server authoritative movement to reduce position updates
          if (client.write) {
            // Send tick sync with minimal tick to reduce update frequency
            client.write('tick_sync', {
              request_time: BigInt(Date.now()),
              response_time: BigInt(Date.now())
            });
          }
        } catch (err) {
          // Ignore errors - these are optimization hints, not critical
          console.log(chalk.gray(`[Bot ${botState.botNumber}] Bandwidth optimization hint failed: ${err.message}`));
        }
      }, staggerDelay); // Staggered delay to avoid burst
      
      if (botState.msaCodeExpiryTimer) {
        clearTimeout(botState.msaCodeExpiryTimer);
        botState.msaCodeExpiryTimer = null;
      }

      
      // Try to get username from client properties on spawn
      if (!botState.minecraftUsername) {
        const possibleUsernameSources = [
          client.username,
          client.profile?.name,
          client.entity?.username,
          client.session?.username,
          client.session?.profile?.name,
          client.session?.selectedProfile?.name,
          client.options?.username
        ];
        
        for (const source of possibleUsernameSources) {
          if (source && typeof source === 'string' && source.length > 0) {
            botState.minecraftUsername = source;
            botState.authenticatedUsername = source;
            registerKnownUsername(source);
            hydrateRtpState(botState);
            botState._persistRtpState = persistRtpState;
            console.log(chalk.green(withPing(botState, `[Bot ${botNumber}] Found username on spawn: ${botState.minecraftUsername}`)));
            break;
          }
        }
      }
      
      try {
        if (!botState.readinessChecked) {
          botState.readinessChecked = true;
          botState.isReady = await isBotReady(botNumber);
          const visOff = await isPlayerVisibilityOff(botNumber);
          // Hydrate persistent totem-done flag so we never re-buy across restarts.
          // Pass username if we already have it (totem_buysell.db is now
          // keyed by gamertag); falls back to bot_number for legacy rows.
          botState.totemBuyCompleted = await isTotemDone(botNumber, botState.minecraftUsername);
        }
      } catch (err) {
        console.log(chalk.red(`[Bot ${botNumber}] Failed to load readiness state: ${err.message}`));
        botState.isReady = false;
      }

      console.log(chalk.green(`[Bot ${botNumber}] ${botState.minecraftUsername || '?'} spawned | Ready:${botState.isReady ? '✓' : '✗'}`));
      
      // ---- DEBUG TPA MODE ----
      // When enabled, skip all workflows and teleport to the test area:
      //   - If DEBUG_TPA_USERNAME is set → /tpa <user> (wait for "accepted" chat trigger).
      //   - If DEBUG_TPA_USERNAME is empty → /rtp nether (no host required) and
      //     synthesize the "TPA accepted" trigger after a fixed teleport wait so
      //     the existing break/place/totem cycle code runs unchanged.
      if (DEBUG_TPA_MODE) {
        console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG TPA MODE - Skipping all workflows`));
        setTimeout(() => {
          if (botState.isShuttingDown) return;
          if (DEBUG_TPA_USERNAME) {
            console.log(chalk.cyan(`[Bot ${botNumber}] → TPA request to ${DEBUG_TPA_USERNAME}`));
            botState.debugTpaWaitingForConfirm = true; // Wait for TPA GUI
            botState.sendChatCommand(client, `/tpa ${DEBUG_TPA_USERNAME}`);
          } else {
            // No host configured — just /rtp nether and trigger the workflow
            // after the teleport lands. We push a synthetic chat line through
            // the existing listener so the break/place/totem cycle code
            // (which keys on the word "accepted") fires the same way.
            console.log(chalk.cyan(`[Bot ${botNumber}] → /rtp nether (no DEBUG_TPA_USERNAME — synthesizing accepted trigger after teleport)`));
            sendRtpNetherGated(botState, client, 'debug-tpa-mode').catch(() => {});
            setTimeout(() => {
              if (botState.isShuttingDown || botState.isRestarting) return;
              if (botState._debugTpaFarmStarted) return; // already fired
              try {
                // Emit a fake chat event that the existing handler will pick up.
                if (client && typeof client.emit === 'function') {
                  client.emit('text', {
                    type: 'chat',
                    needs_translation: false,
                    source_name: '',
                    message: '[debug] rtp accepted',
                    parameters: [],
                    xuid: '',
                    platform_chat_id: '',
                    filtered_message: '',
                  });
                }
              } catch (e) {
                console.log(chalk.yellow(`[Bot ${botNumber}] failed to synthesize accepted trigger: ${e.message}`));
              }
            }, 8000); // ~8s gives /rtp nether time to land and chunks to load
          }
        }, 3000);
        return; // Skip standard routine entirely
      }
      
      // Memory cycle timer will be started after bot reaches AFK lobby
      
      const startStandardRoutine = async () => {
        if (botState.standardRoutineStarted) return;
        botState.standardRoutineStarted = true;

        // Shards are now tracked passively via scoreboard packets (no /shards command needed)

        // 1. Settings workflow FIRST (spawn lobby = fast GUI loading)
        await checkAndSetBandwidthSettings(botState, client);

        // 2. Grind cycle (block farm + totem + /kill loop) if bot is not ready;
        //    otherwise fall through to the regular /afk routine.
        //
        // OVERRIDE: when the current time window says we should be grinding
        // (GRIND_NIGHT_ALWAYS=true or inside the night window), force the bot
        // into grind regardless of its DB ready flag. Otherwise a bot that
        // finished a grind cycle in a previous session and got marked Ready
        // would stay AFK forever once the night window starts, because
        // enforceGrindMode() only acts on TRANSITIONS — and at process start
        // there are no bots in botInstances yet for it to kick.
        if (botState.isReady && STATS_GRIND_ENABLED && getCurrentGrindMode() === 'grind') {
          console.log(chalk.cyan(`[Bot ${botNumber}] Ready=true but grind window active — clearing ready flag and forcing grind cycle`));
          try { await unmarkBotReady(botNumber); } catch (_) {}
          botState.isReady = false;
        }
        // GRIND SCHEDULER GATE: refuse to start a grind cycle if this bot
        // ran one less than GRIND_INTERVAL_HOURS ago. Records keyed by
        // gamertag so the schedule survives bot-number reassignment.
        const grindUser = botState.minecraftUsername || null;
        let grindAllowed = true;
        try { grindAllowed = await isGrindAllowedFor(grindUser); } catch (_) { grindAllowed = true; }
        if (!grindAllowed) {
          const last = await getLastGrindStart(grindUser);
          const hoursAgo = ((Date.now() - last) / 3600000).toFixed(2);
          console.log(chalk.cyan(`[Bot ${botNumber}] Grind on cooldown — last cycle ${hoursAgo}h ago (grind window ${GRIND_MAX_DURATION_MIN}min, next allowed at ${GRIND_INTERVAL_HOURS}h), going AFK`));
        } else if (grindUser) {
          const last = await getLastGrindStart(grindUser);
          if (last) {
            const hoursAgo = ((Date.now() - last) / 3600000).toFixed(2);
            const elapsed = Date.now() - last;
            if (GRIND_MAX_DURATION_MS > 0 && elapsed < GRIND_MAX_DURATION_MS) {
              console.log(chalk.cyan(`[Bot ${botNumber}] Grind window still open — last start ${hoursAgo}h ago (< ${GRIND_MAX_DURATION_MIN}min cap), resuming grind cycle`));
            } else {
              console.log(chalk.cyan(`[Bot ${botNumber}] Grind cooldown elapsed — last start ${hoursAgo}h ago (≥ ${GRIND_INTERVAL_HOURS}h), starting fresh grind cycle`));
            }
          }
        }
        // BEDHOME GATE: first-time bots (not yet in bedhome.db) MUST run
        // the home-set workflow before grinding. We trigger it directly at
        // spawn (no /afk required) so the bot goes straight to /tpa
        // <AUTO_TPA_TARGET> → /sethome 1, then becomes eligible for grind
        // on the next spawn. If AUTO_TPA_TARGET is unset there's no
        // sensible TPA destination so we fall back to /afk.
        let homeSet = true;
        try { homeSet = await isBotHomeSet(botNumber); } catch (_) { homeSet = true; }
        if (!homeSet && AUTO_TPA_TARGET) {
          console.log(chalk.magenta(`[Bot ${botNumber}] No bedhome record — running /home set workflow directly (TPA → ${AUTO_TPA_TARGET}), skipping /afk`));
          // Kick the existing loot chain. The chain handles /tpa, /sethome 1,
          // shardshop, and finally marks the bot in bedhome.db. After that
          // completes the bot will sit idle until the next spawn picks up
          // the grind cycle.
          triggerHomeSetupIfNeeded(botState, { delayMs: 1000, requireAfkLobby: false });
          // Skip the rest of startStandardRoutine (no grind, no /afk).
          // The loot workflow owns the bot from here.
          return;
        }
        if (!botState.isReady && grindAllowed && homeSet) {
          if (STATS_GRIND_ENABLED) {
            try {
              statsGrind.attachWorldTracker(botState, client, { radius: GRIND_BLOCK_RADIUS });
              // Wire up the break-speed sample tracker (required for break-progress
              // detection — see d1-stats-grind.js attachBreakSpeedTracker comment).
              statsGrind.attachBreakSpeedTracker(botState, client);
              // Only stamp a new start when we're really beginning a fresh
              // cycle. If we're resuming inside the existing 1h grind window
              // (e.g. after a disconnect mid-cycle), keep the original
              // start timestamp so the duration cap measures from the real
              // beginning instead of resetting.
              try {
                const existing = await getLastGrindStart(grindUser);
                const inWindow = existing && GRIND_MAX_DURATION_MS > 0 && (Date.now() - existing) < GRIND_MAX_DURATION_MS;
                if (!inWindow) await recordGrindStart(grindUser);
              } catch (_) {}
              await statsGrind.runGrindCycle(botState, client, {
                debug: DEBUG_GRIND,
                radius: GRIND_BLOCK_RADIUS,
                breakDelayMs: GRIND_BREAK_DELAY_MS,
                confirmPollMs: GRIND_BREAK_CONFIRM_POLL_MS,
                maxBreakAttempts: GRIND_MAX_BREAK_ATTEMPTS,
                whitelistSet: GRIND_BLOCK_WHITELIST_SET,
                deathsMin: GRIND_DEATHS_MIN,
                deathsMax: GRIND_DEATHS_MAX,
                // Per-cycle break/place budgets from .env (MIN_BREAK/MAX_BREAK/
                // MIN_PLACE/MAX_PLACE). Previously only the DEBUG_TPA workflow
                // honored these — the normal grind cycle ignored them and ran
                // until maxBreakAttempts. Now the grind cycle also samples a
                // random target from these ranges each iteration.
                breakMin: DEBUG_BREAK_MIN,
                breakMax: DEBUG_BREAK_MAX,
                placeMin: DEBUG_PLACE_MIN,
                placeMax: DEBUG_PLACE_MAX,
                // TOGGLE_PICKAXEBUY: when false the cycle skips the /ah purchase
                // attempt entirely and goes straight to bare-handed breaking.
                autoBuyPickaxe: TOGGLE_PICKAXEBUY,
                // Hard time cap (default 60 min). After this elapses the
                // cycle exits cleanly so the bot returns to /afk. Reference
                // point is the DB-persisted start timestamp (via afk_timer.db)
                // so the cap survives reconnects / BotState reuse.
                maxDurationMs: GRIND_MAX_DURATION_MS,
                getDbGrindStartedAt: () => getLastGrindStart(grindUser),
                markReady: markBotReady,
                unmarkReady: unmarkBotReady,
                getBotBalance,
                getBotDeaths,
                markTotemDone,
                onGrindStarted: (st) => {
                  try {
                    const uname = st.minecraftUsername || 'unknown';
                    batchGrindWebhook(`[Bot ${botNumber}] ${uname} now grinding`);
                  } catch (_) {}
                },
              });
              try { await recordGrindComplete(grindUser); } catch (_) {}
              console.log(chalk.green(withPing(botState, `[Bot ${botNumber}] [Grind] Cycle completed`)));
            } catch (err) {
              console.log(chalk.red(`[Bot ${botNumber}] [Grind] Failed: ${err.message}`));
            }
          } else {
            try {
              await botState.startReadinessSellWorkflow(client);
              console.log(chalk.green(withPing(botState, `[Bot ${botNumber}] [ReadyWorkflow] Completed successfully`)));
            } catch (err) {
              console.log(chalk.red(`[Bot ${botNumber}] [ReadyWorkflow] Failed: ${err.message}`));
            }
          }
        }

        // 3. Then send /afk after a short delay (only if bot is actually ready now)
        await sleep(3000);
        // Guard against sending /afk on a dead/shutting-down client. The
        // grind cycle exits its loop as soon as isShuttingDown / isRestarting
        // flips, and previously we'd then unconditionally dispatch /afk to
        // a socket about to close, which (a) wastes a command_request and
        // (b) caused noisy "Sending AFK command..." logs right before the
        // restart kicked in. Skip cleanly in that case.
        if (botState.isShuttingDown || botState.isRestarting) {
          console.log(chalk.gray(`[Bot ${botNumber}] AFK ✓ (skip — bot is restarting/shutting down)`));
        } else if (botState.lootInProgress) {
          console.log(chalk.gray(`[Bot ${botNumber}] AFK ✓ (skip — loot in progress)`));
        } else if (!botState.isInAfkLobby && !botState.waitingForAfkGui && !botState.awaitingAfkTeleport && !botState.performingSettingsWorkflow) {
          console.log(chalk.cyan(`[Bot ${botNumber}] Sending AFK command...`));
          botState.sendChatCommand(client, botState.afkCommand);
          botState.waitForAfkTeleport();
        } else {
          console.log(chalk.gray(`[Bot ${botNumber}] AFK ✓ (skip)`));
        }

        // 4. AFK-mode grind poller: while parked in the AFK lobby (i.e. not
        //    currently grinding, not restarting), periodically re-evaluate
        //    the grind schedule. As soon as GRIND_INTERVAL_HOURS elapses
        //    since the last cycle, exit AFK and start a fresh grind run
        //    from /rtp nether — without needing a process restart.
        if (botState._afkGrindPollTimer) {
          clearInterval(botState._afkGrindPollTimer);
          botState._afkGrindPollTimer = null;
        }
        if (STATS_GRIND_ENABLED && GRIND_INTERVAL_MS > 0) {
          botState._afkGrindPollTimer = setInterval(async () => {
            try {
              if (!client || botState.isShuttingDown || botState.isRestarting) {
                clearInterval(botState._afkGrindPollTimer);
                botState._afkGrindPollTimer = null;
                return;
              }
              // Don't interrupt anything in flight: grind already running,
              // loot workflow, settings workflow, etc.
              if (botState.grindCycleRunning) return;
              if (botState.lootInProgress) return;
              if (botState.performingSettingsWorkflow) return;
              if (botState.waitingForAfkGui || botState.awaitingAfkTeleport) return;
              const user = botState.minecraftUsername || null;
              const ok = await isGrindAllowedFor(user);
              if (!ok) return;
              // Same bedhome gate as the spawn-time check — never launch a
              // grind cycle on a bot that hasn't completed /home set yet.
              try {
                const hs = await isBotHomeSet(botNumber);
                if (!hs) return;
              } catch (_) { /* err — assume set, fall through */ }
              const last = await getLastGrindStart(user);
              const hoursAgo = last ? ((Date.now() - last) / 3600000).toFixed(1) : '∞';
              console.log(chalk.cyan(`[Bot ${botNumber}] AFK grind poller: ${hoursAgo}h since last cycle (≥ ${GRIND_INTERVAL_HOURS}h) — leaving AFK and starting grind`));
              clearInterval(botState._afkGrindPollTimer);
              botState._afkGrindPollTimer = null;
              try {
                statsGrind.attachWorldTracker(botState, client, { radius: GRIND_BLOCK_RADIUS });
                statsGrind.attachBreakSpeedTracker(botState, client);
                try { await recordGrindStart(user); } catch (_) {}
                // No pre-/rtp here — runGrindCycle's first step is /rtp
                // nether with confirmation handling (text + move_player
                // teleport packet, 30s timeout, retries). Sending /rtp
                // here too would just double-teleport the bot.
                await statsGrind.runGrindCycle(botState, client, {
                  debug: DEBUG_GRIND,
                  radius: GRIND_BLOCK_RADIUS,
                  breakDelayMs: GRIND_BREAK_DELAY_MS,
                  confirmPollMs: GRIND_BREAK_CONFIRM_POLL_MS,
                  maxBreakAttempts: GRIND_MAX_BREAK_ATTEMPTS,
                  whitelistSet: GRIND_BLOCK_WHITELIST_SET,
                  deathsMin: GRIND_DEATHS_MIN,
                  deathsMax: GRIND_DEATHS_MAX,
                  breakMin: DEBUG_BREAK_MIN,
                  breakMax: DEBUG_BREAK_MAX,
                  placeMin: DEBUG_PLACE_MIN,
                  placeMax: DEBUG_PLACE_MAX,
                  autoBuyPickaxe: TOGGLE_PICKAXEBUY,
                  maxDurationMs: GRIND_MAX_DURATION_MS,
                  getDbGrindStartedAt: () => getLastGrindStart(user),
                  markReady: markBotReady,
                  unmarkReady: unmarkBotReady,
                  getBotBalance,
                  getBotDeaths,
                  markTotemDone,
                  onGrindStarted: (st) => {
                    try {
                      const uname = st.minecraftUsername || 'unknown';
                      batchGrindWebhook(`[Bot ${botNumber}] ${uname} now grinding`);
                    } catch (_) {}
                  },
                });
                try { await recordGrindComplete(user); } catch (_) {}
                console.log(chalk.green(`[Bot ${botNumber}] [Grind] Scheduled cycle completed — returning to AFK`));
                if (!botState.isShuttingDown && !botState.isRestarting) {
                  botState.sendChatCommand(client, botState.afkCommand);
                  botState.waitForAfkTeleport();
                }
              } catch (err) {
                console.log(chalk.red(`[Bot ${botNumber}] [Grind] Scheduled cycle failed: ${err.message}`));
              }
            } catch (e) {
              // Never let the poller crash the bot.
              console.log(chalk.red(`[Bot ${botNumber}] AFK grind poller error: ${e.message}`));
            }
          }, AFK_GRIND_POLL_MS);
          // Make sure the timer doesn't keep the process alive past shutdown.
          if (botState._afkGrindPollTimer.unref) botState._afkGrindPollTimer.unref();
        }
      };

      startStandardRoutine();
    });

    // Listen for start_game packet to track connection timing and capture position
    client.on('start_game', (packet) => {
      botState.connectionStartTime = Date.now();
      botState.lastPacketTime = Date.now();
      
      // Capture spawn position and rotation for human simulation
      if (packet.player_position) {
        botState.pos.x = packet.player_position.x;
        botState.pos.y = packet.player_position.y;
        botState.pos.z = packet.player_position.z;
      }
      if (packet.rotation) {
        botState.rot.pitch = packet.rotation.x || 0;
        botState.rot.yaw = packet.rotation.y || 0;
        botState.rot.headYaw = packet.rotation.y || 0;
      }
      if (packet.runtime_entity_id) {
        botState.runtimeEntityId = typeof packet.runtime_entity_id === 'bigint'
          ? packet.runtime_entity_id
          : BigInt(packet.runtime_entity_id);
      }
      
      if (packet.player_gamemode !== undefined || packet.player_game_type !== undefined) {
        botState.gamemode = packet.player_gamemode ?? packet.player_game_type;
        if (DEBUG_GRIND) console.log(chalk.cyan(`[Bot ${botNumber}] [gamemode] start_game player_gamemode=${botState.gamemode}`));
      }
      if (packet.world_gamemode !== undefined) {
        botState.worldGamemode = packet.world_gamemode;
        if (DEBUG_GRIND) console.log(chalk.cyan(`[Bot ${botNumber}] [gamemode] start_game world_gamemode=${packet.world_gamemode}`));
      }
      
      if (packet && packet.player_name && !botState.minecraftUsername) {
        botState.minecraftUsername = packet.player_name;
        // Hydrate persistent /rtp state immediately so the gate is active
        // on any /rtp attempt this session (including the very first cycle).
        hydrateRtpState(botState);
        // Expose the persist hook so d1-stats-grind.js's rtpNetherWithConfirm
        // can write to rtp_state.db on every send (it lives in a sibling
        // module without direct access to rtpStateDb).
        botState._persistRtpState = persistRtpState;
        botState.authenticatedUsername = packet.player_name;
        registerKnownUsername(packet.player_name);
      }
    });

    client.on('set_player_game_type', (packet) => {
      if (!packet) return;
      botState.gamemode = packet.gamemode;
      console.log(chalk.cyan(`[Bot ${botNumber}] [gamemode] set_player_game_type → ${packet.gamemode}`));
    });

    // Handle text messages
    client.on('text', (packet) => {
      try {
        if (!packet) return;
        
        // Parse message first to check for important messages
        let rawMessage = '';
        if (typeof packet.message === 'string') {
          rawMessage = packet.message;
        } else if (packet.message && typeof packet.message === 'object') {
          rawMessage = JSON.stringify(packet.message);
        }
        const formattedMsg = rawMessage.replace(/§[0-9a-fk-or]/gi, '');
        
        // Log all chat when CHAT_LOGGING is enabled
        if (CHAT_LOGGING && formattedMsg.length > 0) {
          console.log(chalk.gray(`[Bot ${botNumber}] [CHAT] ${formattedMsg}`));
        }
        
        // Check for ban messages
        if (formattedMsg.toLowerCase().includes('you are banned') || 
            formattedMsg.toLowerCase().includes('you have been banned')) {
          console.log(chalk.red(`[Bot ${botNumber}] 🚫 BANNED: ${formattedMsg}`));
          botState.banReason = formattedMsg;
          ChatLogsToWebhook(`🚫 Bot ${botNumber} (${botState.minecraftUsername || 'Unknown'}) was BANNED: ${formattedMsg}`, botNumber).catch(() => {});
          
          // Mark as faulty - server banned
          console.error(chalk.red(`[Bot ${botNumber}] Marking as faulty - server banned`));
          addFaultyBot(botNumber);
          return;
        }
        
        // DEBUG_TPA_MODE: Listen for TPA accepted message, wait for teleport,
        // then run a break+place block-farm pass so we can validate packet shape.
        if (DEBUG_TPA_MODE && formattedMsg.toLowerCase().includes('accepted') && !botState._debugTpaFarmStarted) {
          botState._debugTpaFarmStarted = true;
          // Clear the stale TPA-confirm wait flag. Otherwise the TPA confirm
          // GUI handler will steal our /shop's 27-slot inventory_content and
          // try to click "slot 16" against the shop menu, leaving the shop
          // stuck on its top-level page.
          botState.debugTpaWaitingForConfirm = false;
          botState.debugTpaAwaitingTeleport = false;
          console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG: TPA accepted message detected: "${formattedMsg}" — starting block farm immediately`));
          setTimeout(async () => {
            if (botState.isShuttingDown) return;
            if (botState.setJumpHeld) {
              if (JUMP_STATE) {
                botState.setJumpHeld(true);
              } else {
                botState.setJumpHeld(false);
              }
            }
            try {
              // Quiet by default: only emit verbose auth_input / packet-sniff / world-tracker
              // logs when DEBUG_PACKET_SNIFF=true. The high-level "Break #N", "CONFIRMED" and
              // "FAILED/aborting" lines from the grind module stay on regardless so progress is
              // still visible.
              botState._debugGrind = DEBUG_PACKET_SNIFF;
              statsGrind.attachWorldTracker(botState, client, { radius: GRIND_BLOCK_RADIUS, debug: DEBUG_PACKET_SNIFF });
              // CRITICAL: the break-speed tracker MUST be attached regardless of
              // debug flags. It populates botState._breakSpeedSamples which the
              // break-progress watchdog reads to decide when a block is destroyed.
              // Previously this lived inside attachPacketSniffer, so turning off
              // DEBUG_PACKET_SNIFF silently broke every break attempt (no samples
              // collected → _currentBreakAccum stayed at 0 → 1200 ms no-progress
              // abort on every target). Safe to call multiple times.
              statsGrind.attachBreakSpeedTracker(botState, client);
              if (DEBUG_PACKET_SNIFF) {
                statsGrind.attachPacketSniffer(botState, client);
                console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG: packet sniffer attached (DEBUG_PACKET_SNIFF=true)`));
              }
              console.log(chalk.cyan(`[Bot ${botNumber}] ⚙ DEBUG: gm=${botState.gamemode ?? '?'} eid=${botState.runtimeEntityId} BREAK=${DEBUG_BREAK} PLACE=${DEBUG_PLACE} pos=(${Math.floor(botState.pos?.x ?? 0)},${Math.floor(botState.pos?.y ?? 0)},${Math.floor(botState.pos?.z ?? 0)})`));
              await sleep(2000);

              // Stamp the /rtp cooldown clock NOW so cycle 1's end-of-cycle
              // /rtp is also gated. Without this, the very first /rtp after
              // /tpa-accepted fires immediately (no prior timestamp to gate
              // against). The bot effectively just "teleported" via /tpa, so
              // treat it as the implicit first /rtp.
              markRtpSent(botState, '/tpa (implicit)');

              // ---- Run BREAK → PLACE → /rtp nether → repeat for DEBUG_CYCLES iterations ----
              const DEBUG_CYCLES = Math.max(1, parseInt(process.env.DEBUG_CYCLES, 10) || 3);
              for (let cycle = 1; cycle <= DEBUG_CYCLES; cycle++) {
                if (botState.isShuttingDown || botState.isRestarting) break;
                console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG cycle ${cycle}/${DEBUG_CYCLES}`));

                // Track whether THIS cycle did any real work. If everything
                // ends up no-op'd (totem already done + no totems on hand,
                // break/place disabled) we skip the /rtp nether at the end.
                let cycleDidWork = false;

                // ---- TOTEM logic ----
                // Two independent gates:
                //   A) sell-only: if totems are in inventory (nid=607), always
                //      /sell them — regardless of whether buy is "done" in db.
                //   B) buy+sell: only if NOT yet done in db AND balance ≥ 50k.
                if (DEBUG_TOTEM) {
                  const totemsInInv = statsGrind.countTotemsInInventory(botState);
                  const bal = getBotBalance(botNumber);
                  if (totemsInInv > 0) {
                    console.log(chalk.cyan(`[Bot ${botNumber}] ⚙ TOTEM: ${totemsInInv} totem(s) in inventory — running sell-only`));
                    try {
                      await statsGrind.runTotemBuyPhase(botState, client, { debug: true });
                    } catch (e) {
                      console.log(chalk.red(`[Bot ${botNumber}] ⚙ TOTEM sell-only error: ${e.message}`));
                    }
                    cycleDidWork = true;
                    await sleep(2000);
                  } else if (botState.totemBuyCompleted) {
                    console.log(chalk.gray(`[Bot ${botNumber}] ⚙ TOTEM: already done in db + no totems in inventory — skip`));
                  } else if (bal === null) {
                    console.log(chalk.gray(`[Bot ${botNumber}] ⚙ TOTEM: balance not yet parsed — skipping for this cycle`));
                  } else if (bal < 50_000) {
                    console.log(chalk.gray(`[Bot ${botNumber}] ⚙ TOTEM: balance $${bal} < 50k — skipping`));
                  } else {
                    console.log(chalk.cyan(`[Bot ${botNumber}] ⚙ TOTEM: balance $${bal} ≥ 50k and not done yet — running buy+sell`));
                    try {
                      const totemOk = await statsGrind.runTotemBuyPhase(botState, client, { debug: true });
                      if (totemOk === true && botState.totemBuyCompleted) {
                        await markTotemDone(botNumber, botState.minecraftUsername);
                        console.log(chalk.green(`[Bot ${botNumber}] ⚙ TOTEM: persisted to totem_buysell.db — will never run again`));
                      } else {
                        console.log(chalk.yellow(`[Bot ${botNumber}] ⚙ TOTEM: workflow did NOT succeed — NOT persisting (will retry next cycle)`));
                      }
                    } catch (e) {
                      console.log(chalk.red(`[Bot ${botNumber}] ⚙ TOTEM: error: ${e.message}`));
                    }
                    cycleDidWork = true;
                    await sleep(2000);
                  }
                }

              if (DEBUG_BREAK) {
                cycleDidWork = true;
                const breakBudget = DEBUG_BREAK_MIN + Math.floor(Math.random() * (DEBUG_BREAK_MAX - DEBUG_BREAK_MIN + 1));
                console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG_BREAK: target ${breakBudget} blocks (range ${DEBUG_BREAK_MIN}-${DEBUG_BREAK_MAX})`));
                await statsGrind.runBlockFarmPhase(botState, client, {
                  radius: GRIND_BLOCK_RADIUS,
                  breakDelayMs: GRIND_BREAK_DELAY_MS,
                  confirmPollMs: GRIND_BREAK_CONFIRM_POLL_MS,
                  maxAttempts: breakBudget * 3, // headroom for stuck-aborts; succeed-target gates the loop
                  succeedTarget: breakBudget,
                  interAttemptDelayMs: 0,
                  whitelistSet: GRIND_BLOCK_WHITELIST_SET,
                  debug: true,
                  getBotBalance, // for the cross-cycle no-money cache
                  autoBuyPickaxe: TOGGLE_PICKAXEBUY,
                });
                console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG_BREAK: Block farm pass complete`));
              } else {
                console.log(chalk.gray(`[Bot ${botNumber}] ⚙ DEBUG_BREAK=false — skipping break test`));
              }

              if (DEBUG_PLACE) {
                cycleDidWork = true;
                // Prefer placing blocks already in inventory (e.g. netherrack picked up during
                // the break pass) — only fall back to the /shop end-stone purchase workflow
                // when there's nothing placeable on hand.
                const placeBudget = DEBUG_PLACE_MIN + Math.floor(Math.random() * (DEBUG_PLACE_MAX - DEBUG_PLACE_MIN + 1));
                const invPlaceable = statsGrind.findInventoryPlaceable(botState);
                if (invPlaceable) {
                  console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG_PLACE: target ${placeBudget} blocks (range ${DEBUG_PLACE_MIN}-${DEBUG_PLACE_MAX}) | nid=${invPlaceable.item.network_id} count=${invPlaceable.item.count}`));
                  await statsGrind.runPlaceFromInventoryPhase(botState, client, { item: invPlaceable, succeedTarget: placeBudget, debug: true });
                  console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG_PLACE: inventory-place pass complete`));
                } else {
                  console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG_PLACE: no inventory blocks — running /shop end-stone buy & place (target ${placeBudget})`));
                  await statsGrind.runEndStonePlaceTest(botState, client, { debug: true, succeedTarget: placeBudget });
                  console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG_PLACE: end-stone test complete`));
                }
              } else {
                console.log(chalk.gray(`[Bot ${botNumber}] ⚙ DEBUG_PLACE=false — skipping place test`));
              }

                // End of cycle: only /rtp nether if we actually did something
                // this cycle. Otherwise spinning the cycle loop just wastes
                // teleports on a bot that has no work left to do.
                if (!cycleDidWork) {
                  console.log(chalk.gray(`[Bot ${botNumber}] ⚙ Cycle ${cycle} was a no-op (totem done + break/place disabled) — stopping cycle loop early`));
                  break;
                }
                if (cycle < DEBUG_CYCLES) {
                  // Try to teleport for a fresh spot, but if the /rtp
                  // cooldown is still active just skip the teleport and
                  // let the next cycle break/place at the SAME location
                  // (still earns stats from re-breaking last cycle's
                  // placed end stones). Wasting 5 min idle waiting for
                  // the cooldown helps neither stats nor anti-spam.
                  const rtpCooldown = getRtpCooldownRemaining(botState);
                  const teleported = rtpCooldown <= 0;
                  if (rtpCooldown > 0) {
                    console.log(chalk.cyan(`[Bot ${botNumber}] ⚙ Cycle ${cycle} done — /rtp on cooldown (${Math.ceil(rtpCooldown/1000)}s left), staying at current location for next cycle`));
                    // No 10s teleport-settle; just a short pause so the
                    // place pass's last update_block ingests cleanly.
                    await sleep(1000);
                  } else {
                    console.log(chalk.cyan(`[Bot ${botNumber}] ⚙ Cycle ${cycle} done — /rtp for fresh spot`));
                    await sendRtpNetherGated(botState, client, `debug-cycle-${cycle}`, { skipIfCooldown: false });
                    await sleep(10_000);
                  }
                  // ONLY wipe per-cycle world state when we actually teleported
                  // to a fresh chunk. Staying at the same location must KEEP
                  // botState.world (otherwise the candidateFilter re-tries
                  // already-broken positions, wasting 5×1.5s on no-echo aborts
                  // and tripping the fast-bail), and keep _airTargetBlacklist
                  // for the same reason.
                  if (teleported) {
                    if (botState.world) botState.world.clear();
                    if (botState._unbreakableRids) botState._unbreakableRids.clear();
                    if (botState._abortCountByRid) botState._abortCountByRid.clear();
                    if (botState._punchCountByKey) botState._punchCountByKey.clear();
                    if (botState._punchRidByKey) botState._punchRidByKey.clear();
                    if (botState._airTargetBlacklist) botState._airTargetBlacklist.clear();
                  } else {
                    // At same location: only clear the per-attempt abort
                    // counter (so previously-aborted blocks get a fresh
                    // chance) but KEEP the world map and air blacklist.
                    if (botState._abortCountByRid) botState._abortCountByRid.clear();
                  }
                  await sleep(2_000);
                }
              } // end DEBUG cycle loop
              console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG: all ${DEBUG_CYCLES} cycles complete`));
            } catch (err) {
              console.log(chalk.red(`[Bot ${botNumber}] ⚙ DEBUG: workflow error: ${err.message}`));
            }
          }, 6000); // ~6s buffer for the teleport itself to land + chunks to load
        }

        // ---- AUTO-LOOT: Handle messages during loot workflow ----
        if (botState.lootInProgress) {
          // Detect TPA accepted ("accepted") → transitions tpa_wait → tpa_accepted
          if (botState.lootPhase === 'tpa_wait') {
            if (formattedMsg.toLowerCase().includes('accepted')) {
              console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] TPA accepted: "${formattedMsg}"`));
              if (botState._lootTpaRetryTimer) { clearTimeout(botState._lootTpaRetryTimer); botState._lootTpaRetryTimer = null; }
              botState._lootTpaRetryCount = 0;
              lootOnTeleportDetected(botNumber);
            } else if (formattedMsg.toLowerCase().includes('this user is not online')) {
              const target = lootGetChainTarget(botState.minecraftUsername || botState.authenticatedUsername || 'unknown');
              console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] TPA target "${target}" not online — retrying in 30s`));
              lootScheduleTpaRetry(botNumber, botState);
            }
          }
          // Detect actual teleport ("You teleported") → transitions tpa_accepted → sethome
          if (botState.lootPhase === 'tpa_accepted') {
            if (formattedMsg.includes('You teleported') || formattedMsg.includes('You have been teleported')) {
              console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Teleported: "${formattedMsg}"`));
              lootOnTeleportDetected(botNumber);
            }
          }
          // Detect home teleport messages during home_wait
          if (botState.lootPhase === 'home_wait') {
            if (formattedMsg.includes('teleported to your home') ||
                formattedMsg.includes('Teleporting to home') ||
                formattedMsg.includes('You have been teleported') ||
                formattedMsg.includes('You teleported')) {
              console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Home teleport: "${formattedMsg}"`));
              lootOnTeleportDetected(botNumber);
            }
            // Home not found — remove from bedhome.db and switch to TPA flow
            if (formattedMsg.includes('Home not found') || formattedMsg.includes("don't have a home") || formattedMsg.includes('home does not exist') || formattedMsg.includes("You don't have any homes") || formattedMsg.includes('Home does not exist')) {
              if (botState._lootHomeTeleportTimeout) { clearTimeout(botState._lootHomeTeleportTimeout); botState._lootHomeTeleportTimeout = null; }
              console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] Home not found — removing from bedhome.db, switching to TPA flow`));
              unmarkBotHomeSet(botNumber).then(() => {
                console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Removed from bedhome.db`));
              });
              if (AUTO_TPA_TARGET) {
                const username = botState.minecraftUsername || botState.authenticatedUsername || 'unknown';
                const target = lootGetChainTarget(username);
                console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] ${username} → /tpa ${target} (home invalid, switching to first-time flow)`));
                botState.lootPhase = 'tpa_wait';
                botState.lootWaitingForTpaGui = true;
                botState.sendChatCommand(botState.client, `/tpa ${target}`);
                lootScheduleTpaRetry(botNumber, botState);
              } else {
                console.log(chalk.yellow(`[AutoLoot] [Bot ${botNumber}] No AUTO_TPA_TARGET set — aborting`));
                lootAbortAndReturn(botNumber);
              }
            }
          }

          // Detect "Home set" during sethome phase
          if (botState.lootPhase === 'sethome' && (formattedMsg.includes('Home set') || formattedMsg.includes('home has been set'))) {
            if (botState._lootHomeSetFallback) { clearTimeout(botState._lootHomeSetFallback); botState._lootHomeSetFallback = null; }
            console.log(chalk.green(`[AutoLoot] [Bot ${botNumber}] ✓ Home set confirmed`));
            lootOnHomeSet(botNumber);
          }

          // Detect purchase confirmations during buying phase
          if (botState.lootPhase === 'buying') {
            if (formattedMsg.includes('You received') && formattedMsg.toLowerCase().includes('spawner')) {
              botState.lootServerConfirmed++;
              botState.lootLastPurchaseTime = Date.now();
            }
            if (formattedMsg.includes("don't have enough shards") || formattedMsg.includes('Not enough shards')) {
              botState.lootOutOfShards = true;
            }
          }

          // ---- ANCHOR: Detect incoming TPA requests (anchor bot accepts them) ----
          if (botState.lootIsAnchor) {
            // "PlayerName sent you a tpa request" or "has sent you a teleport request"
            const tpaReqMatch = formattedMsg.match(/^(.+?)(?:\s+sent you a tpa request|\s+has sent you a teleport request)/i);
            if (tpaReqMatch) {
              const requester = tpaReqMatch[1].trim().replace(/ /g, '_');
              const isKnown = lootKnownUsernames.has(requester) || lootKnownUsernames.has(requester.replace(/^\./, ''));
              if (isKnown) {
                console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] [Anchor] Incoming TPA from known bot: ${requester}`));
                lootQueueAccept(requester, botState, client, botNumber);
              } else {
                console.log(chalk.gray(`[AutoLoot] [Bot ${botNumber}] [Anchor] Ignoring TPA from unknown: ${requester}`));
              }
            }
            // "You accepted this tpa" — mark accept complete
            if (formattedMsg.toLowerCase().includes('you accepted this tpa') || formattedMsg.toLowerCase().includes('you accepted the teleport')) {
              lootOnAcceptComplete(botNumber);
            }
          }
        }

        // Skip processing other messages if in AFK lobby and not performing workflows
        // This reduces RAM usage from chat spam processing
        // Exception: always process AFK messages (for first-time home setup detection)
        if (botState.isInAfkLobby && !botState.performingSellPrep && !botState.awaitingSellResult && !botState.lootInProgress
            && !formattedMsg.includes('ᴀꜰᴋ')) {
          return; // Ignore all other chat when idle in AFK lobby
        }
        
        if (formattedMsg.includes('+$') && botState.awaitingSellResult) {
          console.log(chalk.green(`[Bot ${botState.botNumber}] [ReadyWorkflow] Sell income detected: ${formattedMsg}`));
          botState.awaitingSellResult = false;
          botState.handleReadyWorkflowSuccess();
        }

        if (formattedMsg.includes('You teleported to the ᴀꜰᴋ')) {
          if (!botState.performingSellPrep) {
            botState.setAfkLobby(true);
            console.log(chalk.green(`[Bot ${botState.botNumber}] AFK ✓ (${formattedMsg.match(/\d+/)?.[0] || '?'})`));
            if (botState.afkTimer) {
              clearTimeout(botState.afkTimer);
              botState.afkTimer = null;
            }
            botState.awaitingAfkTeleport = false;
            
            // Start memory cycle timer only after reaching AFK lobby
            // Random 16-24 hours to release accumulated memory
            if (!botState.memoryCycleTimer) {
              const cycleMinutes = 960 + Math.floor(Math.random() * 481); // 960-1440 min (16-24 hours)
              const cycleMs = cycleMinutes * 60 * 1000;
              botState.memoryCycleTimer = setTimeout(() => {
                console.log(chalk.yellow(`[Bot ${botState.botNumber}] Memory cycle restart (${cycleMinutes}min)`));
                botState.connectionAttempts = 0;
                botState.scheduleRestart('memory-cycle');
              }, cycleMs);
              if (LOG_LEVEL === 'debug') {
                console.log(chalk.gray(`[Bot ${botState.botNumber}] Memory cycle scheduled in ${cycleMinutes} minutes`));
              }
            }
            
            if (!botState.afkAnnounced) {
              botState.afkAnnounced = true;
              batchAfkWebhook(`[Bot ${botState.botNumber}] ${botState.minecraftUsername || 'unknown'} in AFK`);
            }
            
            // Start anti-detection features when entering AFK lobby
            startAfkActions(botState, client);
            scheduleAIChat(botState, client);

            // First-time home setup: if bot is NOT in bedhome.db, queue it for the
            // anchor chain so bots TPA through each other instead of all hitting AUTO_TPA_TARGET
            triggerHomeSetupIfNeeded(botState, { delayMs: 5000, requireAfkLobby: true });
          } else {
            console.log(chalk.yellow(`[Bot ${botState.botNumber}] You teleported to the ᴀꜰᴋ ${formattedMsg.match(/\d+/)?.[0] || ''}`));
          }
        }
        
        // Team chat logic removed for anti-detection - bots now chat in public
        
        // Detect ban messages
        if (formattedMsg.toLowerCase().includes('you are banned') || 
            formattedMsg.toLowerCase().includes('you have been banned')) {
          console.log(chalk.red(`[Bot ${botState.botNumber}] BAN DETECTED! Message: ${formattedMsg}`));
          sendBannedNotification(botState.botNumber, formattedMsg).catch(err => {
            console.error(chalk.red(`[Bot ${botState.botNumber}] Error sending ban notification:`), err.message);
          });
        }
        
        if (formattedMsg.includes('WARNING:')) {
          console.log(chalk.gray(`[Bot ${botState.botNumber}] ${formattedMsg}`));
        }
        
        // Player chat logging removed for anti-detection - only log bot's own messages and shards
      } catch (error) {
        console.error(chalk.red(`[Bot ${botNumber}] Text handler error:`), error.message);
      }
    });

    client.on('command_output', (packet) => {
      try {
        if (!packet || !packet.origin) return;
        if (botState.lastCommandRequestId && packet.origin.request_id !== botState.lastCommandRequestId) return;
        const outputs = Array.isArray(packet.output)
          ? packet.output
            .map(o => {
              const msg = o?.message_id || '';
              const params = Array.isArray(o?.parameters) && o.parameters.length ? ` ${o.parameters.join(' ')}` : '';
              return `${msg}${params}`.trim();
            })
            .filter(Boolean)
            .join(' | ')
          : '';
        if (outputs) {
          console.log(chalk.gray(`[Bot ${botNumber}] Command output (${botState.lastCommand || 'unknown'}): ${outputs}`));
        }
      } catch (error) {
      }
    });

    // ---- SCOREBOARD TRACKING (shards / balance / deaths) ----
    // Sidebar entries we recognize:
    //   "★ Shards 2.45K"           -> shards
    //   "Money $12,345" / "$1.2M"  -> balance
    //   "Deaths 12"                -> deaths
    // Shard updates are throttled to 60s (logging spam); balance/deaths to 5s.
    let lastShardUpdateTime = 0;
    let lastBalanceUpdateTime = 0;
    let lastDeathsUpdateTime = 0;
    client.on('set_score', (packet) => {
      try {
        if (!packet || !packet.entries) return;
        const now = Date.now();
        const action = packet.action;
        if (action === 'remove' || action === 1) return; // Only process add/change
        const shardThrottled = (now - lastShardUpdateTime) < 60000;
        const balanceThrottled = (now - lastBalanceUpdateTime) < 5000;
        const deathsThrottled = (now - lastDeathsUpdateTime) < 5000;
        if (shardThrottled && balanceThrottled && deathsThrottled) return;
        let gotShard = false, gotBalance = false, gotDeaths = false;
        for (const entry of packet.entries) {
          if (!entry.custom_name) continue;
          const clean = entry.custom_name.replace(/§[0-9a-fk-or]/gi, '').trim();
          if (!shardThrottled && !gotShard) {
            const m = clean.match(/Shards\s+([\d.]+[KMB]?)/i);
            if (m) {
              lastShardUpdateTime = now;
              updateBotShards(botNumber, m[1]);
              gotShard = true;
            }
          }
          if (!balanceThrottled && !gotBalance) {
            const m = clean.match(/(?:Money|Balance|Coins)\s*:?\s*\$?([\d.,]+\s*[KMB]?)/i) || clean.match(/\$\s*([\d.,]+\s*[KMB]?)/);
            if (m) {
              lastBalanceUpdateTime = now;
              updateBotBalance(botNumber, m[1]);
              gotBalance = true;
            }
          }
          if (!deathsThrottled && !gotDeaths) {
            const m = clean.match(/Deaths?\s+([\d,]+)/i);
            if (m) {
              lastDeathsUpdateTime = now;
              updateBotDeaths(botNumber, m[1]);
              gotDeaths = true;
            }
          }
          if (gotShard && gotBalance && gotDeaths) break;
        }
      } catch (_) {}
    });

    client.on('modal_form_request', async (packet) => {
      if (!packet) return;
      if (!botState.awaitingAfkTeleport) return;

      try {
        const formData = JSON.parse(packet.data);
        await sleep(1500);

        let responseData;
        if (formData.type === 'form') {
          responseData = JSON.stringify(0);
        } else if (formData.type === 'modal') {
          responseData = JSON.stringify(true);
        } else {
          responseData = JSON.stringify([]);
        }

        const response = {
          form_id: packet.form_id,
          data: responseData
        };
        client.queue('modal_form_response', response);

        botState.waitingForAfkGui = false;
        if (botState.afkRetryTimer) clearTimeout(botState.afkRetryTimer);
      } catch (error) {
      }
    });

    // Minimal move_player handler - used for teleport detection + position tracking
    client.on('move_player', (packet) => {
      if (!packet) return;
      const isTeleport = packet.mode === 2 || packet.mode === 'teleport';
      if (!isTeleport) return;
      if (client?.entityId != null && packet.runtime_id != null && packet.runtime_id.toString() !== client.entityId.toString()) {
        return;
      }

      if (packet.position) {
        botState.pos.x = packet.position.x;
        botState.pos.y = packet.position.y;
        botState.pos.z = packet.position.z;
      }
      if (packet.yaw != null) {
        botState.rot.yaw = packet.yaw;
        botState.rot.headYaw = packet.head_yaw || packet.yaw;
      }
      if (packet.pitch != null) botState.rot.pitch = packet.pitch;

      // ---- AUTO-LOOT: Detect teleport during loot workflow ----
      // Only for home_wait (/home 1 teleport). tpa_wait uses text detection ("accepted") instead.
      if (botState.lootInProgress && botState.lootPhase === 'home_wait') {
        console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Teleport detected (move_player) during home_wait`));
        lootOnTeleportDetected(botNumber);
      }

      if (botState.awaitingAfkTeleport && !botState.afkAnnounced && !botState.performingSellPrep) {
        botState.afkAnnounced = true;
        botState.awaitingAfkTeleport = false;
        botState.waitingForAfkGui = false;
        if (botState.afkTimer) clearTimeout(botState.afkTimer);
        if (botState.afkRetryTimer) clearTimeout(botState.afkRetryTimer);
        
        // Log retry success if there were retries
        if (botState.afkRetryCount > 0) {
          console.log(chalk.green(`[Bot ${botNumber}] ✓ Teleport successful after ${botState.afkRetryCount} retry(ies)`));
          botState.afkRetryCount = 0; // Reset retry counter
        }
        
        batchAfkWebhook(`[Bot ${botNumber}] ${botState.minecraftUsername || 'unknown'} now afking`);
        if (LOG_LEVEL !== 'error') {
          console.log(chalk.cyan(`[Bot ${botNumber}] Teleport detected`));
        }

        botState.setAfkLobby(true);

        // Random 16-24 hours to release accumulated memory
        if (!botState.memoryCycleTimer) {
          const cycleMinutes = 960 + Math.floor(Math.random() * 481); // 960-1440 min (16-24 hours)
          const cycleMs = cycleMinutes * 60 * 1000;
          botState.memoryCycleTimer = setTimeout(() => {
            console.log(chalk.yellow(`[Bot ${botState.botNumber}] Memory cycle restart (${cycleMinutes}min)`));
            botState.connectionAttempts = 0;
            botState.scheduleRestart('memory-cycle');
          }, cycleMs);
          if (LOG_LEVEL === 'debug') {
            console.log(chalk.gray(`[Bot ${botState.botNumber}] Memory cycle scheduled in ${cycleMinutes} minutes`));
          }
        }

        startAfkActions(botState, client);
        scheduleAIChat(botState, client);
      }

    });

    client.on('container_open', async (packet) => {
      if (!packet) return;
      
      if (botState.awaitingSellGui && packet.window_id === 'first') {
        console.log(chalk.cyan(`[Bot ${botNumber}] [ReadyWorkflow] Sell GUI container opened (window=${packet.window_id})`));
      }
    });


    client.on('death_info', (packet) => {
      if (botState._deathInfoResolve) {
        console.log(chalk.magenta(`[Bot ${botNumber}] [KillRespawn] death_info received: ${packet?.cause || 'unknown'}`));
        botState._deathInfoResolve(true);
        botState._deathInfoResolve = null;
      }
      // Auto-respawn + /rtp nether path: any natural death (lava, mob, fall)
      // during the grind/break workflow should trigger the same recovery as
      // the explicit /kill workflow — respawn → wait → /rtp nether → resume.
      handleNaturalDeath(`death_info:${packet?.cause || 'unknown'}`);
    });

    // ---- Auto-respawn for natural deaths during grind ----
    // The server sends entity_event { eid: <bot eid>, event: 'death_animation' }
    // when the bot dies from any cause. If we don't respawn the bot it'll
    // sit on the death screen forever (grind loops will spin uselessly).
    // This handler fires the respawn packet sequence + /rtp nether to fetch
    // a fresh chunk, mirroring the kill-respawn workflow.
    let _naturalDeathInProgress = false;
    const handleNaturalDeath = (source) => {
      if (_naturalDeathInProgress) return;
      if (botState.killRespawnInProgress) return; // /kill workflow owns the respawn
      if (botState.isShuttingDown || botState.isRestarting) return;
      _naturalDeathInProgress = true;
      // Signal the grind workflow that a natural death is in progress so any
      // in-flight runBlockFarmPhase / runPlacePhase exits its loop immediately
      // instead of continuing to attempt break/place actions at the new XYZ
      // after /rtp. Without this the break loop sees the world clear, picks
      // new candidates at the post-rtp location, and never lets the place
      // phase (or any subsequent phase) run.
      botState._naturalDeathInProgress = true;
      console.log(chalk.red(`[Bot ${botNumber}] [Death] ☠ Bot died (${source}) — sending respawn + /rtp (pool-randomised)`));
      (async () => {
        try {
          const eid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : (client.entityId?.toString() || '0');
          // Wait briefly for the death screen to render server-side.
          await new Promise(r => setTimeout(r, 1500));
          // Click respawn button (state=2) — same shape used by kill-respawn.
          try {
            client.queue('respawn', { position: { x: 0, y: 0, z: 0 }, state: 2, runtime_entity_id: eid });
          } catch (_) {}
          await new Promise(r => setTimeout(r, 500));
          // Finalize respawn via player_action.
          try {
            client.queue('player_action', {
              runtime_entity_id: eid,
              action: 'respawn',
              position: { x: 0, y: 0, z: 0 },
              result_position: { x: 0, y: 0, z: 0 },
              face: -1,
            });
          } catch (_) {}
          // After respawn the bot is in the spawn lobby. Wait 30 s so the
          // chunks fully load, then force a /rtp regardless of the 1 h
          // cooldown gate — the lobby is exactly the place we must escape
          // from. Without bypassCooldown the bot would idle in lobby for
          // up to an hour, getting picked off by other players or just
          // sitting still and earning nothing.
          console.log(chalk.cyan(`[Bot ${botNumber}] [Death] Respawned in lobby — waiting 30s before /rtp`));
          await new Promise(r => setTimeout(r, 30_000));
          if (botState.isShuttingDown || botState.isRestarting) return;
          console.log(chalk.cyan(`[Bot ${botNumber}] [Death] 30s elapsed — sending /rtp (cooldown bypassed for lobby escape)`));
          // Stamp the cooldown timestamp synchronously BEFORE the fire-and-forget
          // gated send so any follow-up sees the cooldown active.
          markRtpSent(botState, 'death-respawn');
          sendRtpNetherGated(botState, client, 'death-respawn', { bypassCooldown: true }).catch(() => {});
          // Clear stale break/world state so the next pass re-learns cleanly.
          if (botState.world) botState.world.clear();
          botState._airRid = null;
          if (botState._breakableRids) botState._breakableRids.clear();
          if (botState._unbreakableRids) botState._unbreakableRids.clear();
          if (botState._abortCountByRid) botState._abortCountByRid.clear();
          if (botState._punchCountByKey) botState._punchCountByKey.clear();
          if (botState._punchRidByKey) botState._punchRidByKey.clear();
          if (botState._airTargetBlacklist) botState._airTargetBlacklist.clear();
        } catch (e) {
          console.log(chalk.red(`[Bot ${botNumber}] [Death] auto-respawn error: ${e.message}`));
        } finally {
          // Release the lock after the post-/rtp window. Use a longer
          // window so a quick succession of death/respawn events (e.g.
          // multiple hurt+death animations) doesn't fire respawn twice.
          setTimeout(() => {
            _naturalDeathInProgress = false;
            botState._naturalDeathInProgress = false;
          }, 15000);
        }
      })();
    };

    // Listen for entity_event with our own runtimeEntityId + death_animation.
    // This is the most reliable "I just died" signal during grind.
    client.on('entity_event', (packet) => {
      if (!packet) return;
      if (packet.event !== 'death_animation') return;
      const myEid = botState.runtimeEntityId;
      if (myEid == null) return;
      const pktEid = packet.runtime_entity_id ?? packet.eid;
      // EIDs may be BigInt or Number; compare as string to be safe.
      if (pktEid != null && String(pktEid) === String(myEid)) {
        handleNaturalDeath('entity_event:death_animation');
      }
    });

    client.on('set_health', (packet) => {
      if (botState._deathInfoResolve && (packet?.health ?? 20) <= 0) {
        console.log(chalk.magenta(`[Bot ${botNumber}] [KillRespawn] set_health=0 received (death signal)`));
        botState._deathInfoResolve(true);
        botState._deathInfoResolve = null;
      }
    });

    client.on('respawn', (packet) => {
      // Any server respawn packet during kill workflow signals death
      if (botState._deathInfoResolve) {
        console.log(chalk.magenta(`[Bot ${botNumber}] [KillRespawn] respawn packet received (state=${packet?.state}, death signal)`));
        botState._deathInfoResolve(true);
        botState._deathInfoResolve = null;
      }
      setTimeout(() => {
        if (botState.killRespawnInProgress) {
          console.log(chalk.gray(`[Bot ${botNumber}] Respawn during kill/respawn workflow — skipping AFK`));
          return;
        }
        // Skip all workflows in debug TPA mode
        if (DEBUG_TPA_MODE) {
          console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ DEBUG TPA MODE - Ignoring respawn workflow`));
          return;
        }
        if (botState.performingSellPrep) {
          console.log(chalk.yellow(`[Bot ${botNumber}] Respawn during sell workflow, skipping AFK command`));
          return;
        }
        if (botState.performingSettingsWorkflow) {
          console.log(chalk.yellow(`[Bot ${botNumber}] Respawn during settings workflow, skipping AFK command`));
          return;
        }
        if (botState.lootInProgress) {
          console.log(chalk.yellow(`[Bot ${botNumber}] Respawn during loot workflow, skipping AFK command`));
          if (botState.lootPhase === 'home_wait') {
            lootOnTeleportDetected(botNumber);
          }
          return;
        }
        if (botState.grindCycleRunning) {
          console.log(chalk.gray(`[Bot ${botNumber}] Respawn during grind cycle — skipping /afk (grind owns its own /rtp + workflow loop)`));
        } else if (!botState.isInAfkLobby && !botState.waitingForAfkGui && !botState.awaitingAfkTeleport) {
          console.log(chalk.cyan(`[Bot ${botNumber}] Respawned, sending AFK command...`));
          botState.sendChatCommand(client, botState.afkCommand);
          botState.waitForAfkTeleport();
        } else {
          console.log(chalk.gray(`[Bot ${botNumber}] AFK ✓ (respawn)`));
        }
      }, 5000);
    });

    client.on('inventory_content', async (packet) => {
      if (!packet) return;
      botState.setInventoryCache(packet.window_id, packet.input || packet.contents || []);

      // ---- KILL CONFIRMATION GUI: resolve the promise so startKillRespawnWorkflow can click slot 15 ----
      const KILL_GUI_IGNORE_WINDOWS = new Set(['inventory', 'offhand', 'armor', 'ui', 'hotbar']);
      if (botState.waitingForKillGui && botState._killGuiResolve
          && packet.input && packet.input.length >= 16
          && !KILL_GUI_IGNORE_WINDOWS.has(packet.window_id)) {
        console.log(chalk.cyan(`[Bot ${botNumber}] [KillRespawn] Kill confirmation GUI detected (window=${packet.window_id}, ${packet.input.length} slots)`));
        botState._killGuiResolve({ windowId: packet.window_id, items: packet.input });
        botState._killGuiResolve = null;
        return;
      }

      // ---- AUTO-LOOT: GUI handling during loot workflow ----
      if (botState.lootInProgress && packet.input) {
        const windowId = packet.window_id;
        const slotCount = packet.input.length;

        // Track player inventory items for drop phase
        if (windowId === 'inventory') {
          if (!botState.lootInventoryItems) botState.lootInventoryItems = new Map();
          botState.lootInventoryItems.clear();
          packet.input.forEach((item, index) => {
            if (item && item.has_stack_id && item.stack_id) {
              botState.lootInventoryItems.set(index, item);
            }
          });
        }

        // TPA confirm GUI (27 slots) — click slot 16 to confirm outgoing TPA or anchor accept
        if (slotCount === 27 && (botState.lootWaitingForTpaGui || (botState.lootIsAnchor && lootAcceptBusy))) {
          const isAnchorAccept = botState.lootIsAnchor && lootAcceptBusy;
          if (botState.lootWaitingForTpaGui) botState.lootWaitingForTpaGui = false;
          console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] ${isAnchorAccept ? '[Anchor] Accept' : 'TPA confirm'} GUI detected (27 slots)`));
          await sleep(500);
          try {
            const slot16Item = packet.input[16];
            if (slot16Item && slot16Item.stack_id) {
              client.queue('item_stack_request', {
                requests: [{
                  request_id: -3,
                  actions: [{
                    type_id: 'place', count: 1,
                    source: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: 16, stack_id: slot16Item.stack_id },
                    destination: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: 15, stack_id: 0 }
                  }],
                  custom_names: [], cause: -1
                }]
              });
              console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] → ${isAnchorAccept ? 'Anchor accept' : 'TPA confirm'} clicked`));
            }
          } catch (err) {
            console.log(chalk.red(`[AutoLoot] [Bot ${botNumber}] TPA GUI click error: ${err.message}`));
          }
          return;
        }

        // (Homes GUI removed — using /sethome 1 command instead)

        // Shardshop GUI — any non-player window during shardshop_wait phase
        if (botState.lootWaitingForShardshopGui && windowId !== 'inventory' && windowId !== 'armor' && windowId !== 'offhand') {
          botState.lootWaitingForShardshopGui = false;
          botState.lootShardshopWindowId = windowId;
          if (!botState.lootGuiSlots) botState.lootGuiSlots = new Map();
          botState.lootGuiSlots.clear();
          packet.input.forEach((item, index) => {
            if (item && item.has_stack_id && item.stack_id) {
              botState.lootGuiSlots.set(index, item);
            }
          });
          console.log(chalk.cyan(`[AutoLoot] [Bot ${botNumber}] Shardshop GUI detected (${slotCount} slots)`));
          setTimeout(() => lootStartBuying(botNumber), 1000);
          return;
        }

        // Update GUI slot tracking during buy phase (server sends updated inventory_content on each purchase)
        if (botState.lootPhase === 'buying' && windowId !== 'inventory' && windowId !== 'armor' && windowId !== 'offhand') {
          if (!botState.lootGuiSlots) botState.lootGuiSlots = new Map();
          botState.lootGuiSlots.clear();
          packet.input.forEach((item, index) => {
            if (item && item.has_stack_id && item.stack_id) {
              botState.lootGuiSlots.set(index, item);
            }
          });
        }
      }

      // DEBUG TPA MODE: Handle TPA GUI confirmation (27 slots, click slot 16)
      if (DEBUG_TPA_MODE && botState.debugTpaWaitingForConfirm && packet.input && packet.input.length === 27) {
        console.log(chalk.magenta(`[Bot ${botNumber}] ⚙ TPA GUI detected (27 slots)`));
        botState.debugTpaWaitingForConfirm = false;
        
        await sleep(500);
        
        try {
          const confirmSlot = 16;
          const slot16Item = packet.input[confirmSlot];
          
          if (slot16Item && slot16Item.stack_id) {
            console.log(chalk.cyan(`[Bot ${botNumber}] → Clicking TPA confirm (slot 16)...`));
            
            const clickPacket = {
              requests: [
                {
                  request_id: -3,
                  actions: [
                    {
                      type_id: 'place',
                      count: 1,
                      source: {
                        slot_type: {
                          container_id: 'container',
                          dynamic_container_id: undefined
                        },
                        slot: 16,
                        stack_id: slot16Item.stack_id
                      },
                      destination: {
                        slot_type: {
                          container_id: 'container',
                          dynamic_container_id: undefined
                        },
                        slot: 15,
                        stack_id: 0
                      }
                    }
                  ],
                  custom_names: [],
                  cause: -1
                }
              ]
            };
            
            client.queue('item_stack_request', clickPacket);
            console.log(chalk.green(`[Bot ${botNumber}] ✓ TPA confirm sent — waiting for 'accepted' message...`));
            
          } else {
            console.log(chalk.yellow(`[Bot ${botNumber}] No item at TPA confirm slot 16`));
          }
        } catch (err) {
          console.error(chalk.red(`[Bot ${botNumber}] TPA confirm error: ${err.message}`));
        }
        return; // Don't process other GUI logic
      }
      
      // Handle AFK GUI detection and clicking (54 slots with amethyst at slot 49)
      // Skip in debug TPA mode
      if (DEBUG_TPA_MODE) {
        return; // Skip all other GUI processing in debug mode
      }
      
      if (botState.waitingForAfkGui && packet.input && packet.input.length === 54) {
        console.log(chalk.cyan(`[Bot ${botNumber}] AFK GUI detected (54 slots)`));
        
        botState.waitingForAfkGui = false;
        if (botState.afkRetryTimer) clearTimeout(botState.afkRetryTimer);
        
        await sleep(1000);
        
        try {
          const amethystSlot = 49;
          const slot49Item = packet.input[amethystSlot];
          
          if (slot49Item && slot49Item.stack_id) {
            console.log(chalk.cyan(`[Bot ${botNumber}] Clicking amethyst at slot 49...`));
            
            // Use same packet structure as TPA confirm from bedhome.js
            // Move item from slot 49 (container) to hotbar slot 1
            const clickPacket = {
              requests: [
                {
                  request_id: -3,
                  actions: [
                    {
                      type_id: 'place',
                      count: 1,
                      source: {
                        slot_type: {
                          container_id: 'container',
                          dynamic_container_id: undefined
                        },
                        slot: 49,
                        stack_id: slot49Item.stack_id
                      },
                      destination: {
                        slot_type: {
                          container_id: 'inventory',
                          dynamic_container_id: undefined
                        },
                        slot: 1, // Hotbar slot 1
                        stack_id: 0
                      }
                    }
                  ],
                  custom_names: [],
                  cause: -1
                }
              ]
            };
            
            client.queue('item_stack_request', clickPacket);
            console.log(chalk.green(`[Bot ${botNumber}] ✓ Sent AFK GUI click (slot 49 → hotbar 1)`));
            
            // Reset retry counter on successful GUI interaction
            if (botState.afkRetryCount > 0) {
              console.log(chalk.green(`[Bot ${botNumber}] ✓ AFK GUI clicked after ${botState.afkRetryCount} retry(ies)`));
              botState.afkRetryCount = 0;
            }
            
            // Wait for teleport
            await sleep(2000);
            
          } else {
            console.log(chalk.yellow(`[Bot ${botNumber}] No item found at slot 49 in AFK GUI`));
          }
        } catch (err) {
          console.error(chalk.red(`[Bot ${botNumber}] AFK GUI click error: ${err.message}`));
        }
      }

      // Handle Settings GUI - Click toggles that are "Currently: ON" to turn them OFF
      // Slot 18: Player Visibility, Slot 0: Public Chat, Slot 10: Totem Particles, Slot 20: TPA Confirm Menus
      // Each click is verified by re-reading NBT after the click to confirm it's OFF
      if (botState.waitingForSettingsGui && packet.input && packet.input.length >= 27 && packet.window_id !== 'inventory') {
        console.log(chalk.cyan(`[Bot ${botNumber}] Settings GUI detected (${packet.input.length} slots, window=${packet.window_id})`));
        
        botState.waitingForSettingsGui = false;
        const winId = packet.window_id;
        
        // Wait for items to populate
        await sleep(1500);
        
        // Skip settings processing if loot started mid-workflow
        if (botState.lootInProgress) {
          console.log(chalk.gray(`[Bot ${botNumber}] Settings GUI arrived but loot in progress — skipping`));
          botState.performingSettingsWorkflow = false;
          if (botState.settingsResolve) { botState.settingsResolve('done'); botState.settingsResolve = null; }
          return;
        }
        
        // Helper: click a settings slot and verify it turned OFF (retry up to 5 times)
        const clickAndVerify = async (slotNum, label, baseRequestId, hotbarSlot) => {
          if (botState.lootInProgress) return true; // Bail if loot started
          const MAX_RETRIES = 5;
          for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            const items = botState.getCachedInventory(winId) || packet.input;
            const item = items[slotNum];
            const status = getSettingStatus(item);
            
            if (attempt === 0) {
              console.log(chalk.gray(`[Bot ${botNumber}] ${label} (slot ${slotNum}): ${status}`));
            }
            
            // Check if already OFF
            if (isSettingCurrentlyOff(item)) {
              if (attempt === 0) {
                console.log(chalk.gray(`[Bot ${botNumber}] ${label} already OFF — skipping`));
              } else {
                console.log(chalk.green(`[Bot ${botNumber}] ✓ ${label} confirmed OFF after ${attempt} click(s)`));
              }
              return true;
            }
            
            // Check if ON (needs clicking)
            if (item && item.stack_id && isSettingCurrentlyOn(item)) {
              if (attempt > 0) {
                console.log(chalk.yellow(`[Bot ${botNumber}] ${label} still ON — retry #${attempt}`));
              }
              console.log(chalk.cyan(`[Bot ${botNumber}] Clicking ${label} at slot ${slotNum} (turning OFF)...`));
              
              // Step 1: Take item from slot
              client.queue('item_stack_request', {
                requests: [{
                  request_id: baseRequestId - (attempt * 2),
                  actions: [{
                    type_id: 'take',
                    count: 1,
                    source: { slot_type: { container_id: 'container' }, slot: slotNum, stack_id: item.stack_id },
                    destination: { slot_type: { container_id: 'cursor' }, slot: 0, stack_id: 0 }
                  }],
                  custom_names: [],
                  cause: -1
                }]
              });
              
              // Wait 2 seconds for server to process
              await sleep(2000);
              
              // Step 2: Place item on hotbar
              client.queue('item_stack_request', {
                requests: [{
                  request_id: baseRequestId - (attempt * 2) - 1,
                  actions: [{
                    type_id: 'place',
                    count: 1,
                    source: { slot_type: { container_id: 'cursor' }, slot: 0, stack_id: item.stack_id },
                    destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: hotbarSlot, stack_id: 0 }
                  }],
                  custom_names: [],
                  cause: -1
                }]
              });
              
              console.log(chalk.green(`[Bot ${botNumber}] ✓ Sent ${label} click (slot ${slotNum})`));
              // Wait for server to process and send updated inventory
              await sleep(15000);
            } else {
              // No valid item or unknown status — skip
              console.log(chalk.yellow(`[Bot ${botNumber}] ${label} status unclear (${status}) — skipping`));
              return false;
            }
          }
          
          // Final check after all retries
          const finalItems = botState.getCachedInventory(winId) || packet.input;
          const finalItem = finalItems[slotNum];
          if (isSettingCurrentlyOff(finalItem)) {
            console.log(chalk.green(`[Bot ${botNumber}] ✓ ${label} confirmed OFF`));
            return true;
          }
          console.log(chalk.red(`[Bot ${botNumber}] ${label} still not OFF after ${MAX_RETRIES} attempts`));
          return false;
        };
        
        try {
          const visOk = await clickAndVerify(18, 'Player Visibility', -10, 0);
          await sleep(1500);
          const chatOk = await clickAndVerify(0, 'Public Chat', -20, 1);
          await sleep(1500);
          const partOk = await clickAndVerify(10, 'Totem Particles', -30, 2);
          await sleep(1500);
          const tpaConfirmOk = await clickAndVerify(20, 'TPA Confirm Menus', -50, 4);
          await sleep(1500);
          const quietOk = await clickAndVerify(35, 'Quiet Spawn', -40, 3);
          
          const allOff = visOk && chatOk && partOk && tpaConfirmOk && quietOk;
          
          // Only mark DBs as done if ALL toggles confirmed OFF
          if (allOff) {
            await markPlayerVisibilityOff(botNumber);
            await markChatParticlesOff(botNumber);
            console.log(chalk.green(`[Bot ${botNumber}] ✓ Bandwidth optimization complete (all confirmed OFF)`));
          } else {
            const failed = [
              !visOk && 'Player Visibility',
              !chatOk && 'Public Chat',
              !partOk && 'Totem Particles',
              !tpaConfirmOk && 'TPA Confirm Menus',
              !quietOk && 'Quiet Spawn'
            ].filter(Boolean).join(', ');
            console.log(chalk.red(`[Bot ${botNumber}] ✗ Settings failed for: ${failed} (will retry next session)`));
            
            // Send webhook alert for failed settings
            try {
              const webhookUrl = process.env.afknoitems;
              if (webhookUrl) {
                await axios.post(webhookUrl, {
                  content: `⚠️ Bot ${botNumber} settings failed after 5 retries: ${failed} — still ON. Bot will continue to /afk but settings not saved to DB.`
                });
                console.log(chalk.yellow(`[Bot ${botNumber}] Settings failure notification sent to webhook`));
              }
            } catch (whErr) {
              console.error(chalk.red(`[Bot ${botNumber}] Failed to send settings webhook: ${whErr.message}`));
            }
          }
          
          // Close GUI
          await sleep(1000);
          client.queue('container_close', { window_id: winId, server: false });
          
        } catch (err) {
          console.error(chalk.red(`[Bot ${botNumber}] Settings GUI click error: ${err.message}`));
        }
        
        // Clear workflow flag so /afk can proceed
        botState.performingSettingsWorkflow = false;
        
        // Resolve the promise so checkAndSetBandwidthSettings() continues
        if (botState.settingsResolve) {
          botState.settingsResolve('done');
          botState.settingsResolve = null;
        }
      }

      // Handle sell GUI
      if (botState.awaitingSellGui && packet.window_id === 'first') {
        console.log(chalk.cyan(withPing(botState, `[Bot ${botNumber}] [ReadyWorkflow] Sell GUI opened (window=${packet.window_id})`)));
        const playerInventory = botState.getCachedInventory('inventory');
        if (playerInventory && playerInventory.length > 0) {
          botState.putAllInventoryIntoSellGui(client, packet.window_id, playerInventory);
        } else {
          console.log(chalk.yellow(`[Bot ${botNumber}] [ReadyWorkflow] No cached player inventory found`));
        }
      }
    });

    client.once('connect', async () => {
      // Only check public IP if DEBUG_IP=true (saves HTTP calls in production)
      if (DEBUG_IP) {
        await checkCurrentIP(botNumber);
      }
    });

  } catch (error) {
    connectingBots.delete(botNumber); // Clean up connecting tracker on error
    console.error(chalk.red(`[Bot ${botNumber}] Error while starting the bot:`), error);
    
    // Check for fatal errors that indicate permanently broken account
    const errMsg = error.message || '';
    if (errMsg.includes('Failed to obtain profile data') || 
        errMsg.includes('does the account own minecraft') ||
        errMsg.includes('service abuse mode') ||
        errMsg.includes('invalid_grant') ||
        errMsg.includes('Unauthorized') ||
        errMsg.includes('2148916222')) {
      console.error(chalk.red(`[Bot ${botNumber}] FATAL: Account is permanently broken`));
      console.error(chalk.red(`[Bot ${botNumber}] Marking as faulty - will not retry`));
      addFaultyBot(botNumber);
      return; // Don't schedule restart for faulty bots
    }
    
    botState.scheduleRestart(`boot-error: ${error.message}`);
  }
}

// ---- Main pool manager ----
async function main() {
  // Wait for DNS resolution before starting bots (jsp-raknet needs resolved IP)
  await dnsResolvedPromise;
  if (!resolvedServerIP) {
    console.error(chalk.red('[FATAL] Failed to resolve server IP - cannot start bots'));
    process.exit(1);
  }
  
  // Load faulty bots database before starting
  loadFaultyBots();

  // Load persistent bot balance cache so we can /pay offline bots immediately
  // when a rich bot logs in.
  await loadBotBalanceCache();
  await loadPaySeedSet();
  await loadRtpStateCache();
  
  // Only start webhook batcher if chat webhooks are enabled
  if (ENABLE_CHAT_WEBHOOK) {
    webhookBatcher.start();
  }
  
  // Use gradient only if enabled
  if (ENABLE_GRADIENT && gradient) {
    console.log(gradient.vice.multiline(`Starting Bedrock AFK pool with bots ${START_BOT}-${END_BOT}...`));
  } else {
    console.log(chalk.cyan(`Starting Bedrock AFK pool with bots ${START_BOT}-${END_BOT}...`));
  }
  console.log(chalk.cyan(`Total bots in this instance: ${TOTAL_BOTS}`));
  console.log(chalk.cyan(`Connection: ${USE_PROXY ? 'SOCKS5 via localhost UDP proxy' : 'Direct (no SOCKS5)'}`));
  console.log(chalk.cyan(`Start delay: ${START_DELAY_MS / 1000} seconds between bots`));
  console.log(chalk.cyan(`Restart delay: ${RESTART_DELAY_MS / 1000} seconds for disconnected bots`));
  console.log(chalk.cyan(`AFK Configuration:`));
  console.log(chalk.cyan(`- Each bot uses random AFK time: /afk 21-50`));
  console.log(chalk.cyan(`- Time is randomized on each connection`));
  console.log(chalk.cyan(`- Protocol: Bedrock 1.26 (1.26.0)`));
  console.log(chalk.cyan(`- Anti-detection: AI chat (${ENABLE_AI_CHAT}) + Human sim (micro-move) + player_auth_input @20TPS`));
  console.log(chalk.cyan(`- Client brand spoofing: ${DEVICE_PROFILES.length} device profiles × ${LANGUAGE_CODES.length} languages`));
  console.log(chalk.cyan(`- Shard gate: next ${SHARD_GATE_BATCH_SIZE} bots start when any gate bot reaches ${SHARD_GATE_MIN}-${SHARD_GATE_MAX} shards (no timeout)`));
  console.log(chalk.cyan(`- Auto-loot: first-time bots → TPA home setup on AFK entry | home-set bots → trigger at ${LOOT_SHARD_MINIMUM} shards | TPA target: ${AUTO_TPA_TARGET || '(none)'} | concurrency: ${LOOT_CONCURRENCY} | /home 1 loot max: ${LOOT_HOME_LOOT_MAX}`));
  console.log(chalk.cyan(`- AFK throttle: player_auth_input ${AFK_AUTH_INPUT_TPS} TPS in stable AFK (skip 1/${AFK_AUTH_INPUT_SKIP_MODULO}, full 20 TPS during workflows) | batchingInterval ${AFK_BATCHING_INTERVAL}ms`));
  if (STATS_GRIND_ENABLED) {
    console.log(chalk.cyan(`- Stats grind: enabled | night window ${GRIND_NIGHT_START}:00-${GRIND_NIGHT_END}:00 (${getCurrentGrindMode()}) | deaths target ${GRIND_DEATHS_MIN}-${GRIND_DEATHS_MAX} | block radius ${GRIND_BLOCK_RADIUS} (whitelist=${GRIND_BLOCK_WHITELIST.length})`));
  }
  if (PAY_REDISTRIBUTE_ENABLED) {
    console.log(chalk.cyan(`- Pay redistribute: threshold ${formatMoneyValue(PAY_BALANCE_THRESHOLD)} | retain ${formatMoneyValue(PAY_RETAIN_AMOUNT)} | tick ${PAY_TICK_MS}ms | cascade ${PAY_CASCADE_DELAY_MS}ms | max ${PAY_MAX_PER_TICK}/tick`));
  }
  if (DEBUG_TPA_MODE) {
    console.log(chalk.magenta(`⚙ DEBUG TPA MODE ENABLED - All bots will TPA to: ${DEBUG_TPA_USERNAME || '(not set)'} | DEBUG_TOTEM=${DEBUG_TOTEM} DEBUG_BREAK=${DEBUG_BREAK} DEBUG_PLACE=${DEBUG_PLACE}`));
  }

  // Build bot queue: skip faulty/no-cache bots, queue valid ones for shard-gated startup
  for (let i = START_BOT; i <= END_BOT; i++) {
    const shouldSkip = faultyBots.has(i) || !hasMsaCache(i);
    if (shouldSkip) {
      // Count skipped bots (createBot handles the skip internally)
      try { createBot(i); } catch (_) {}
    } else {
      initBotQueue.push(i);
    }
  }

  // Shard gate startup: start first batch, then gate remaining bots on shard threshold
  if (initBotQueue.length > 0) {
    shardGateActive = true;
    allBotsInitialized = false;
    shardGateRetries = 0;
    console.log(chalk.cyan(`[ShardGate] ${initBotQueue.length} valid bots queued — gate threshold ${SHARD_GATE_MIN}-${SHARD_GATE_MAX} shards, batch size ${SHARD_GATE_BATCH_SIZE}`));

    // Start first batch
    const firstBatch = [];
    for (let i = 0; i < SHARD_GATE_BATCH_SIZE && initBotQueue.length > 0; i++) {
      firstBatch.push(initBotQueue.shift());
    }
    shardGateCurrentThreshold = randomGateThreshold();
    shardGateRetries = 0;
    const botList = firstBatch.join(' & ');
    console.log(chalk.cyan(`[ShardGate] Starting first batch [${botList}] — threshold: ${shardGateCurrentThreshold} shards`));
    let firstCumulativeDelay = 0;
    firstBatch.forEach((botNum, idx) => {
      shardGateBotNumbers.add(botNum);
      if (idx > 0) firstCumulativeDelay += Math.floor(Math.random() * 6001) + 4000; // 4-10s
      const delay = firstCumulativeDelay;
      setTimeout(() => {
        try { createBot(botNum); } catch (err) {
          console.error(chalk.red(`[ShardGate] Failed to start bot ${botNum}: ${err.message}`));
        }
      }, delay);
    });
  } else {
    shardGateActive = false;
    allBotsInitialized = true;
    processRestartQueue();
  }

  // CRASH PREVENTION: Intercept ALL exit mechanisms
  // Process can ONLY be killed via external commands (pm2 stop, pkill)
  
  // Override process.exit() to prevent self-termination
  const originalExit = process.exit;

  const globalShutdown = async (reason) => {
    console.log(chalk.yellow(`[Pool] Shutting down all bots (${reason})...`));
    
    // Clear restart queue
    restartQueue.length = 0;
    isProcessingQueue = false;
    
    for (const [botNumber, botState] of botInstances) {
      await botState.gracefulShutdown(reason);
    }
    // Note: process.exit() is overridden, so this will only work for SIGTERM from PM2
    setTimeout(() => {
      originalExit(0); // Use original exit function for PM2 shutdown
    }, 5000);
  };
  process.exit = function(code) {
    console.error(chalk.red(`[Crash Prevention] Blocked process.exit(${code}) - process cannot self-terminate`));
    console.error(chalk.yellow(`[Crash Prevention] Use 'pm2 stop afker' or 'pkill -f src/index.js' to stop this process`));
    // Don't actually exit
  };
  
  // Intercept SIGTERM (pm2 stop) - allow this one
  process.on('SIGTERM', () => {
    console.log(chalk.yellow('[Shutdown] SIGTERM from PM2 - shutting down gracefully'));
    globalShutdown('SIGTERM');
  });
  
  // Catch all uncaught exceptions and keep running
  process.on('uncaughtException', async (e) => {
    console.error(chalk.red('[Crash Prevention] Uncaught exception caught:'), e);
    console.error(chalk.yellow('[Crash Prevention] Process continues running despite error'));
    
    // Connection timeout errors are handled by each bot's own error/close event handlers.
    // Do NOT mass-restart bots here - that causes duplicate queue entries and queue bloat.
    if (e.message && (e.message.includes('Connect timed out') || e.message.includes('Server closed connection'))) {
      console.log(chalk.yellow(`[Crash Prevention] Connection error detected - individual bot handlers will manage restart`));
      // Clean up connectingBots set for the affected bot(s) so they aren't stuck
      if (connectingBots.size > 0) {
        console.log(chalk.yellow(`[Crash Prevention] ${connectingBots.size} bot(s) in connecting state`));
      }
    }
  });
  
  // Catch all unhandled promise rejections
  process.on('unhandledRejection', (reason, promise) => {
    console.error(chalk.red('[Crash Prevention] Unhandled rejection:'), promise, 'reason:', reason);
    console.error(chalk.yellow('[Crash Prevention] Process continues running despite rejection'));
    // Don't exit, just log
  });
  
  // All monitoring is gated behind ENABLE_MONITOR flag
  // Set ENABLE_MONITOR=false in production for maximum CPU savings
  if (ENABLE_MONITOR) {
    let isHibernating = false;
    
    // Memory monitoring - uses O(1) counters instead of Array.filter()
    setInterval(() => {
      const queueLength = restartQueue.length;
      
      // Use global counters (O(1)) instead of Array.from().filter() (O(n))
      const shouldHibernate = allBotsInitialized && afkBotCount === activeBotCount && queueLength === 0;
      
      if (shouldHibernate && !isHibernating) {
        isHibernating = true;
        console.log(chalk.green(`[Hibernate] ${activeBotCount} bots stable`));
      } else if (!shouldHibernate && isHibernating) {
        isHibernating = false;
      }
      
      if (!isHibernating && LOG_LEVEL !== 'error') {
        console.log(chalk.blue(`[Pool] Active: ${activeBotCount}/${TOTAL_BOTS}, AFK: ${afkBotCount}, Queue: ${queueLength}`));
      }
    }, 120000);
    
    // Hibernate status (every 5 minutes)
    setInterval(() => {
      if (isHibernating) {
        const memUsage = process.memoryUsage();
        console.log(chalk.gray(`[Hibernate] ${activeBotCount} bots | Heap: ${(memUsage.heapUsed / 1024 / 1024).toFixed(0)}MB`));
      }
    }, 300000);
    
    // Memory warning check
    setInterval(() => {
      const memUsage = process.memoryUsage();
      if (memUsage.heapUsed > 500 * 1024 * 1024) {
        console.warn(chalk.red(`[Memory] High: ${(memUsage.heapUsed / 1024 / 1024).toFixed(0)}MB`));
      }
    }, 60000);
  }
}

main();
