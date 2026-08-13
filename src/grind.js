// d1-stats-grind.js — Stats grinding workflow helpers for d1.js
//
// Public API:
//   attachWorldTracker(botState, client, opts)
//   runGrindCycle(botState, client, opts)  -- top-level orchestrator
//
// We deliberately avoid parsing `level_chunk` (which would require a version-
// specific block palette). Instead we keep a sparse Map of blocks learned from
// `update_block` / `update_block_synced` packets, and we issue best-effort
// break/place attempts in a small radius around the bot. The server validates
// each attempt — successful ones are counted toward the bot's stats.

const chalk = require('chalk');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const AIR_NAMES = new Set(['minecraft:air', 'air', 'minecraft:cave_air', 'cave_air', 'minecraft:void_air', 'void_air']);
const UNBREAKABLE_NAMES = new Set(['minecraft:bedrock', 'bedrock', 'minecraft:barrier', 'barrier']);

// Pickaxe identification — match by item identifier substring since network_id
// varies between Bedrock versions. Tier ranking (higher = stronger, faster
// break): netherite=6, diamond=5, iron=4, stone=3, golden=2, wooden=1.
const PICKAXE_TIERS = [
  { match: 'netherite_pickaxe', tier: 6 },
  { match: 'diamond_pickaxe',   tier: 5 },
  { match: 'iron_pickaxe',      tier: 4 },
  { match: 'stone_pickaxe',     tier: 3 },
  { match: 'golden_pickaxe',    tier: 2 },
  { match: 'gold_pickaxe',      tier: 2 },
  { match: 'wooden_pickaxe',    tier: 1 },
  { match: 'wood_pickaxe',      tier: 1 },
];

function identifyPickaxe(item) {
  if (!item) return null;
  const name = String(item.name || item.identifier || '').toLowerCase().replace(/^minecraft:/, '');
  for (const p of PICKAXE_TIERS) {
    if (name.includes(p.match)) return { name, tier: p.tier };
  }
  // Fallback: DonutSMP / Geyser-mapped items often arrive with an empty
  // `name` field — the real item type only lives inside the NBT display
  // name (e.g. "Diamond Pickaxe"). Extract any string values from NBT and
  // match against the tier table.
  try {
    const lines = [];
    const NBT_TYPES = new Set(['byte','short','int','long','float','double','string','compound','list','byteArray','intArray','longArray','end']);
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      if (typeof node !== 'object') return;
      if (typeof node.type === 'string' && 'value' in node) {
        if (node.type === 'string' && typeof node.value === 'string' && !NBT_TYPES.has(node.value)) {
          lines.push(node.value.toLowerCase());
        } else if (typeof node.value === 'object') walk(node.value);
        return;
      }
      for (const v of Object.values(node)) walk(v);
    };
    walk(item.extra?.nbt ?? item.nbt ?? null);
    const text = lines.join(' ');
    for (const p of PICKAXE_TIERS) {
      if (text.includes(p.match.replace('_', ' '))) {
        return { name: p.match, tier: p.tier };
      }
    }
  } catch (_) {}
  return null;
}

// Scan the bot's main inventory for the strongest pickaxe. Returns
// { slot, item, name, tier } or null.
function findPickaxeInInventory(botState) {
  if (!botState.inventoryCache) return null;
  const inv = botState.inventoryCache.get('inventory');
  if (!Array.isArray(inv)) return null;
  let best = null;
  for (let i = 0; i < inv.length; i++) {
    const it = inv[i];
    if (!it) continue;
    const count = it.count ?? it.stack_size ?? 0;
    if (!count) continue;
    const id = identifyPickaxe(it);
    if (!id) continue;
    if (!best || id.tier > best.tier) {
      best = { slot: i, item: it, name: id.name, tier: id.tier };
    }
  }
  if (best) return best;
  // Fallback: on DonutSMP / Geyser, raw inventory items have an empty
  // `name` field and no NBT display name — only the bedrock network_id is
  // available. We seed a few well-known pickaxe nids (349 = diamond_pickaxe
  // both in vanilla Bedrock and confirmed on DonutSMP via /ah listings) and
  // additionally accept any nid learned at runtime from the AH listing,
  // stashed on botState.knownPickaxeNids.
  const DEFAULT_PICKAXE_NIDS = new Set([
    270, // wooden_pickaxe
    274, // stone_pickaxe
    257, // iron_pickaxe
    285, // golden_pickaxe
    349, // diamond_pickaxe (Bedrock)
    -569, -570, -571, // netherite pickaxe variants seen on Geyser
  ]);
  const learned = botState.knownPickaxeNids;
  const allNids = new Set(DEFAULT_PICKAXE_NIDS);
  if (learned) for (const n of learned) allNids.add(n);
  for (let i = 0; i < inv.length; i++) {
    const it = inv[i];
    if (!it || !it.network_id || !it.stack_id) continue;
    if (!allNids.has(it.network_id)) continue;
    const count = it.count ?? it.stack_size ?? 0;
    if (!count) continue;
    return { slot: i, item: it, name: `nid:${it.network_id} (pickaxe)`, tier: 4 };
  }
  return null;
}

function key(x, y, z) { return `${x},${y},${z}`; }

function unkey(k) {
  const [x, y, z] = k.split(',').map(Number);
  return { x, y, z };
}

function manhattan(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
}

// Extract a block name from update_block packet (varies across bedrock-protocol
// versions — try a few common shapes, fall back to runtime_id string).
function extractBlockName(packet) {
  if (!packet) return null;
  if (typeof packet.block === 'object' && packet.block) {
    if (packet.block.name) return String(packet.block.name);
    if (packet.block.identifier) return String(packet.block.identifier);
    if (packet.block.state && packet.block.state.name) return String(packet.block.state.name);
  }
  if (packet.block_runtime_id !== undefined) return 'rid:' + packet.block_runtime_id;
  if (packet.runtime_id !== undefined) return 'rid:' + packet.runtime_id;
  return null;
}

function normalizeName(name) {
  if (!name) return null;
  return String(name).replace(/^minecraft:/, '').toLowerCase();
}

// ---- World tracker (light) ----
function attachWorldTracker(botState, client, opts = {}) {
  const radius = opts.radius || 4;
  const debug = opts.debug || botState._debugGrind;
  const world = botState.world; // Map<'x,y,z', { name, runtimeId, lastSeen }>
  if (!world) return;

  let ingestCount = 0;

  const ingest = (pos, name, runtimeId, source) => {
    if (!pos) return;
    // Constrain memory: only store within (radius+4) of bot
    if (botState.pos) {
      const d = manhattan(pos, botState.pos);
      if (d > radius + 4) return;
    }
    const k = key(pos.x, pos.y, pos.z);
    const prev = world.get(k);
    world.set(k, {
      name: normalizeName(name),
      runtimeId: runtimeId,
      lastSeen: Date.now(),
    });
    ingestCount++;
    if (debug && (!prev || prev.name !== normalizeName(name))) {
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] [world] ${source} (${pos.x},${pos.y},${pos.z}) -> ${name || 'rid:'+runtimeId}`));
    }
  };

  const onUpdateBlock = (packet) => {
    if (!packet || !packet.position) return;
    const name = extractBlockName(packet);
    const rid = packet.block_runtime_id ?? packet.runtime_id;
    const layer = packet.layer;
    const flags = packet.flags;
    if (debug) {
      const pos = packet.position;
      const flagsStr = (flags && typeof flags === 'object')
        ? Object.entries(flags).filter(([_,v])=>v).map(([k])=>k).join('|')
        : String(flags);
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] [update_block] (${pos.x},${pos.y},${pos.z}) rid=${rid} layer=${layer} flags=${flagsStr}`));
    }
    // Only ingest layer 0 (main block) into the world map — layer 1 is
    // waterlogging/secondary state and shouldn't be treated as "this is the block here".
    if (layer === undefined || layer === 0) {
      ingest(packet.position, name, rid, 'update_block');
      // If this update_block matches the block we're currently breaking AND
      // the rid changed from what was there at break-start, the break
      // succeeded. Flag it so the break loop can exit immediately instead
      // of grinding all 30s of the hard deadline.
      const target = botState._currentBreakTarget;
      if (target && target.x === packet.position.x && target.y === packet.position.y && target.z === packet.position.z) {
        const before = botState._currentBreakRidBefore;
        // Three ways an update_block at the break target confirms success:
        //   1. Transition: rid changed from a known previous value (normal
        //      multi-tick break — netherrack, stone, etc).
        //   2. Name-is-air: incoming block name resolves to air. This is the
        //      ONLY way to confirm 1-hit instabreak blocks (flowers, grass,
        //      torches, etc) — the server skips block_break_speed entirely
        //      and just sends an update_block→air, sometimes without a
        //      particle_destroy. Safe because the chunk-load false-positive
        //      we used to guard against (rid=netherrack arriving for a fresh
        //      target with before=null) is NOT an air name.
        //   3. Rid-is-air: rid matches the learned _airRid. Same reasoning
        //      as #2 — only fires on actual air transitions.
        const nameIsAir = name && (AIR_NAMES.has(name) || AIR_NAMES.has('minecraft:' + name));
        const ridIsAir = rid != null && botState._airRid != null && rid === botState._airRid;
        const transitioned = before != null && rid != null && rid !== before;
        if (transitioned || nameIsAir || ridIsAir) {
          botState._currentBreakBroken = true;
        }
      }
    }
  };

  client.on('update_block', onUpdateBlock);
  client.on('update_block_synced', onUpdateBlock);

  // particle_destroy fires whenever the server destroys a block (any player or bot).
  // The packet's `data` field carries the destroyed block's runtime ID. The
  // FOLLOWING update_block at the same floored position tells us the rid the block
  // becomes (typically air). Learning these lets us identify "is this block air?"
  // even when we can't decode block names from the runtime ID.
  let pendingDestroyAt = null;
  if (!botState._punchCountByKey) botState._punchCountByKey = new Map();
  client.on('level_event', (packet) => {
    if (!packet) return;
    if (packet.event === 'particle_destroy' || packet.event === 'particle_destroy_block_no_sound') {
      const p = packet.position;
      if (!p) return;
      const floored = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
      pendingDestroyAt = { pos: floored, destroyedRid: packet.data, at: Date.now() };
      if (debug) {
        console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] [particle_destroy] @(${floored.x},${floored.y},${floored.z}) destroyedRid=${packet.data}`));
      }
      // particle_destroy at the exact current break target = server confirms
      // the block was destroyed. This is the most reliable success signal —
      // the update_block path only works if we knew ridBefore, but on fresh
      // chunks after /rtp the world map is empty (ridBefore=null) so every
      // successful break was being mis-logged as FAILED. Also learn airRid
      // from the destroyed rid (netherrack destroys → air; the destroyed rid
      // IS the block we just removed, so it CANNOT be air — we use the
      // update_block follow-up to learn air below).
      const t = botState._currentBreakTarget;
      if (t && t.x === floored.x && t.y === floored.y && t.z === floored.z) {
        botState._currentBreakBroken = true;
        // Remember what we just destroyed; the update_block follow-up will
        // tell us what rid replaces it (= air).
        botState._lastDestroyedRid = packet.data;
      }
    } else if (packet.event === 'particle_punch_block_up' || packet.event === 'particle_punch_block_down'
            || packet.event === 'particle_punch_block_north' || packet.event === 'particle_punch_block_south'
            || packet.event === 'particle_punch_block_east'  || packet.event === 'particle_punch_block_west') {
      // Server is acknowledging our crack_break hit. Increment a per-block counter so the
      // break loop's no-progress watchdog can detect "server is at least registering our hits".
      // Also stash the rid (packet.data) — used by the rid-whitelist filter to recognise the
      // material being punched even when the world map doesn't have a cached entry yet.
      const p = packet.position;
      if (!p) return;
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      botState._punchCountByKey.set(k, (botState._punchCountByKey.get(k) || 0) + 1);
      if (!botState._punchRidByKey) botState._punchRidByKey = new Map();
      if (packet.data != null) botState._punchRidByKey.set(k, packet.data);
    }
  });

  // Hook update_block to learn the air rid from the pair (particle_destroy, update_block).
  const originalOnUpdateBlock = onUpdateBlock;
  client.removeListener('update_block', onUpdateBlock);
  client.removeListener('update_block_synced', onUpdateBlock);
  const learningOnUpdateBlock = (packet) => {
    originalOnUpdateBlock(packet);
    if (botState._airRid != null) return; // already learned
    if (!pendingDestroyAt || !packet || !packet.position) return;
    if ((packet.layer ?? 0) !== 0) return;
    const dt = Date.now() - pendingDestroyAt.at;
    if (dt > 1000) { pendingDestroyAt = null; return; }
    const p = packet.position;
    if (p.x === pendingDestroyAt.pos.x && p.y === pendingDestroyAt.pos.y && p.z === pendingDestroyAt.pos.z) {
      const rid = packet.block_runtime_id ?? packet.runtime_id;
      if (rid != null) {
        botState._airRid = rid;
        console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] Learned air rid = ${rid} (destroyed rid was ${pendingDestroyAt.destroyedRid})`));
      }
      pendingDestroyAt = null;
    }
  };
  client.on('update_block', learningOnUpdateBlock);
  client.on('update_block_synced', learningOnUpdateBlock);

  // Periodic stats so we know whether packets are arriving at all
  if (debug) {
    const statsTimer = setInterval(() => {
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] [world] ingested ${ingestCount} blocks, map size=${world.size}, bot pos=(${Math.floor(botState.pos?.x ?? 0)},${Math.floor(botState.pos?.y ?? 0)},${Math.floor(botState.pos?.z ?? 0)})`));
    }, 5000);
    if (!botState._grindTimers) botState._grindTimers = [];
    botState._grindTimers.push(statsTimer);
  }

  // update_subchunk_blocks contains an array of block updates
  client.on('update_subchunk_blocks', (packet) => {
    if (!packet) return;
    const blocks = packet.blocks || packet.standard_blocks || packet.layer0 || [];
    if (!Array.isArray(blocks)) return;
    for (const b of blocks) {
      if (!b || !b.position) continue;
      const name = extractBlockName(b);
      const rid = b.block_runtime_id ?? b.runtime_id;
      ingest(b.position, name, rid);
    }
  });

  // Periodic prune so the map doesn't grow unbounded
  const pruneTimer = setInterval(() => {
    if (!botState.pos || !world.size) return;
    let removed = 0;
    for (const k of world.keys()) {
      const p = unkey(k);
      if (manhattan(p, botState.pos) > radius + 2) {
        world.delete(k);
        removed++;
      }
    }
    if (removed > 0 && botState._debugGrind) {
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Pruned ${removed} blocks outside radius`));
    }
  }, 30_000);

  if (!botState._grindTimers) botState._grindTimers = [];
  botState._grindTimers.push(pruneTimer);
}

function clearWorldTracker(botState) {
  if (botState._grindTimers) {
    for (const t of botState._grindTimers) clearInterval(t);
    botState._grindTimers = [];
  }
  if (botState.world) botState.world.clear();
}

// ---- Packet sniffer ----
// Logs server-emitted packets relevant to block interactions so we can see
// exactly what packet sequence the server sends when ANOTHER player breaks
// a block nearby. Use this to reverse-engineer the correct request sequence.
// CRITICAL: this tracker is NOT debug logging — it's the data source the
// break-progress watchdog reads from. Without it, _currentBreakAccum never
// rises and the no-progress timer trips on every attempt. MUST be attached
// during bot init regardless of DEBUG_PACKET_SNIFF / DEBUG_TPA_MODE flags.
function attachBreakSpeedTracker(botState, client) {
  if (botState._breakSpeedTrackerAttached) return;
  botState._breakSpeedTrackerAttached = true;
  botState._breakSpeedSamples = botState._breakSpeedSamples || [];
  let totalSamples = 0;
  client.on('level_event', (packet) => {
    if (!packet || packet.event !== 'block_break_speed') return;
    botState._breakSpeedSamples.push({
      pos: packet.position,
      data: packet.data,
      at: Date.now(),
    });
    if (botState._breakSpeedSamples.length > 200) botState._breakSpeedSamples.shift();
    totalSamples++;
    // Diagnostic: log once after the first sample so we can confirm at runtime
    // that the tracker is wired up. If you DON'T see this line, the listener
    // never attached (or pm2 is running stale code).
    if (totalSamples === 1) {
      console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] ✓ break-speed tracker active (first sample data=${packet.data})`));
    }
  });
  console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] break-speed tracker attached`));
}

function attachPacketSniffer(botState, client) {
  const bn = botState.botNumber;
  const tag = (n) => chalk.cyan(`[Sniff] [Bot ${bn}] [${n}]`);

  // Ensure the break-speed tracker is wired up. Safe to call multiple times.
  attachBreakSpeedTracker(botState, client);

  client.on('level_event', (packet) => {
    if (!packet) return;
    const ev = packet.event;
    if (typeof ev === 'string' && (
      ev.startsWith('block_') || ev.startsWith('particle_punch_block') ||
      ev === 'particle_destroy_block_no_sound' || ev === 'particle_destroy'
    )) {
      const pos = packet.position || {};
      console.log(`${tag('level_event')} event=${ev} pos=(${pos.x},${pos.y},${pos.z}) data=${packet.data}`);
    }
  });

  client.on('mob_effect', (packet) => {
    if (!packet) return;
    const ourEid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : null;
    const eid = packet.runtime_entity_id != null ? String(packet.runtime_entity_id) : null;
    if (ourEid && eid && eid !== ourEid) return; // skip other entities
    console.log(`${tag('mob_effect')} eventId=${packet.event_id} effect=${packet.effect_id} amplifier=${packet.amplifier} duration=${packet.duration} particles=${packet.particles}`);
  });

  client.on('update_attributes', (packet) => {
    if (!packet) return;
    const ourEid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : null;
    const eid = packet.runtime_entity_id != null ? String(packet.runtime_entity_id) : null;
    if (ourEid && eid && eid !== ourEid) return;
    if (!Array.isArray(packet.attributes)) return;
    for (const a of packet.attributes) {
      // Only log mining-relevant ones, otherwise it's spammy.
      const name = String(a.name || '');
      if (name.includes('mining') || name.includes('break') || name.includes('movement') || name.includes('health') || name === 'minecraft:player.exhaustion') {
        console.log(`${tag('attribute')} ${name} value=${a.value} min=${a.min} max=${a.max} default=${a.default}`);
      }
    }
  });

  client.on('animate', (packet) => {
    if (!packet) return;
    // Filter to our own bot's swings (we send these) vs other entities (interesting)
    const ourEid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : null;
    const eid = packet.runtime_entity_id != null ? String(packet.runtime_entity_id) : null;
    if (ourEid && eid && eid === ourEid) return;
    console.log(`${tag('animate')} action=${packet.action_id} eid=${eid}`);
  });

  client.on('block_event', (packet) => {
    if (!packet) return;
    const pos = packet.position || {};
    console.log(`${tag('block_event')} pos=(${pos.x},${pos.y},${pos.z}) type=${packet.type} data=${packet.data}`);
  });

  client.on('inventory_transaction', (packet) => {
    if (!packet) return;
    try {
      const t = packet.transaction || {};
      console.log(`${tag('inventory_transaction')} type=${t.transaction_type} data=${JSON.stringify(t.transaction_data || {}).slice(0, 300)}`);
    } catch (_) {}
  });

  client.on('entity_event', (packet) => {
    if (!packet) return;
    const ourEid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : null;
    const eid = packet.runtime_entity_id != null ? String(packet.runtime_entity_id) : null;
    if (ourEid && eid && eid === ourEid) return;
    console.log(`${tag('entity_event')} eid=${eid} event=${packet.event_id} data=${packet.data}`);
  });

  client.on('player_action', (packet) => {
    if (!packet) return;
    const ourEid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : null;
    const eid = packet.runtime_entity_id != null ? String(packet.runtime_entity_id) : null;
    const isUs = ourEid && eid && eid === ourEid;
    if (isUs) return; // skip our own outbound echoes
    const pos = packet.position || {};
    console.log(`${tag('player_action')} action=${packet.action} eid=${eid} pos=(${pos.x},${pos.y},${pos.z}) face=${packet.face}`);
  });

  console.log(chalk.cyan(`[Sniff] [Bot ${bn}] Packet sniffer attached — break a block nearby to capture the server's break-success packet sequence`));
}

// ---- Break helpers ----

// Aim the bot's view at the centre of a block. The d1.js player_auth_input
// template reads botState.rot every tick, so mutating it here is enough to
// make the next outgoing packet show the bot facing the block.
function lookAt(botState, target) {
  if (!botState.pos || !botState.rot) return;
  // Bedrock's pos.y is already the eye position (head, not feet).
  const dx = (target.x + 0.5) - botState.pos.x;
  const dy = (target.y + 0.5) - botState.pos.y;
  const dz = (target.z + 0.5) - botState.pos.z;
  const dist = Math.sqrt(dx * dx + dz * dz);
  const yaw = -Math.atan2(dx, dz) * (180 / Math.PI);
  const pitch = -Math.atan2(dy, dist) * (180 / Math.PI);
  botState.rot.yaw = yaw;
  botState.rot.headYaw = yaw;
  botState.rot.pitch = pitch;
}

// Bedrock requires an arm swing animation alongside breaks — without it the
// server validator on Geyser/Floodgate refuses to advance break progress.
function sendSwingArm(client, eid) {
  try {
    client.queue('animate', {
      action_id: 'swing_arm',
      runtime_entity_id: eid,
      data: 0,
      has_swing_source: false,
    });
  } catch (_) {}
}

// Determine the face that the bot is approaching the block from. For the
// canonical "looking down at terrain" case this is the top face (1). Picking
// the closest face improves break acceptance on the server.
function pickFace(botState, target) {
  if (!botState.pos) return 1;
  // pos.y is eye position in Bedrock — no extra offset needed.
  const dx = (target.x + 0.5) - botState.pos.x;
  const dy = (target.y + 0.5) - botState.pos.y;
  const dz = (target.z + 0.5) - botState.pos.z;
  const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
  if (ay >= ax && ay >= az) return dy < 0 ? 1 : 0; // top : bottom
  if (ax >= az) return dx < 0 ? 5 : 4; // east : west
  return dz < 0 ? 3 : 2; // south : north
}

// ---- Modern (1.21+) break action API ----
// Bedrock 1.21+ tunneled the break flow through player_auth_input.block_action
// instead of the standalone player_action packet. d1.js drains this queue
// each tick and attaches it to the outgoing auth-input packet.
function queueBlockAction(botState, action, pos, face = 1) {
  if (!botState._pendingBlockActions) botState._pendingBlockActions = [];
  botState._pendingBlockActions.push({
    action,
    position: { x: pos.x | 0, y: pos.y | 0, z: pos.z | 0 },
    face: face | 0,
  });
}

function sendStartBreak(client, eid, pos, face = 1, botState = null) {
  if (botState) queueBlockAction(botState, 'start_break', pos, face);
  try {
    client.queue('player_action', {
      runtime_entity_id: eid,
      action: 'start_break',
      position: { x: pos.x, y: pos.y, z: pos.z },
      result_position: { x: pos.x, y: pos.y, z: pos.z },
      face,
    });
  } catch (_) {}
}

function sendCrackBreak(client, eid, pos, face = 1, botState = null) {
  if (botState) queueBlockAction(botState, 'crack_break', pos, face);
  try {
    client.queue('player_action', {
      runtime_entity_id: eid,
      action: 'crack_break',
      position: { x: pos.x, y: pos.y, z: pos.z },
      result_position: { x: pos.x, y: pos.y, z: pos.z },
      face,
    });
  } catch (_) {}
}

// IMPORTANT: stop_break is NOT a valid action inside player_auth_input.block_action
// (the switch in protocol.json only defines payloads for start/abort/crack/predict/continue).
// Sending it via auth_input corrupts the packet stream and causes the server to drop ALL
// our block actions silently. Only send via the legacy player_action packet.
function sendStopBreak(client, eid, pos, face = 1, _botState = null) {
  try {
    client.queue('player_action', {
      runtime_entity_id: eid,
      action: 'stop_break',
      position: { x: pos.x, y: pos.y, z: pos.z },
      result_position: { x: pos.x, y: pos.y, z: pos.z },
      face,
    });
  } catch (_) {}
}

function sendPredictBreak(client, eid, pos, face = 1, botState = null) {
  if (botState) queueBlockAction(botState, 'predict_break', pos, face);
  try {
    client.queue('player_action', {
      runtime_entity_id: eid,
      action: 'predict_break',
      position: { x: pos.x, y: pos.y, z: pos.z },
      result_position: { x: pos.x, y: pos.y, z: pos.z },
      face,
    });
  } catch (_) {}
}

// Modern Bedrock break completion. After predict_break, real clients send
// an inventory_transaction(item_use, break_block) with full reach context.
// This is what Geyser/Floodgate validates against — auth_input alone is not
// enough. The packet carries player_pos so the server's reach check uses
// EXACTLY the position we claim to be at (avoiding any auth_input desync).
function sendBreakTransaction(client, botState, pos, face, opts = {}) {
  const eid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : '0';
  const blockRid = opts.blockRuntimeId ?? 0;
  // Bedrock's player position is already the eye position (head, not feet).
  // No further offset needed.
  const playerPos = {
    x: botState.pos?.x ?? 0,
    y: botState.pos?.y ?? 0,
    z: botState.pos?.z ?? 0,
  };
  // Click position is a FRACTIONAL OFFSET within the clicked block (0..1
  // on each axis), NOT absolute world coords. Geyser does blockPos+clickPos
  // and rejects anything beyond 1.0 from block center.
  const clickPos = { x: 0.5, y: 0.5, z: 0.5 };
  switch (face) {
    case 0: clickPos.y = 0.0; break;
    case 1: clickPos.y = 1.0; break;
    case 2: clickPos.z = 0.0; break;
    case 3: clickPos.z = 1.0; break;
    case 4: clickPos.x = 0.0; break;
    case 5: clickPos.x = 1.0; break;
  }
  // Determine held item. Default: empty hand (slot 0 if no inventory).
  const heldItem = opts.heldItem || {
    network_id: 0, // air / empty
    count: 0,
    metadata: 0,
    has_stack_id: 0,
    block_runtime_id: 0,
    extra: { has_nbt: 0, can_place_on: [], can_destroy: [] },
  };
  const hotbarSlot = opts.hotbarSlot ?? 0;
  try {
    client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0, legacy_transactions: undefined },
        transaction_type: 'item_use',
        actions: [],
        transaction_data: {
          action_type: 'break_block',
          trigger_type: 'player_input',
          block_position: { x: pos.x, y: pos.y, z: pos.z },
          face: face | 0,
          hotbar_slot: hotbarSlot | 0,
          held_item: heldItem,
          player_pos: playerPos,
          click_pos: clickPos,
          block_runtime_id: blockRid,
          client_prediction: 'success',
          client_cooldown_state: 0,
        },
      },
    });
  } catch (e) {
    if (botState._debugGrind) {
      console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] inventory_transaction(break_block) FAILED: ${e.message}`));
    }
  }
}

function sendAbortBreak(client, eid, pos, face = 1, botState = null) {
  if (botState) queueBlockAction(botState, 'abort_break', pos, face);
  try {
    client.queue('player_action', {
      runtime_entity_id: eid,
      action: 'abort_break',
      position: { x: pos.x, y: pos.y, z: pos.z },
      result_position: { x: pos.x, y: pos.y, z: pos.z },
      face,
    });
  } catch (_) {}
}

// Switch the bot's held item slot via mob_equipment so a subsequent item_use
// transaction is interpreted with the correct held_item by the server.
function selectHotbarSlot(client, eid, slotIdx, item) {
  try {
    client.queue('mob_equipment', {
      runtime_entity_id: eid,
      item: {
        network_id: item.network_id,
        count: item.count ?? 1,
        metadata: item.metadata ?? 0,
        has_stack_id: 1,
        stack_id: item.stack_id,
        block_runtime_id: item.block_runtime_id ?? 0,
        extra: item.extra ?? { has_nbt: 0, can_place_on: [], can_destroy: [] },
      },
      slot: slotIdx,
      selected_slot: slotIdx,
      window_id: 0,
    });
  } catch (_) {}
}

// Build candidate break positions, ordered by likelihood of being a solid block.
// First the 6 immediate neighbors (bot is standing on/inside them — almost always
// guaranteed to be solid because of physics), then the wider scan box.
function generateBreakCandidates(botState, radius) {
  const pos = botState.pos;
  if (!pos) return [];
  const cx = Math.floor(pos.x);
  const cz = Math.floor(pos.z);
  // Bedrock's player_auth_input.position is the EYE position. Eye is 1.62 above
  // feet. We add a small epsilon to absorb IEEE-754 imprecision: without it,
  // (38.62 - 1.62) becomes 36.99999... → floor=36 → floorY=35 (one BELOW
  // the actual floor block).
  const feetExactY = pos.y - 1.62 + 0.001;
  const feetY = Math.floor(feetExactY);   // floor block top is at this Y
  const floorY = feetY - 1;               // the block bot stands ON
  const headY = Math.floor(pos.y);        // head-level block (usually air)

  // TIER 1: ABOVE-BOT FIRST, then sideways, then floor, then down.
  // User preference: prioritise blocks above the bot's head (ceiling) before
  // mining down. Above-head blocks are common in cave/forest/mountain biomes
  // (logs, leaves, stone overhangs, vines) and let the bot make progress
  // without falling into pits. We then sweep cardinal sides at body level
  // before falling back to the classic strip-mine downward pattern.
  const ceilY = headY + 1;        // block directly above bot's head (ceiling)
  const ceilY2 = headY + 2;       // one block higher (for taller obstructions)
  const priority = [
    // Ceiling: directly above bot's head
    { x: cx,     y: ceilY,      z: cz     },
    { x: cx,     y: ceilY2,     z: cz     },
    // Cardinal neighbors at HEAD level (eye-line obstructions)
    { x: cx + 1, y: headY,      z: cz     },
    { x: cx - 1, y: headY,      z: cz     },
    { x: cx,     y: headY,      z: cz + 1 },
    { x: cx,     y: headY,      z: cz - 1 },
    // Cardinal neighbors at FEET level (waist-line obstructions)
    { x: cx + 1, y: feetY,      z: cz     },
    { x: cx - 1, y: feetY,      z: cz     },
    { x: cx,     y: feetY,      z: cz + 1 },
    { x: cx,     y: feetY,      z: cz - 1 },
    // 4 cardinal neighbors at floor level (almost always solid in cave terrain)
    { x: cx + 1, y: floorY,     z: cz     },
    { x: cx - 1, y: floorY,     z: cz     },
    { x: cx,     y: floorY,     z: cz + 1 },
    { x: cx,     y: floorY,     z: cz - 1 },
    // 4 diagonals at floor level
    { x: cx + 1, y: floorY,     z: cz + 1 },
    { x: cx + 1, y: floorY,     z: cz - 1 },
    { x: cx - 1, y: floorY,     z: cz + 1 },
    { x: cx - 1, y: floorY,     z: cz - 1 },
    // Floor directly under bot (last resort — mining this drops the bot)
    { x: cx,     y: floorY,     z: cz     },
    // Mine DOWN — Y-1 below floor (very last resort)
    { x: cx,     y: floorY - 1, z: cz     },
    { x: cx + 1, y: floorY - 1, z: cz     },
    { x: cx - 1, y: floorY - 1, z: cz     },
    { x: cx,     y: floorY - 1, z: cz + 1 },
    { x: cx,     y: floorY - 1, z: cz - 1 },
  ];

  // TIER 2: world map blocks we KNOW are solid (collected from update_block).
  // These positions had a verified non-air RID, so they're safe to try at any Y.
  const known = [];
  if (botState.world) {
    for (const [k, entry] of botState.world.entries()) {
      if (!entry || !entry.name) continue;
      if (AIR_NAMES.has(entry.name) || AIR_NAMES.has('minecraft:' + entry.name)) continue;
      const p = unkey(k);
      if (Math.abs(p.x - cx) > radius || Math.abs(p.y - feetY) > radius || Math.abs(p.z - cz) > radius) continue;
      known.push(p);
    }
  }

  // TIER 3: random wider box — BIASED upward to match user preference for
  // mining ceiling first. dy ranges from +3 (ceiling/canopy) down to 0 (floor
  // level). Higher Y comes first in the list so above-bot terrain is tried
  // before strip-mine-down candidates.
  const wide = [];
  for (let dy = 3; dy >= 0; dy--) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx === 0 && dz === 0 && dy === 0) continue;
        wide.push({ x: cx + dx, y: floorY + dy, z: cz + dz });
      }
    }
  }
  // Shuffle tier 3 only
  for (let i = wide.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [wide[i], wide[j]] = [wide[j], wide[i]];
  }

  // PLANT SWEEP — feetY and headY at a tight radius around the bot. This
  // is where flowers/grass/torches/1-hit decoration blocks live in
  // overworld biomes (plains/forest). We put this FIRST (before the
  // floor/down mining tiers) so the bot prioritises instabreak blocks
  // over multi-second grass-block breaks. With the update_block→air
  // confirmation fix these break in <100ms when a plant is present, and
  // the air-target blacklist culls empty positions after the first try
  // so we don't keep wasting noEchoLimit on them.
  const plantRadius = Math.min(radius, 2);
  const plants = [];
  for (const dy of [1, 2]) { // feetY, headY
    for (let dx = -plantRadius; dx <= plantRadius; dx++) {
      for (let dz = -plantRadius; dz <= plantRadius; dz++) {
        if (dx === 0 && dz === 0 && dy === 2) continue; // skip head-cell directly above bot (always air)
        plants.push({ x: cx + dx, y: floorY + dy, z: cz + dz });
      }
    }
  }
  // Sort plant positions closest-first so the bot sweeps in expanding
  // rings instead of randomly jumping around the body-level box. This
  // keeps the bot's rotation changes small between successive 1-hit
  // breaks (smoother visually + less anti-cheat suspicion).
  plants.sort((a, b) => {
    const da = (a.x - cx) ** 2 + (a.z - cz) ** 2 + (a.y - feetY) ** 2 * 0.5;
    const db = (b.x - cx) ** 2 + (b.z - cz) ** 2 + (b.y - feetY) ** 2 * 0.5;
    return da - db;
  });

  // Final order: PLANTS (instabreak) → priority floor → known world-map
  // blocks → random wide box. Plants are tried first so any visible
  // flower/grass-tuft/torch is broken before falling back to the slower
  // multi-second floor-block breaks.
  return [...plants, ...priority, ...known, ...wide];
}

function isWhitelistName(name, whitelistSet) {
  if (!whitelistSet || whitelistSet.size === 0) return true; // No filter -> try everything
  if (!name) return true; // Unknown -> attempt and see
  const norm = normalizeName(name);
  return whitelistSet.has(norm);
}

// ---- Block farm phase ----
// ============================================================================
// Auction-house pickaxe purchase
// ============================================================================
// Buys a diamond pickaxe from DonutSMP's /ah menu. Flow:
//   1. /ah diamond pickaxe  →  auction GUI opens
//   2. Click slot 47 (cauldron sort-toggle) until tooltip shows "Lowest Price" in green (§a)
//   3. Click slot 0 (first/cheapest pickaxe)
//   4. If a confirm-purchase window opens → click slot 15 (confirm)
//      If chat says "already bought" or window doesn't open → try slot 1, 2, …
//   5. Close menus, verify pickaxe appeared in inventory.
async function purchasePickaxeFromAuction(botState, client, opts = {}) {
  const { debug = false } = opts;
  const bn = botState.botNumber;

  // --- helpers (mirror runEndStonePlaceTest's GUI helpers) -------------------
  // Resolves as soon as a container-shape inventory_content arrives, then
  // waits `settleMs` more for follow-up refresh packets to capture the FINAL
  // state. If `minWaitMs` is set, we wait at least that long even if a GUI
  // arrived earlier (used to ride out Donut's multi-packet menu transitions).
  // Falls back to `timeoutMs` if nothing arrives at all.
  const waitForGui = (timeoutMs, minWaitMs = 0) => new Promise((resolve) => {
    let done = false;
    let latest = null;
    let firstArrivalAt = null;
    const settleMs = 400;
    const start = Date.now();
    let hardTimer = null;
    let settleTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      try { client.removeListener('inventory_content', onContent); } catch (_) {}
      if (hardTimer) clearTimeout(hardTimer);
      if (settleTimer) clearTimeout(settleTimer);
      resolve(latest);
    };
    const onContent = (packet) => {
      if (done || !packet) return;
      const wid = packet.window_id;
      if (wid === 'inventory' || wid === 'armor' || wid === 'offhand') return;
      const items = packet.input || packet.contents || [];
      if (items.length < 9) return;
      latest = { windowId: wid, items };
      if (firstArrivalAt === null) firstArrivalAt = Date.now();
      // Schedule (or re-schedule) the settle finish — each new packet pushes
      // the window forward by settleMs so back-to-back refreshes are all
      // captured before we resolve.
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        // Honor minWaitMs even if GUI arrived earlier.
        const remaining = (minWaitMs || 0) - (Date.now() - start);
        if (remaining > 0) {
          settleTimer = setTimeout(finish, remaining);
        } else {
          finish();
        }
      }, settleMs);
    };
    try { client.on('inventory_content', onContent); } catch (_) {}
    hardTimer = setTimeout(finish, Math.max(timeoutMs, minWaitMs));
  });

  // Click a GUI slot by `take` → `cursor`. The AH plugin consumes the click
  // immediately (server returns status=ok and opens the next window),
  // resetting the cursor on its own — so we DON'T send a follow-up `place`.
  // A second packet from an empty cursor always fails with status=error.
  let clickSeq = 0;
  const clickSlot = (slotIdx, items, label) => {
    const it = items[slotIdx];
    if (!it || !it.stack_id || !it.network_id) {
      if (debug) console.log(chalk.yellow(`[AH] [Bot ${bn}] Empty slot ${slotIdx} (${label})`));
      return false;
    }
    clickSeq++;
    const req = -8000 - clickSeq;
    try {
      client.queue('item_stack_request', {
        requests: [{
          request_id: req,
          actions: [{
            type_id: 'take',
            count: 1,
            source: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: slotIdx, stack_id: it.stack_id },
            destination: { slot_type: { container_id: 'cursor', dynamic_container_id: undefined }, slot: 0, stack_id: 0 },
          }],
          custom_names: [],
          cause: -1,
        }],
      });
    } catch (e) {
      console.log(chalk.red(`[AH] [Bot ${bn}] click slot ${slotIdx} (${label}) error: ${e.message}`));
      return false;
    }
    if (debug) console.log(chalk.gray(`[AH] [Bot ${bn}] clicked slot ${slotIdx} (${label}) via take→cursor req=${req}`));
    return true;
  };

  // Extract display text (name + lore) strings from an item's NBT.
  // Only pulls out `value` strings of `{type:'string', value:'…'}` nodes —
  // never the `type` field itself (which would leak NBT type tags like
  // "int", "string", "compound" into the output).
  const itemTextLines = (it) => {
    if (!it) return [];
    const out = [];
    const NBT_TYPE_TAGS = new Set(['byte','short','int','long','float','double','string','compound','list','byteArray','intArray','longArray','end']);
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      if (typeof node !== 'object') return;
      // If this is a typed NBT leaf {type:'string', value:'...'} → take only the value.
      if (typeof node.type === 'string' && 'value' in node) {
        if (node.type === 'string' && typeof node.value === 'string') {
          if (!NBT_TYPE_TAGS.has(node.value)) out.push(node.value);
        } else if (typeof node.value === 'object') {
          walk(node.value);
        }
        return;
      }
      // Plain object — recurse on every value (Object.values, not keys).
      for (const v of Object.values(node)) walk(v);
    };
    const extra = it.extra || it;
    if (extra.nbt) walk(extra.nbt);
    if (it.nbt) walk(it.nbt);
    return out;
  };

  // Bedrock enchantment ID → short name (matches Java enchantment IDs).
  const ENCH_NAMES = {
    0: 'Protection', 1: 'FireProt', 2: 'FeatherFalling', 3: 'BlastProt', 4: 'ProjectileProt',
    5: 'Thorns', 6: 'Respiration', 7: 'DepthStrider', 8: 'AquaAffinity',
    9: 'Sharpness', 10: 'Smite', 11: 'BaneOfArthropods', 12: 'Knockback', 13: 'FireAspect', 14: 'Looting',
    15: 'Unbreaking', 16: 'Efficiency', 17: 'Efficiency', 18: 'Fortune',
    19: 'Power', 20: 'Punch', 21: 'Flame', 22: 'Infinity',
    30: 'Mending', 31: 'CurseVanishing',
  };

  // Pull a concise human-readable summary of an item: display name, item type
  // (deduced from enchant pattern when name is empty), enchants, count.
  const describeItem = (it) => {
    if (!it) return '(empty)';
    const out = [];
    out.push(`nid=${it.network_id}`);
    out.push(`stack_id=${it.stack_id ?? '?'}`);
    out.push(`count=${it.count ?? 1}`);
    const id = (it.name || it.identifier || '').toString();
    if (id) out.push(`id="${id}"`);

    const lines = itemTextLines(it);
    const displayName = lines.find(l => l && !l.includes('•') && l.length < 80 && (l.includes('§') || /[A-Z]/.test(l)));
    if (displayName) out.push(`name="${displayName.replace(/§./g, '').trim()}"`);
    const lore = lines.filter(l => l !== displayName && /[a-zA-Z]/.test(l) && l.length < 80).slice(0, 3);
    if (lore.length) out.push(`lore=[${lore.map(l => `"${l.replace(/§./g, '').trim()}"`).join(', ')}]`);

    // Enchantments from raw NBT
    try {
      const walk = (node, parent) => {
        if (!node) return [];
        if (Array.isArray(node)) { const r = []; for (const x of node) r.push(...walk(x, parent)); return r; }
        if (typeof node === 'object') {
          if (node.name === 'ench') {
            const enchList = [];
            const inner = node.value?.value ?? node.value;
            if (Array.isArray(inner)) {
              for (const e of inner) {
                const eid = e?.id?.value ?? e?.id ?? null;
                const elvl = e?.lvl?.value ?? e?.lvl ?? null;
                if (eid != null) enchList.push(`${ENCH_NAMES[eid] || 'ench#' + eid}${elvl ? ` ${elvl}` : ''}`);
              }
            }
            return [`ench=[${enchList.join(', ')}]`];
          }
          const r = [];
          for (const k of Object.keys(node)) r.push(...walk(node[k], k));
          return r;
        }
        return [];
      };
      const enchInfo = walk(it.extra?.nbt ?? it.nbt ?? null, null);
      if (enchInfo.length) out.push(enchInfo[0]);
    } catch (_) {}

    return out.join(' | ');
  };

  const freshItems = (winId, fallback) => {
    const cached = botState.inventoryCache?.get(winId);
    return Array.isArray(cached) && cached.length ? cached : fallback;
  };

  // --- 1. Open /ah diamond pickaxe (with retry) -----------------------------
  // The /ah command can silently fail if the bot just joined the world and
  // chat isn't fully wired yet, so retry up to 3 times before giving up.
  const AH_OPEN_RETRIES = 3;
  let ahGui = null;
  for (let attempt = 1; attempt <= AH_OPEN_RETRIES; attempt++) {
    console.log(chalk.cyan(`[AH] [Bot ${bn}] Opening /ah diamond pickaxe (attempt ${attempt}/${AH_OPEN_RETRIES})`));
    try { botState.sendChatCommand(client, '/ah diamond pickaxe'); } catch (_) {}
    // 25s per attempt — laggy DonutSMP can take 15+ seconds to render the
    // /ah GUI after the command, especially right after /rtp or login.
    ahGui = await waitForGui(25000, 1500);
    if (ahGui && ahGui.items.length >= 9) break;
    console.log(chalk.yellow(`[AH] [Bot ${bn}] /ah did not open on attempt ${attempt} — waiting before retry`));
    await sleep(2000);
  }
  if (!ahGui || ahGui.items.length < 9) {
    console.log(chalk.red(`[AH] [Bot ${bn}] /ah GUI did not open after ${AH_OPEN_RETRIES} attempts — aborting`));
    return false;
  }
  console.log(chalk.cyan(`[AH] [Bot ${bn}] /ah opened win=${ahGui.windowId} slots=${ahGui.items.length}`));

  // --- 2. Click slot 47 (cauldron sort) until "Lowest Price" is selected -----
  // The cauldron's lore lists sort modes; the currently-selected one is shown
  // in green. Bedrock encodes colors as either §a section-codes OR via a raw
  // color field in the NBT depending on the server's Geyser version. Our NBT
  // extractor sometimes strips them, so instead of regex-matching colors we
  // detect the selection by which line is annotated. As a fallback we dump
  // the raw cauldron NBT on first click for debugging.
  const SORT_SLOT = 47;
  const detectSortedLowest = (cauldron) => {
    if (!cauldron) return false;
    // The selected sort option in DonutSMP's auction GUI is colored differently
    // from the unselected ones. The lore lines look like:
    //   "§r§f• Highest Price"     (white  - unselected)
    //   "§r§s• Lowest Price"      (slate  - SELECTED on this server)
    //   "§r§f• Recently Listed"   (white  - unselected)
    // We detect selection by finding which lore line's color differs from
    // the majority. This works regardless of which exact §-code the server
    // uses for "selected" (a, 2, s, e, etc.).
    const loreLines = [];
    const walk = (n) => {
      if (!n) return;
      if (typeof n === 'string') { loreLines.push(n); return; }
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (typeof n === 'object') {
        // protodef-style { type, name, value } or plain object
        if (n.name === 'Lore' || n.name === 'lore') {
          walk(n.value);
          return;
        }
        if (typeof n.value === 'string') { loreLines.push(n.value); return; }
        if (n.value && typeof n.value === 'object') walk(n.value);
        for (const k of Object.keys(n)) {
          if (k === 'value' || k === 'name' || k === 'type') continue;
          walk(n[k]);
        }
      }
    };
    walk(cauldron.extra?.nbt ?? cauldron.nbt ?? {});

    // Find each "• <SortName>" line and its leading color code (last §X before the bullet/text).
    const sortLines = [];
    for (const raw of loreLines) {
      if (!/highest|lowest|recently/i.test(raw)) continue;
      const m = raw.match(/§([0-9a-z])(?!.*§[0-9a-z])\s*[•·*\-]?\s*([^§]+)$/i);
      if (m) sortLines.push({ color: m[1], label: m[2].trim().toLowerCase() });
    }
    if (sortLines.length < 2) return false;
    // The minority color = the selected one. Find it.
    const counts = {};
    for (const s of sortLines) counts[s.color] = (counts[s.color] || 0) + 1;
    const minorityColor = Object.keys(counts).find(c => counts[c] === 1);
    if (!minorityColor) return false;
    const selected = sortLines.find(s => s.color === minorityColor);
    return selected && /lowest/i.test(selected.label);
  };

  let sortOk = false;
  for (let i = 0; i < 4; i++) {
    const items = freshItems(ahGui.windowId, ahGui.items);
    const cauldron = items[SORT_SLOT];
    if (!cauldron) break;
    if (detectSortedLowest(cauldron)) {
      console.log(chalk.green(`[AH] [Bot ${bn}] Sort = Lowest Price ✓`));
      sortOk = true;
      break;
    }
    clickSlot(SORT_SLOT, items, `sort-cauldron click ${i + 1}`);
    const refreshed = await waitForGui(15000, 1200);
    if (refreshed) ahGui = refreshed;
  }
  if (!sortOk) console.log(chalk.yellow(`[AH] [Bot ${bn}] Sort confirmation failed — proceeding anyway`));

  // --- 3+4. Try buying pickaxes from slots 0, 1, 2, …  -----------------------
  // Flow per slot:
  //   a. Click pickaxe → server responds with one of:
  //        - chat "bought"/"purchased"           → success: verify inv, exit
  //        - chat "already bought"/"no longer"   → try next slot
  //        - chat "not enough money"/"insufficient" → fatal, exit
  //        - a confirm window opens (slot 15 = glass) → click slot 15
  //        - none of the above + slot15 not glass → assume silent fail, next slot
  //   b. If a confirm window appeared, after clicking slot 15 watch chat for
  //      "not enough money"/"bought" and verify inventory.

  // Long-lived event timeline — every relevant packet during AH purchase.
  // Each entry: {ts, event, ...detail}. Used to detect verdicts & for diagnostics.
  const timeline = [];
  const pushEvent = (event, detail = {}) => {
    const ev = { ts: Date.now(), event, ...detail };
    timeline.push(ev);
    return ev;
  };

  // --- chat ---
  const onText = (pkt) => {
    const msg = (pkt?.message || '').toString();
    if (!msg) return;
    const clean = msg.replace(/§./g, '').trim();
    const lower = msg.toLowerCase();
    let verdict = null;
    if (/already\s+(been\s+)?bought|already\s+sold|no\s+longer\s+available|sold\s+out|item\s+is\s+gone|item.*not.*available|listing.*expired/.test(lower)) verdict = 'already-bought';
    else if (/not\s+enough\s+(money|coin|balance|funds)|insufficient\s+(money|funds|balance|coin)|can'?t\s+afford|need\s+more\s+(money|coin)|cannot\s+afford|too\s+poor|don'?t\s+have\s+enough\s+money/.test(lower)) verdict = 'not-enough-money';
    else if (/you\s+(have\s+)?bought|you'?ve\s+bought|successfully\s+(bought|purchased)|you\s+purchased|item\s+bought|bought\s+for|purchase\s+successful|added\s+to\s+your\s+inventory/.test(lower)) verdict = 'bought';
    else if (/auction.*closed|cancelled\s+the\s+auction|auction.*expired|cancelled\s+by/.test(lower)) verdict = 'cancelled';
    if (verdict) {
      pushEvent('chat', { verdict, msg: clean });
      const colorFn = verdict === 'bought' ? chalk.green : (verdict === 'not-enough-money' ? chalk.red : chalk.yellow);
      console.log(colorFn(`[AH] [Bot ${bn}] [chat:${verdict}] ${clean}`));
    } else {
      pushEvent('chat-raw', { msg: clean });
      console.log(chalk.gray(`[AH] [Bot ${bn}] [chat:raw] ${clean}`));
    }
  };

  // Track every container window the server opened (or that we noticed via
  // inventory_content) so the close-blast at function exit closes the REAL
  // window ids — not just the hardcoded low-number range. Donut /ah opens a
  // fresh window id per reopen, and after a few already-bought retries the
  // active wid blows past 5/10 — meaning the brute-force close [0..5,'first']
  // misses it entirely and the menu stays open server-side, gating every
  // subsequent player_action (including /rtp nether's chat command, which
  // really IS gated by open containers on Geyser).
  const openedWindowIds = new Set();
  const noteWindowId = (wid) => {
    if (wid == null) return;
    if (wid === 'inventory' || wid === 'armor' || wid === 'offhand' || wid === 'hotbar') return;
    openedWindowIds.add(wid);
  };
  const onContainerOpen = (pkt) => {
    noteWindowId(pkt?.window_id);
    pushEvent('container_open', { window_id: pkt?.window_id, type: pkt?.window_type ?? pkt?.type });
    console.log(chalk.gray(`[AH] [Bot ${bn}] [container_open] wid=${pkt?.window_id} type=${pkt?.window_type ?? pkt?.type}`));
  };
  const onContainerClose = (pkt) => {
    pushEvent('container_close', { window_id: pkt?.window_id, server: pkt?.server });
    console.log(chalk.gray(`[AH] [Bot ${bn}] [container_close] wid=${pkt?.window_id} server=${pkt?.server}`));
  };
  const onInvContent = (pkt) => {
    const wid = pkt?.window_id;
    const its = pkt?.input || pkt?.contents || [];
    noteWindowId(wid);
    pushEvent('inventory_content', { window_id: wid, count: its.length, items: its });
    if (wid !== 'inventory' && wid !== 'armor' && wid !== 'offhand') {
      console.log(chalk.gray(`[AH] [Bot ${bn}] [inventory_content] wid=${wid} slots=${its.length}`));
    }
  };
  const onStackResponse = (pkt) => {
    const responses = pkt?.responses || [];
    for (const r of responses) {
      pushEvent('stack_response', { request_id: r.request_id, status: r.status });
      const color = r.status === 'ok' || r.status === 0 ? chalk.green : chalk.red;
      console.log(color(`[AH] [Bot ${bn}] [stack_response] req=${r.request_id} status=${r.status}`));
    }
  };

  try { client.on('text', onText); } catch (_) {}
  try { client.on('container_open', onContainerOpen); } catch (_) {}
  try { client.on('container_close', onContainerClose); } catch (_) {}
  try { client.on('inventory_content', onInvContent); } catch (_) {}
  try { client.on('item_stack_response', onStackResponse); } catch (_) {}

  const cleanupListeners = () => {
    try { client.removeListener('text', onText); } catch (_) {}
    try { client.removeListener('container_open', onContainerOpen); } catch (_) {}
    try { client.removeListener('container_close', onContainerClose); } catch (_) {}
    try { client.removeListener('inventory_content', onInvContent); } catch (_) {}
    try { client.removeListener('item_stack_response', onStackResponse); } catch (_) {}
  };

  // Wait for the server's response to a click. Resolves on the FIRST of:
  //   1. A chat verdict (bought / already-bought / not-enough-money / cancelled)
  //   2. A new container-shape inventory_content (windowId different from prevWid)
  //      followed by a 350ms settle window so we capture the FINAL state in
  //      case Donut sends a few refresh packets back-to-back.
  //   3. timeoutMs elapses with neither (treated as silent fail)
  //
  // This makes the wait actually event-driven instead of always blocking for
  // the full timeout — important on laggy DonutSMP where the click ack can
  // arrive anywhere from 50ms to 20+ seconds after the click.
  const SETTLE_MS = 350;
  const waitForGuiOrChat = (timeoutMs, sinceTs, prevWid) => new Promise((resolve) => {
    const start = Date.now();
    let firstSeenAt = null;
    let firstSeenWid = null;
    const tick = () => {
      const verdictEv = timeline.find(e => e.event === 'chat' && e.ts >= sinceTs);
      // Pick the LATEST container-shape inventory_content since the click.
      const newGuiEv = [...timeline].reverse().find(e =>
        e.event === 'inventory_content' &&
        e.ts >= sinceTs &&
        e.count >= 9 &&
        e.window_id !== 'inventory' && e.window_id !== 'armor' && e.window_id !== 'offhand'
      );
      const gui = newGuiEv ? { windowId: newGuiEv.window_id, items: newGuiEv.items } : null;
      if (verdictEv) return resolve({ gui, verdict: { kind: verdictEv.verdict, msg: verdictEv.msg } });
      // Resolve as soon as a NEW window id appears (i.e. a fresh GUI was
      // opened by the click), give it a brief settle window for follow-up
      // refresh packets, then return.
      if (gui && (prevWid === undefined || gui.windowId !== prevWid)) {
        if (firstSeenAt === null) {
          firstSeenAt = Date.now();
          firstSeenWid = gui.windowId;
        }
        if (Date.now() - firstSeenAt >= SETTLE_MS) {
          return resolve({ gui, verdict: null });
        }
      }
      if (Date.now() - start >= timeoutMs) return resolve({ gui, verdict: null });
      setTimeout(tick, 50);
    };
    setTimeout(tick, 50);
  });

  // Normalize text: convert Unicode small-caps and styled letters to ASCII
  // so we can match button labels like "ᴄᴏɴꜰɪʀᴍ" against /confirm/i.
  const SMALLCAPS_MAP = {
    'ᴀ':'a','ʙ':'b','ᴄ':'c','ᴅ':'d','ᴇ':'e','ꜰ':'f','ɢ':'g','ʜ':'h','ɪ':'i','ᴊ':'j',
    'ᴋ':'k','ʟ':'l','ᴍ':'m','ɴ':'n','ᴏ':'o','ᴘ':'p','ꞯ':'q','ʀ':'r','s':'s','ᴛ':'t',
    'ᴜ':'u','ᴠ':'v','ᴡ':'w','x':'x','ʏ':'y','ᴢ':'z',
  };
  const normalizeText = (s) => {
    if (!s) return '';
    let out = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    out = out.replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀᴛᴜᴠᴡʏᴢ]/g, ch => SMALLCAPS_MAP[ch] || ch);
    return out.toLowerCase().replace(/§./g, '');
  };

  // Decide whether a given slot item looks like a "confirm purchase" button.
  // DonutSMP's AH uses a green-tinted custom item with a small-caps label like
  // "ᴄᴏɴꜰɪʀᴍ" / "Click to buy", NOT a vanilla glass pane.
  const looksLikeConfirmButton = (it) => {
    if (!it || !it.stack_id || !it.network_id) return false;
    const id = (it.name || it.identifier || '').toString().toLowerCase().replace(/^minecraft:/, '');
    if (id.includes('glass_pane') || id.includes('glass') || id.includes('concrete') || id.includes('wool')) {
      // Glass/concrete/wool block is a strong hint for a confirm UI element.
      return true;
    }
    const lines = itemTextLines(it).map(normalizeText).join(' ');
    if (/\bconfirm\b|\bbuy\b|\bpurchase\b|click\s+to\s+buy/.test(lines)) return true;
    return false;
  };

  // Detect that a 27-slot CONFIRM PURCHASE GUI just opened: small chest layout
  // with few populated slots and a confirm-like item somewhere in the middle row.
  const detectConfirmGui = (gui) => {
    if (!gui || !Array.isArray(gui.items) || gui.items.length !== 27) return null;
    const populated = gui.items.filter(it => it && it.stack_id && it.network_id);
    if (populated.length === 0 || populated.length > 8) return null;
    // The CONFIRM button is most often at slot 15 (row 1, col 6) per DonutSMP's
    // layout; fall back to scanning slots 11..17 for a confirm-looking item.
    let confirmSlot = -1;
    if (looksLikeConfirmButton(gui.items[15])) confirmSlot = 15;
    else {
      for (let s = 17; s >= 11; s--) {
        if (looksLikeConfirmButton(gui.items[s])) { confirmSlot = s; break; }
      }
    }
    return { confirmSlot, gui };
  };

  // Poll the bot's inventory for a pickaxe over up to `timeoutMs` after a
  // confirm click. DonutSMP never sends a "you bought" chat — the only
  // signal is that the new pickaxe lands in inventory and the GUI flips
  // back to the AH listing.
  const waitForPickaxeInInventory = async (timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const have = findPickaxeInInventory(botState);
      if (have) return have;
      await sleep(150);
    }
    return null;
  };

  // Dump every populated slot of the player's main inventory with full
  // describeItem() output (display name, count, enchants, lore). Helps
  // debug findPickaxeInInventory misses (e.g. pickaxe IS there but the
  // identifier doesn't match the tier table).
  const dumpPlayerInventory = (label) => {
    const inv = botState.inventoryCache?.get('inventory');
    if (!Array.isArray(inv)) {
      console.log(chalk.gray(`[AH] [Bot ${bn}] [inv-dump ${label}] inventoryCache empty / not tracked`));
      return;
    }
    let populated = 0;
    console.log(chalk.gray(`[AH] [Bot ${bn}] [inv-dump ${label}] inventory size=${inv.length}:`));
    for (let i = 0; i < inv.length; i++) {
      const it = inv[i];
      if (!it || !it.stack_id || !it.network_id) continue;
      populated++;
      const idGuess = identifyPickaxe(it);
      const nidMatch = !idGuess && pickaxeNids.has(it.network_id);
      const marker = idGuess
        ? chalk.green(' ← matches pickaxe tier')
        : (nidMatch ? chalk.green(' ← matches pickaxe nid signature') : '');
      console.log(chalk.gray(`[AH] [Bot ${bn}]   inv.slot${i} = ${describeItem(it)}${marker}`));
    }
    if (populated === 0) console.log(chalk.gray(`[AH] [Bot ${bn}]   (all slots empty)`));
    // Also dump hotbar if the cache has it as a separate window.
    const hotbar = botState.inventoryCache?.get('hotbar');
    if (Array.isArray(hotbar)) {
      console.log(chalk.gray(`[AH] [Bot ${bn}] [inv-dump ${label}] hotbar size=${hotbar.length}:`));
      for (let i = 0; i < hotbar.length; i++) {
        const it = hotbar[i];
        if (!it || !it.stack_id || !it.network_id) continue;
        const idGuess = identifyPickaxe(it);
        const marker = idGuess ? chalk.green(' ← matches pickaxe tier') : '';
        console.log(chalk.gray(`[AH] [Bot ${bn}]   hotbar.slot${i} = ${describeItem(it)}${marker}`));
      }
    }
  };

  // ---- AH listing NBT dump (always-on, for diagnosing silent-fail buys) ----
  // For each populated slot in the auction listing, dump:
  //   nid / stack_id / count / identifier (if any)
  //   name = first NBT string line (display name)
  //   lore = next NBT string lines (price, seller, etc.)
  //   raw NBT keys present at top level (for shape diagnosis)
  const NBT_TYPE_TAGS = new Set(['byte','short','int','long','float','double','string','compound','list','byteArray','intArray','longArray','end']);
  const nbtAllStrings = (it) => {
    if (!it) return [];
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (typeof n !== 'object') return;
      if (typeof n.type === 'string' && 'value' in n) {
        if (n.type === 'string' && typeof n.value === 'string') {
          if (!NBT_TYPE_TAGS.has(n.value)) out.push(n.value);
        } else if (typeof n.value === 'object') {
          walk(n.value);
        }
        return;
      }
      for (const v of Object.values(n)) walk(v);
    };
    if (it.extra?.nbt) walk(it.extra.nbt);
    if (it.nbt) walk(it.nbt);
    return out;
  };
  const nbtTopKeys = (it) => {
    const nbt = it?.extra?.nbt ?? it?.nbt;
    if (!nbt) return [];
    const root = nbt.value || nbt;
    if (typeof root !== 'object') return [];
    return Object.keys(root);
  };
  const describeAhSlot = (it) => {
    if (!it || !it.network_id) return '(empty)';
    const parts = [`nid=${it.network_id}`, `stack_id=${it.stack_id ?? '?'}`, `count=${it.count ?? 1}`];
    const id = (it.name || it.identifier || '').toString();
    if (id) parts.push(`id="${id}"`);
    const lines = nbtAllStrings(it).map(s => s.replace(/§./g, '').trim()).filter(Boolean);
    if (lines.length) {
      if (lines[0]) parts.push(`name="${lines[0]}"`);
      const lore = lines.slice(1, 6).join(' | ');
      if (lore) parts.push(`lore="${lore}"`);
    }
    const keys = nbtTopKeys(it);
    if (keys.length) parts.push(`nbtKeys=[${keys.join(',')}]`);
    return parts.join(' | ');
  };
  const dumpAhGui = (label, windowId, items) => {
    console.log(chalk.magenta(`[AH] [Bot ${bn}] [NBT dump: ${label}] win=${windowId} slots=${items.length}`));
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.network_id) continue;
      console.log(chalk.gray(`[AH] [Bot ${bn}]   slot${i.toString().padStart(2,' ')} = ${describeAhSlot(it)}`));
    }
  };
  // Full /ah listing dump right after sort is applied, so we see exactly what
  // the bot is about to click on each iteration.
  dumpAhGui('post-sort', ahGui.windowId, ahGui.items);

  // Capture the network_id signature of items in the AH listing. Since we
  // queried "/ah diamond pickaxe", every populated slot in the listing IS a
  // diamond pickaxe — so any item with this network_id that newly arrives
  // in our inventory after a confirm click is our purchased pickaxe. This
  // is the only reliable signal because raw inventory pickaxes have empty
  // `name`/`identifier` fields and no NBT display name on DonutSMP.
  // Stash on botState so findPickaxeInInventory (called from the outer
  // runBlockFarmPhase to equip the pickaxe) can use the same signatures.
  //
  // IMPORTANT: declared BEFORE dumpPlayerInventory() because that function
  // references pickaxeNids in its closure; if a populated inventory slot
  // exists, the lookup TDZ-errors before the function returns and crashes
  // the entire purchase workflow.
  if (!botState.knownPickaxeNids) botState.knownPickaxeNids = new Set();
  for (const it of ahGui.items) {
    if (it && it.network_id && it.stack_id) botState.knownPickaxeNids.add(it.network_id);
  }
  const pickaxeNids = botState.knownPickaxeNids;
  console.log(chalk.gray(`[AH] [Bot ${bn}] Pickaxe network_id signatures from listing: [${[...pickaxeNids].join(', ')}]`));

  // Snapshot before any purchase attempt so we can compare later.
  dumpPlayerInventory('pre-purchase');

  // Snapshot of {nid: totalCount} in the player's main inventory.
  const snapshotInventoryCounts = () => {
    const counts = new Map();
    const inv = botState.inventoryCache?.get('inventory');
    if (!Array.isArray(inv)) return counts;
    for (const it of inv) {
      if (!it || !it.stack_id || !it.network_id) continue;
      const c = it.count ?? it.stack_size ?? 1;
      counts.set(it.network_id, (counts.get(it.network_id) || 0) + c);
    }
    return counts;
  };

  // Returns the new slot+item if any pickaxe-nid count went up vs the
  // baseline, otherwise null.
  const detectNewPickaxe = (baseline) => {
    const inv = botState.inventoryCache?.get('inventory');
    if (!Array.isArray(inv)) return null;
    const current = snapshotInventoryCounts();
    for (const nid of pickaxeNids) {
      const before = baseline.get(nid) || 0;
      const after = current.get(nid) || 0;
      if (after > before) {
        // Find the most recently added slot containing this nid.
        for (let i = 0; i < inv.length; i++) {
          const it = inv[i];
          if (!it || !it.stack_id || !it.network_id) continue;
          if (it.network_id !== nid) continue;
          return { slot: i, item: it, name: `nid:${nid} (diamond_pickaxe)`, tier: 4 };
        }
      }
    }
    return null;
  };

  // findPickaxeInInventory now has the nid fallback built in via
  // botState.knownPickaxeNids, so we can just call it directly.
  const findPickaxeAny = () => findPickaxeInInventory(botState);

  const MAX_TRY = 6;
  let purchaseResult = null;
  outer: for (let slot = 0; slot < MAX_TRY; slot++) {
    if (botState.isShuttingDown || botState.isRestarting) break;

    const already = findPickaxeAny();
    if (already) {
      console.log(chalk.green(`[AH] [Bot ${bn}] ✓ Pickaxe already in inventory: ${already.name} (slot ${already.slot}) — done`));
      purchaseResult = true;
      break;
    }

    const items = freshItems(ahGui.windowId, ahGui.items);
    const cand = items[slot];
    if (!cand || !cand.stack_id || !cand.network_id) {
      if (debug) console.log(chalk.gray(`[AH] [Bot ${bn}] Slot ${slot} empty — skip`));
      continue;
    }

    console.log(chalk.gray(`[AH] [Bot ${bn}] slot${slot} NBT = ${describeAhSlot(cand)}`));

    console.log(chalk.cyan(`[AH] [Bot ${bn}] Buying pickaxe at slot ${slot}…`));
    const tClick = Date.now();
    const prevWid = ahGui.windowId;
    clickSlot(slot, items, `buy-slot-${slot}`);

    // 25s timeout to ride out DonutSMP lag spikes (real measurements have seen
    // 15-20s click→ack latency during /rtp arrivals and shop traffic). The
    // waitForGuiOrChat now resolves as soon as a NEW windowId arrives, so the
    // budget only costs us when the server truly never responds.
    const r1 = await waitForGuiOrChat(25000, tClick, prevWid);
    if (r1.verdict?.kind === 'bought') {
      await sleep(800);
      const have = findPickaxeInInventory(botState);
      if (have) {
        console.log(chalk.green(`[AH] [Bot ${bn}] ✓ Bought ${have.name} on first click → inv slot ${have.slot}`));
        purchaseResult = true;
        break;
      }
      await sleep(1000);
      const have2 = findPickaxeInInventory(botState);
      if (have2) { console.log(chalk.green(`[AH] [Bot ${bn}] ✓ Pickaxe arrived: ${have2.name}`)); purchaseResult = true; break; }
      continue;
    }
    if (r1.verdict?.kind === 'already-bought' || r1.verdict?.kind === 'cancelled') {
      console.log(chalk.yellow(`[AH] [Bot ${bn}] Slot ${slot}: ${r1.verdict.kind} — try next slot`));
      // Don't replace ahGui — listing didn't change.
      continue;
    }
    if (r1.verdict?.kind === 'not-enough-money') {
      console.log(chalk.red(`[AH] [Bot ${bn}] Not enough money — giving up entire AH purchase (will break bare-handed)`));
      botState._ahNoMoney = true;
      break outer;
    }

    // No chat verdict — check if the confirm GUI opened (27 slots, sparse).
    const confirmGui = r1.gui;
    if (confirmGui) {
      // Always dump the post-click GUI's full NBT — when we treat it as
      // silent-fail it's almost always because the GUI didn't match the
      // 27-slot confirm shape, and seeing exactly what came back tells us
      // whether (a) the click was no-op'd (same listing replayed) or (b)
      // a different shop layout appeared that needs new detection logic.
      dumpAhGui(`post-click slot${slot}`, confirmGui.windowId, confirmGui.items);
    } else {
      console.log(chalk.gray(`[AH] [Bot ${bn}] slot${slot}: no post-click GUI captured at all`));
    }
    const detected = detectConfirmGui(confirmGui);
    if (!detected) {
      console.log(chalk.yellow(`[AH] [Bot ${bn}] Slot ${slot}: no chat verdict and no confirm-shape GUI — treating as silent fail (GUI was ${confirmGui ? `wid=${confirmGui.windowId} slots=${confirmGui.items.length}` : 'absent'})`));
      continue;
    }
    if (detected.confirmSlot < 0) {
      // Confirm GUI is open but we can't identify the confirm slot — fall back to slot 15 anyway.
      console.log(chalk.yellow(`[AH] [Bot ${bn}] Confirm GUI opened but no obvious confirm button — defaulting to slot 15`));
      detected.confirmSlot = 15;
    }

    console.log(chalk.cyan(`[AH] [Bot ${bn}] Confirm GUI detected — clicking slot ${detected.confirmSlot}`));
    const confirmItems = freshItems(detected.gui.windowId, detected.gui.items);
    // Snapshot inventory counts BEFORE the confirm click so we can detect a
    // newly-arrived pickaxe by its network_id even when item.name is empty
    // and the NBT carries no display name (which is the case for raw
    // inventory items on DonutSMP — see real logs: every pickaxe shows as
    // "nid=349" with no name field).
    const baselineCounts = snapshotInventoryCounts();
    const tConfirm = Date.now();
    clickSlot(detected.confirmSlot, confirmItems, 'confirm-purchase');

    // DonutSMP sends NO success chat — only failure messages. Race two signals:
    //   (a) chat verdict (already-bought / not-enough-money / cancelled)
    //   (b) a pickaxe-nid count went up in our inventory → success
    // Long timeout for laggy servers — same rationale as the click wait above.
    let success = false;
    let verdict = null;
    const raceStart = Date.now();
    while (Date.now() - raceStart < 25000) {
      const have = detectNewPickaxe(baselineCounts);
      if (have) {
        console.log(chalk.green(`[AH] [Bot ${bn}] ✓ Bought ${have.name} → inv slot ${have.slot}`));
        purchaseResult = true;
        success = true;
        break;
      }
      const ev = timeline.find(e => e.event === 'chat' && e.ts >= tConfirm);
      if (ev) { verdict = ev.verdict; break; }
      await sleep(150);
    }
    if (success) break outer;

    // Dump inventory after every confirm attempt so we can see what (if
    // anything) the server sent us. Helps catch the case where the pickaxe
    // IS in inventory but findPickaxeInInventory can't identify it.
    dumpPlayerInventory(`post-confirm slot${slot}`);

    if (verdict === 'not-enough-money') {
      console.log(chalk.red(`[AH] [Bot ${bn}] Not enough money to confirm — giving up (will break bare-handed)`));
      // Flag so the outer retry loop in runBlockFarmPhase knows there's no
      // point reopening /ah — the bot is broke. Bare-handed breaking is the
      // correct fallback.
      botState._ahNoMoney = true;
      break outer;
    }
    if (verdict === 'already-bought' || verdict === 'cancelled') {
      console.log(chalk.yellow(`[AH] [Bot ${bn}] After confirm: ${verdict} — reopening /ah and trying next listing`));
    } else {
      // No success, no chat — could still be a delayed inventory update.
      await sleep(1500);
      const haveLate = detectNewPickaxe(baselineCounts);
      if (haveLate) {
        console.log(chalk.green(`[AH] [Bot ${bn}] ✓ Pickaxe in inv (late detection): ${haveLate.name} slot ${haveLate.slot}`));
        purchaseResult = true;
        break outer;
      }
      dumpPlayerInventory(`post-confirm-late slot${slot}`);
      console.log(chalk.yellow(`[AH] [Bot ${bn}] No success and no failure chat — assuming silent fail, reopening /ah`));
    }

    console.log(chalk.cyan(`[AH] [Bot ${bn}] Reopening /ah to try next listing…`));
    try { botState.sendChatCommand(client, '/ah diamond pickaxe'); } catch (_) {}
    const reopened = await waitForGui(25000, 1500);
    if (!reopened || reopened.items.length < 9) {
      console.log(chalk.yellow(`[AH] [Bot ${bn}] /ah reopen failed — abort`));
      break outer;
    }
    ahGui = reopened;
    await sleep(600);
  }

  // Snapshot opened window ids BEFORE removing listeners.
  const observedWids = [...openedWindowIds];
  cleanupListeners();
  // Always dump final inventory state so we can see if a pickaxe arrived
  // despite identifyPickaxe not matching it.
  dumpPlayerInventory(purchaseResult ? 'after-success' : 'after-failure');

  // CRITICAL: blast container_close on every window id we saw the server
  // open during this purchase (plus a low-number safety net and 'first').
  // Bedrock servers refuse player_action packets — including start_break,
  // place_block, AND chat command_request like /rtp — while ANY container
  // is open server-side. The previous version of this blast only covered
  // hardcoded ids [0..5,'first']; Donut's /ah workflow increments the
  // window id on every reopen, so after 2-3 already-bought retries the
  // active wid is 8/10/12+ and the blast misses it entirely. We now use
  // the live observedWids list to close the REAL active window.
  console.log(chalk.cyan(`[AH] [Bot ${bn}] Blast-closing observed wids [${observedWids.join(',')}] + safety range`));
  try {
    const widSet = new Set(observedWids);
    // Safety net for any window we missed observing (low ids and 'first').
    for (let i = 0; i <= 12; i++) widSet.add(i);
    widSet.add('first');
    for (const wid of widSet) {
      for (const serverFlag of [false, true]) {
        try { client.queue('container_close', { window_id: wid, server: serverFlag }); } catch (_) {}
      }
    }
    // Small settle so the server actually processes the closes before the
    // break phase starts pumping player_action packets.
    await sleep(600);
  } catch (_) {}

  if (purchaseResult) return true;

  const eventCounts = timeline.reduce((acc, e) => { acc[e.event] = (acc[e.event] || 0) + 1; return acc; }, {});
  console.log(chalk.red(`[AH] [Bot ${bn}] Could not purchase a pickaxe after ${MAX_TRY} attempts`));
  console.log(chalk.red(`[AH] [Bot ${bn}] Event summary: ${Object.entries(eventCounts).map(([k, v]) => `${k}=${v}`).join(' ')}`));
  return false;
}

async function runBlockFarmPhase(botState, client, opts = {}) {
  const {
    radius = 4,
    breakDelayMs = 2500,
    maxAttempts = 60,
    interAttemptDelayMs = 0,
    whitelistSet = null,
    debug = false,
    getBotBalance = null,
  } = opts;
  // Refresh _lastKnownBalance for the cross-cycle no-money cache check below.
  if (typeof getBotBalance === 'function') {
    try {
      const b = getBotBalance(botState.botNumber);
      if (b != null) botState._lastKnownBalance = b;
    } catch (_) {}
  }
  if (botState.blockFarmInProgress) return;
  botState.blockFarmInProgress = true;

  const eid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : (client.entityId?.toString() || '0');
  const world = botState.world;
  const attempted = new Set();
  let broken = 0;
  let consecutiveFailures = 0;

  // Listen for protection / anti-cheat chat messages during the break phase.
  // DonutSMP (and most paper-based bedrock servers) typically print one of these
  // when the server silently drops your block-action packets. Detecting them lets
  // us bail in ~50 ms instead of grinding 30 attempts × 1.5 s = 45 s.
  botState._protectedZoneSuspected = false;
  const protectionPatterns = [
    /can'?t\s+(break|mine|destroy|edit|modify|build)/i,
    /(claimed|protected)\s+(by|land|area|region|zone|chunk)/i,
    /this\s+(area|land|region|chunk|zone)\s+is\s+(claimed|protected)/i,
    /you\s+do(n'?t| not)\s+have\s+(permission|access)/i,
    /not\s+allowed\s+(to|here)/i,
    /spawn\s+protection/i,
    /world\s?guard|griefprevention|coreprotect/i,
    /trust(ed)?\s+(by|to)/i,
    /banned\s+from\s+(breaking|mining|building)/i,
    /suspicious\s+activity|too\s+fast|slow\s+down/i,
  ];
  const onProtectionText = (pkt) => {
    try {
      const raw = (pkt?.message || pkt?.text || '');
      if (!raw) return;
      const msg = String(raw).replace(/§[0-9a-fk-or]/gi, '').trim();
      if (!msg) return;
      for (const re of protectionPatterns) {
        if (re.test(msg)) {
          console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] [chat:protection] "${msg}" — flagging protected zone`));
          botState._protectedZoneSuspected = true;
          return;
        }
      }
    } catch (_) {}
  };
  try { client.on('text', onProtectionText); } catch (_) {}

  // Force on_ground=true for the duration of the break phase. This is critical:
  // the server applies a 5× mining-speed penalty if it thinks the bot is airborne
  // (Geyser source: getPlayerDestroySpeed → !isOnGround() → /= 5.0F).
  if (typeof botState.setForceOnGround === 'function') {
    botState.setForceOnGround(true);
    if (debug) console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Forced on_ground=true for break phase`));
  }

  // DEFENSIVE container close: blast a close packet to a generous window-id
  // range BEFORE we attempt any block actions. If a previous workflow
  // (auction house with not-enough-money or already-bought retries, totem
  // shop abort, settings menu) left a window open server-side, every
  // player_action packet — including start_break, place_block, AND chat
  // command_request like /rtp — gets silently dropped by the server. Donut
  // /ah opens fresh window ids per reopen so we need a wide range, not just
  // 0..5. Costs ~600 ms once per phase; cheap insurance.
  try {
    const widSet = new Set();
    for (let i = 0; i <= 20; i++) widSet.add(i);
    widSet.add('first');
    for (const wid of widSet) {
      for (const serverFlag of [false, true]) {
        try { client.queue('container_close', { window_id: wid, server: serverFlag }); } catch (_) {}
      }
    }
    await sleep(600);
  } catch (_) {}

  // CHUNK WARM-UP: after /rtp or /tpa the bot's world map is empty and the
  // server's chunk subscription for the bot may still be in flight. Bare-hand
  // start_break packets sent during this window get silently dropped by Geyser
  // (no block_start_break echo, no crack particles), and the no-echo watchdog
  // then permanently blacklists the position. Wait until the world map has at
  // least N nearby blocks OR a hard 4 s cap. Pickaxe paths usually don't hit
  // this because the /ah purchase already eats ~5-8 s.
  try {
    const warmStart = Date.now();
    const px = botState.pos?.x ?? 0;
    const pz = botState.pos?.z ?? 0;
    const cx = Math.floor(px);
    const cz = Math.floor(pz);
    const countNearby = () => {
      let n = 0;
      if (!botState.world) return 0;
      for (const k of botState.world.keys()) {
        const p = unkey(k);
        if (Math.abs(p.x - cx) <= 5 && Math.abs(p.z - cz) <= 5) {
          if (++n >= 8) return n;
        }
      }
      return n;
    };
    let warmups = 0;
    while (countNearby() < 8 && Date.now() - warmStart < 4000) {
      if (botState.isShuttingDown || botState.isRestarting) break;
      await sleep(400);
      warmups++;
    }
    if (debug) {
      console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Chunk warm-up: ${countNearby()} blocks near bot after ${Date.now() - warmStart}ms (${warmups} polls)`));
    }
  } catch (_) {}

  // Try to equip a pickaxe from inventory (any tier — netherite > diamond >
  // iron > stone > wooden > golden). Pickaxes drastically speed up breaks on
  // stone-family blocks like netherrack/blackstone/basalt. If none found,
  // optionally try to purchase a diamond pickaxe from the auction house.
  // bareHands flag controls the inner break loop's timing: bare-hand breaks
  // on netherrack take ~2s server-side instead of <0.5s with a diamond pickaxe.
  let bareHands = true;
  try {
    let pickaxe = findPickaxeInInventory(botState);
    if (!pickaxe && opts.autoBuyPickaxe === false) {
      console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] TOGGLE_PICKAXEBUY=false — skipping /ah, going bare-handed`));
    }
    // Pre-flight balance check: don't even open /ah if we already know we're
    // below the configured minimum balance. Saves ~15-20s of GUI navigation
    // per cycle plus a stale window left open on the server. Default 40k
    // (cheapest diamond pickaxe on Donut is usually >30k after taxes). The
    // server-side "not enough money" detection further down stays as a
    // safety net for cases where prices spiked above our threshold.
    const AH_MIN_BALANCE = parseInt(process.env.AH_MIN_BALANCE, 10) || 40_000;
    if (!pickaxe && opts.autoBuyPickaxe !== false) {
      const bal = botState._lastKnownBalance ?? null;
      if (bal != null && bal < AH_MIN_BALANCE) {
        console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] /ah skipped — balance ${bal} < min ${AH_MIN_BALANCE}, going bare-handed`));
        botState._ahNoMoney = true;
        // Skip the entire /ah path
        opts = { ...opts, autoBuyPickaxe: false };
      }
    }
    if (!pickaxe && opts.autoBuyPickaxe !== false) {
      // Cross-cycle no-money cache: once the server has told us we're broke,
      // re-opening /ah next cycle will just produce the same chat verdict
      // (~15-20s wasted per cycle). Skip the /ah path entirely until either:
      //   (a) the cooldown expires (default 5 min), or
      //   (b) the bot's known balance increases above the level recorded at
      //       the last not-enough-money event.
      // Both conditions handle the realistic recovery paths: /pay incoming
      // from a richer bot OR a configured cooldown that lets the bot retry
      // /ah in case prices crashed.
      const noMoneyCacheMs = parseInt(process.env.AH_NO_MONEY_CACHE_MS, 10) || 300_000;
      const cachedSince = botState._ahNoMoneyAt || 0;
      const cachedAtBalance = botState._ahNoMoneyAtBalance ?? null;
      const curBalance = botState._lastKnownBalance ?? null;
      const cacheAge = Date.now() - cachedSince;
      const cacheStillFresh = cachedSince > 0 && cacheAge < noMoneyCacheMs;
      const balanceUnchanged = cachedAtBalance != null && curBalance != null && curBalance <= cachedAtBalance;
      if (cacheStillFresh && (cachedAtBalance == null || balanceUnchanged)) {
        const ageS = Math.round(cacheAge / 1000);
        const balStr = curBalance != null ? `bal=${curBalance} (was ${cachedAtBalance} at no-money)` : 'no balance data';
        console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] /ah skipped — known broke ${ageS}s ago, ${balStr} — going bare-handed`));
        botState._ahNoMoney = true;
        // Drop straight to bare-hand branch without entering retry loop.
      } else {
      // Outer retry: the inner workflow already reopens /ah between listings,
      // but if EVERY pickaxe listing on the page silently rejects (no chat,
      // no confirm GUI, no inventory delta) we want to fully reset by closing
      // any leftover container windows and re-running /ah from scratch.
      const AH_OUTER_RETRIES = 3;
      // Reset the no-money flag at the start of each break phase so a stale
      // flag from a previous pass doesn't permanently block /ah.
      botState._ahNoMoney = false;
      for (let outer = 1; outer <= AH_OUTER_RETRIES && !pickaxe; outer++) {
        if (outer > 1) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] /ah outer retry ${outer}/${AH_OUTER_RETRIES} — closing any open windows and restarting`));
          // Blast container_close for the common Donut window IDs in both
          // client-initiated and server-initiated variants so the server
          // unwinds the menu stack before we /ah again.
          for (const wid of [0, 1, 2, 3, 4, 'first']) {
            for (const serverFlag of [false, true]) {
              try { client.queue('container_close', { window_id: wid, server: serverFlag }); } catch (_) {}
            }
          }
          await sleep(1200);
        }
        console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] No pickaxe in inventory — attempting to buy one from /ah (outer ${outer}/${AH_OUTER_RETRIES})`));
        const bought = await purchasePickaxeFromAuction(botState, client, { debug });
        if (bought) {
          await sleep(1000);
          pickaxe = findPickaxeInInventory(botState);
          if (pickaxe) break;
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] purchasePickaxeFromAuction returned true but findPickaxeInInventory found nothing — retrying`));
        }
        // CRITICAL: bail out of the retry loop if the server told us we're
        // broke. Reopening /ah from scratch won't magically grant money;
        // bare-handed breaking is the only sensible fallback. Persist this
        // across cycles so the next /rtp nether doesn't re-attempt /ah.
        if (botState._ahNoMoney) {
          botState._ahNoMoneyAt = Date.now();
          botState._ahNoMoneyAtBalance = botState._lastKnownBalance ?? null;
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] Server reported "not enough money" — caching for ${Math.round(noMoneyCacheMs/1000)}s (bal=${botState._ahNoMoneyAtBalance ?? '?'}), proceeding bare-handed`));
          break;
        }
      }
      if (!pickaxe) {
        if (botState._ahNoMoney) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] No money for pickaxe — breaking bare-handed (slower, but works)`));
        } else {
          console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] All ${AH_OUTER_RETRIES} /ah retries exhausted — proceeding bare-handed`));
        }
      }
      } // end else (cache not fresh)
    }
    if (pickaxe) {
      // Bedrock's unified container 0..35: slots 0..8 = hotbar, 9..35 = main inv.
      // If the pickaxe is ALREADY in the hotbar (0..8) we can just select
      // that slot directly via mob_equipment — no swap needed. The previous
      // implementation always forced hotbar slot 0, which (a) clobbered any
      // existing slot-0 item like end stone and (b) caused mob_equipment to
      // select the wrong stack because the swap silently no-op'd when both
      // source and destination slots were occupied.
      let targetHotbar;
      let itemToHold = pickaxe.item;
      if (pickaxe.slot >= 0 && pickaxe.slot <= 8) {
        targetHotbar = pickaxe.slot;
        console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] Pickaxe already in hotbar slot ${targetHotbar} — selecting directly`));
      } else {
        // Pickaxe is in main inventory (9..35). Find an empty hotbar slot
        // to swap into; if none exist, swap with hotbar 0.
        const inv = botState.inventoryCache?.get('inventory') ?? [];
        let emptyHotbar = -1;
        for (let i = 0; i < 9; i++) {
          const it = inv[i];
          if (!it || !it.stack_id || !it.network_id) { emptyHotbar = i; break; }
        }
        targetHotbar = emptyHotbar >= 0 ? emptyHotbar : 0;
        console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Moving ${pickaxe.name} from slot ${pickaxe.slot} → hotbar ${targetHotbar} ${emptyHotbar >= 0 ? '(empty)' : '(swap)'}`));
        try {
          client.queue('item_stack_request', {
            requests: [{
              request_id: -9600 - Math.floor(Math.random() * 1000),
              actions: [{
                type_id: emptyHotbar >= 0 ? 'place' : 'swap',
                count: pickaxe.item.count ?? 1,
                source: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: pickaxe.slot, stack_id: pickaxe.item.stack_id ?? 0 },
                destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: targetHotbar, stack_id: emptyHotbar >= 0 ? 0 : (inv[targetHotbar]?.stack_id ?? 0) },
              }],
              custom_names: [],
              cause: -1,
            }],
          });
        } catch (e) { /* best-effort */ }
        await sleep(500);
        const invAfter = botState.inventoryCache?.get('inventory') ?? [];
        if (invAfter[targetHotbar] && invAfter[targetHotbar].network_id === pickaxe.item.network_id) {
          itemToHold = invAfter[targetHotbar];
        }
      }
      console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] Equipped ${pickaxe.name} (slot ${targetHotbar} stack_id=${itemToHold.stack_id}) for breaking`));
      selectHotbarSlot(client, eid, targetHotbar, itemToHold);
      botState.heldHotbarSlot = targetHotbar;
      // CRITICAL: the break_block inventory_transaction sent for every block
      // uses botState.heldItem in its held_item field. Geyser/Floodgate
      // rejects the transaction (silently — no chat, no error) when held_item
      // is undefined or doesn't match the server-side held stack, which
      // causes the bot to hit the no-progress watchdog on EVERY break attempt
      // and trigger 30 consecutive aborts → /rtp loop.
      botState.heldItem = itemToHold;
      bareHands = false;
    } else if (debug) {
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] No pickaxe in inventory — breaking with bare hands (slower mining cadence)`));
    }
  } catch (e) {
    console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] Pickaxe-equip error (continuing bare-handed): ${e.message}`));
  }

  // Rid-based learning: we accumulate rids of blocks we've successfully broken
  // into _breakableRids, and rids that the server silently refused (no-progress
  // aborts) into _unbreakableRids. Once _breakableRids has any entries we enter
  // "strict" mode — only target blocks whose current/punched rid matches one of
  // the learned-breakable rids. This is what makes the bot only break netherrack
  // when end-stone (different rid) is mixed in nearby.
  if (!botState._breakableRids) botState._breakableRids = new Set();
  if (!botState._unbreakableRids) botState._unbreakableRids = new Set();
  const succeedTarget = opts.succeedTarget ?? maxAttempts;
  const getCandidateRid = (k) => {
    const entry = world.get(k);
    return entry?.runtimeId ?? entry?.runtime_id ?? botState._punchRidByKey?.get(k) ?? null;
  };

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (botState.isShuttingDown || botState.isRestarting) break;
      // A natural death (killed by mob, fell in lava, etc.) is in recovery —
      // the death handler is teleporting us elsewhere. Break loop must exit
      // immediately so runGrindCycle can advance to the place phase at the
      // new spawn point. Otherwise we silently keep break-attempting at the
      // teleport destination and the cycle never reaches /shop or PLACE.
      if (botState._naturalDeathInProgress) {
        console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] Natural death in progress — exiting break loop early to let cycle proceed to PLACE`));
        botState._breakStuckExit = true;
        break;
      }
      if (broken >= succeedTarget) {
        if (debug) console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] Reached succeed target (${broken}/${succeedTarget}) — stopping break phase`));
        break;
      }

      const candidates = generateBreakCandidates(botState, radius);
      let target = null;
      let targetName = null;
      // Two-pass selection:
      //  PASS 1 (preferred): rids we've already confirmed breakable this phase
      //    (typically netherrack). Fast and proven.
      //  PASS 2 (fallback):  any non-air, non-unbreakable rid — basalt,
      //    blackstone, magma block, soul soil, blackstone walls, glowstone,
      //    even unknown blocks we've never seen. We accept the longer
      //    per-block break time in exchange for never giving up on a chunk
      //    that simply lacks netherrack. The dig-progress watchdog still
      //    aborts genuinely unbreakable terrain (bedrock walls, claims) so
      //    this won't burn endless cycles on truly bad blocks.
      const candidateFilter = (c, requireKnownBreakable) => {
        const k = key(c.x, c.y, c.z);
        if (attempted.has(k)) return null;
        const entry = world.get(k);
        const name = entry?.name;
        const rid = getCandidateRid(k);
        if (rid != null && botState._airRid != null && rid === botState._airRid) return null;
        if (name && (AIR_NAMES.has(name) || AIR_NAMES.has('minecraft:' + name))) return null;
        if (name && (UNBREAKABLE_NAMES.has(name) || UNBREAKABLE_NAMES.has('minecraft:' + name))) {
          attempted.add(k);
          return null;
        }
        if (rid != null && botState._unbreakableRids.has(rid)) {
          attempted.add(k);
          return null;
        }
        if (botState._airTargetBlacklist && botState._airTargetBlacklist.has(k)) {
          attempted.add(k);
          return null;
        }
        if (requireKnownBreakable) {
          if (rid == null || !botState._breakableRids.has(rid)) return null;
        }
        // Name whitelist only enforced when we have a name AND the user
        // explicitly set a whitelist. Empty whitelist = try everything.
        if (name && !isWhitelistName(name, whitelistSet)) {
          attempted.add(k);
          return null;
        }
        return { target: c, name };
      };
      // PASS 1: prefer learned-breakable rids when we have any
      if (botState._breakableRids.size > 0) {
        for (const c of candidates) {
          const hit = candidateFilter(c, true);
          if (hit) { target = hit.target; targetName = hit.name; break; }
        }
      }
      // PASS 2: open season on any non-air, non-unbreakable block
      if (!target) {
        for (const c of candidates) {
          const hit = candidateFilter(c, false);
          if (hit) { target = hit.target; targetName = hit.name; break; }
        }
      }
      // PASS 3 (no rid info at all — fresh chunk): pick first non-attempted
      // non-blacklisted candidate so we discover block types lazily via the
      // update_block packets that follow.
      if (!target) {
        for (const c of candidates) {
          const k = key(c.x, c.y, c.z);
          if (attempted.has(k)) continue;
          if (botState._airTargetBlacklist && botState._airTargetBlacklist.has(k)) continue;
          target = c;
          break;
        }
      }
      if (!target) {
        console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] No more break candidates in radius (worldSize=${world.size} attempted=${attempted.size} breakableRids=[${[...botState._breakableRids].join(',')}] unbreakableRids=[${[...botState._unbreakableRids].join(',')}] eye=(${(botState.pos?.x ?? 0).toFixed(1)},${(botState.pos?.y ?? 0).toFixed(1)},${(botState.pos?.z ?? 0).toFixed(1)})) — exiting break phase`));
        break;
      }
      const tkey = key(target.x, target.y, target.z);
      attempted.add(tkey);
      const face = pickFace(botState, target);
      const dist = botState.pos ? manhattan(target, botState.pos) : '?';

      {
        const py = botState.pos?.y ?? 0;
        const feetY = Math.floor(py - 1.62);
        console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Break attempt #${attempt + 1} @ (${target.x},${target.y},${target.z}) name=${targetName || 'unknown'} face=${face} dist=${dist} eyePos=(${(botState.pos?.x ?? 0).toFixed(2)},${py.toFixed(2)},${(botState.pos?.z ?? 0).toFixed(2)}) feetY=${feetY} floorY=${feetY - 1} eid=${eid}`));
      }

      // Reachability check — survival reach is 6 blocks (4.5 in 1.20+).
      if (typeof dist === 'number' && dist > 7) {
        // Always log the first few too-far skips so we can see when the bot
        // is grinding empty candidates (stale position, no nearby terrain).
        if (consecutiveFailures < 3 || consecutiveFailures % 10 === 0) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] SKIP target=(${target.x},${target.y},${target.z}) too far dist=${dist} eye=(${(botState.pos?.x ?? 0).toFixed(1)},${(botState.pos?.y ?? 0).toFixed(1)},${(botState.pos?.z ?? 0).toFixed(1)}) (consec ${consecutiveFailures})`));
        }
        consecutiveFailures++;
        continue;
      }

      // Helper: is this rid the learned air rid?
      const isAirRid = (rid) => botState._airRid != null && rid === botState._airRid;
      // Helper: does the block at `tkey` look broken (changed to air rid OR named as air)?
      const isBroken = () => {
        // Fast path: the update_block handler flags this when the server
        // reports the current break target's rid changed.
        if (botState._currentBreakBroken) return true;
        const cur = world.get(tkey);
        if (!cur) return false;
        if (cur.name && (AIR_NAMES.has(cur.name) || AIR_NAMES.has('minecraft:' + cur.name))) return true;
        if (isAirRid(cur.runtimeId)) return true;
        return false;
      };

      // 1. Look at the target so the server validator accepts the break ray.
      lookAt(botState, target);
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}]   -> rot updated yaw=${botState.rot.yaw.toFixed(1)} pitch=${botState.rot.pitch.toFixed(1)}`));
      await sleep(80); // ~2 auth_input ticks to ship the new rotation (was 200ms)

      // Capture the rid of the block BEFORE break attempt — if it changes after we send
      // predict_break, that's strong evidence the break succeeded (even if name is unknown).
      const ridBefore = world.get(tkey)?.runtimeId;
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}]   -> ridBefore=${ridBefore ?? 'null'} airRid=${botState._airRid ?? 'unlearned'}`));

      // 2. Begin breaking. Correct sequence (from captured real-player traffic):
      //      start_break → crack_break × N → predict_break
      // We watch the server's block_break_speed.data events for THIS target — each
      // such event tells us how much destroy progress is being applied per tick.
      // We accumulate that and once it crosses ~65535 the block is "done" client-
      // side. This adapts automatically to server-imposed mining penalties (mining
      // fatigue, etc) instead of using a fixed time budget.
      botState._currentBreakTarget = { x: target.x, y: target.y, z: target.z };
      botState._currentBreakRidBefore = ridBefore;
      botState._currentBreakBroken = false;
      botState._currentBreakAccum = 0;
      sendSwingArm(client, eid);
      sendStartBreak(client, eid, target, face, botState);
      // Fire the first crack_break in the SAME auth_input batch as start_break so the
      // server's destroy accumulator starts immediately (saves ~100ms on fast tools).
      sendCrackBreak(client, eid, target, face, botState);
      console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}]   -> start_break queued (pending=${botState._pendingBlockActions?.length || 0})`));

      let confirmed = false;
      // Bare-hand netherrack takes ~2s server-side; pickaxe is <0.5s. Give bare-hand
      // breaks a much longer hard deadline AND a much longer no-progress watchdog.
      // Stone bare-hand is ~7.5s base but Geyser's sample rate can be slow; if the
      // bot is making real progress (accum > 0 and growing) we extend the deadline
      // dynamically below so a 37%-at-15s scenario doesn't get prematurely cut off.
      let hardDeadline = Date.now() + Math.max(breakDelayMs, bareHands ? 25000 : 12000);
      const absoluteMaxDeadline = Date.now() + (bareHands ? 45000 : 20000);
      // No-progress watchdog. Pickaxe: 1.2s (server acks within 1-2 ticks).
      // Bare hands: 4s — block_break_speed events trickle in much slower, and on
      // some chunks the first ack doesn't arrive for ~2-3s. Aborting at 1.2s
      // means we never get past attempt #1 with bare hands.
      const startedAt = Date.now();
      let lastProgressAt = startedAt;
      let lastSeenAccum = 0;
      let lastSeenPunchCount = botState._punchCountByKey?.get(tkey) || 0;
      let stuckAborted = false;
      let crackCounter = 0;
      let lastAccumLog = 0;
      // Fast-fail "no server echo" detection. If the server hasn't sent us a
      // SINGLE block_start_break or block_break_speed event for this position
      // within the first echo window, the target is air (the bot is inside an
      // air pocket and tier-3 wide candidates picked an empty cell) or out of
      // reach. No point waiting the full 4s — abort fast and try the next
      // candidate. This is independent of accum, because accum only moves
      // AFTER the server starts processing our break.
      //
      // Geyser bare-hand netherrack timing (verified against BlockUtils.java):
      //   progress_per_tick = 1.0 / 0.4 / 100 = 0.025 → 1638 per tick (0..65535)
      //   ticks_to_break    = 40 (2.0s) — matches block_break_speed cadence.
      // First echo typically arrives 150-300ms after start_break. We pad to
      // 1500ms (bare-hand) / 800ms (pickaxe) to absorb network spikes without
      // blocking the loop. Override via env: NO_ECHO_BAREHAND_MS / NO_ECHO_TOOL_MS.
      const noEchoBare = parseInt(process.env.NO_ECHO_BAREHAND_MS, 10) || 1500;
      const noEchoTool = parseInt(process.env.NO_ECHO_TOOL_MS, 10) || 800;
      const noEchoLimit = bareHands ? noEchoBare : noEchoTool;
      let serverEchoed = false;
      // Poll fast (one game tick = 50ms; we want sub-tick latency to catch the server's
      // update_block as soon as it arrives) and send a crack_break every ~3 polls so the
      // crack-rate stays close to one per tick (matches real client cadence).
      const pollMs = opts.confirmPollMs || 30;
      let pollCount = 0;
      while (Date.now() < hardDeadline) {
        if (botState.isShuttingDown || botState.isRestarting) break;
        if (isBroken()) { confirmed = true; break; }
        // Pull recent block_break_speed events that match our target.
        if (botState._breakSpeedSamples && botState._breakSpeedSamples.length > 0) {
          while (botState._breakSpeedSamples.length > 0) {
            const s = botState._breakSpeedSamples.shift();
            if (!s || !s.pos) continue;
            if (s.pos.x === target.x && s.pos.y === target.y && s.pos.z === target.z) {
              botState._currentBreakAccum += s.data || 0;
            }
          }
          if (botState._currentBreakAccum - lastAccumLog > 8000) {
            lastAccumLog = botState._currentBreakAccum;
            console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}]   -> destroy accum=${botState._currentBreakAccum}/65535 (${((botState._currentBreakAccum/65535)*100).toFixed(0)}%)`));
          }
          // ACCUM-GROWTH DEADLINE EXTENSION: while accum is still increasing
          // the bot is genuinely chewing on a hard block (stone, basalt, etc).
          // Keep extending the deadline up to absoluteMaxDeadline so a slow
          // sample rate doesn't prematurely abort a break that's making real
          // progress (e.g. the "stuck at 37%" case on stone bare-handed).
          if (botState._currentBreakAccum > lastSeenAccum) {
            const extendTo = Date.now() + (bareHands ? 8000 : 4000);
            if (extendTo > hardDeadline && extendTo <= absoluteMaxDeadline) {
              hardDeadline = extendTo;
            }
          }
        }
        if (botState._currentBreakAccum >= 65535) {
          if (debug) console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}]   -> destroy progress reached 100% — break ready`));
          break;
        }
        // Progress detection: accum moved, particle_punch fired for this
        // target, OR the break is already confirmed (handles instabreak
        // blocks like flowers/grass/torches that never emit punch/accum
        // events — the server just sends an update_block→air and we'd
        // otherwise abort under the no-echo watchdog before the next poll
        // catches isBroken()).
        const punchCount = botState._punchCountByKey?.get(tkey) || 0;
        if (botState._currentBreakAccum > lastSeenAccum || punchCount > lastSeenPunchCount || botState._currentBreakBroken) {
          lastSeenAccum = botState._currentBreakAccum;
          lastSeenPunchCount = punchCount;
          lastProgressAt = Date.now();
          serverEchoed = true;
        }
        // Fast-fail: no server echo at all within noEchoLimit → it's air or
        // out-of-reach. Blacklist the position and move on immediately.
        if (!serverEchoed && Date.now() - startedAt > noEchoLimit) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}]   -> NO SERVER ECHO for ${noEchoLimit}ms (${bareHands ? 'bare-hand' : 'pickaxe'}) — target is air or out-of-reach, blacklisting`));
          // Persist for the rest of this break phase so the candidate generator
          // doesn't keep re-picking the same empty cell.
          if (!botState._airTargetBlacklist) botState._airTargetBlacklist = new Set();
          botState._airTargetBlacklist.add(tkey);
          stuckAborted = true;
          break;
        }
        // Tool-aware no-progress watchdog: bare-hands need way more grace
        // because the server takes 2-3s to even emit the first crack event.
        // This applies AFTER we've seen at least one echo (so we know the
        // server engaged with this target).
        const noProgressLimit = bareHands ? 4000 : 1200;
        if (Date.now() - lastProgressAt > noProgressLimit && Date.now() - startedAt > noProgressLimit) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}]   -> NO PROGRESS for ${noProgressLimit}ms (${bareHands ? 'bare-hand' : 'pickaxe'}) — aborting break (server rejected this target: protected/unreachable/already-air?)`));
          stuckAborted = true;
          break;
        }
        await sleep(pollMs);
        // Only send a fresh crack_break every ~50ms (one game tick); polling cadence is
        // tighter than send cadence so we react quickly to the server's broken-ack.
        if ((++pollCount * pollMs) >= 50) {
          pollCount = 0;
          sendCrackBreak(client, eid, target, face, botState);
          sendSwingArm(client, eid);
          crackCounter++;
        }
      }
      if (stuckAborted) {
        // Tell the server to drop its breaking state for this block, then skip the predict/
        // transaction (no chance of success) and move on. The target is already in `attempted`.
        sendAbortBreak(client, eid, target, face, botState);
        botState._currentBreakTarget = null;
        botState._currentBreakRidBefore = null;
        botState._currentBreakBroken = false;
      } else {
        // 3. Finalize: send predict_break to claim the block is broken, then
        //    immediately fire an inventory_transaction(item_use, break_block) — that
        //    is what Geyser/Floodgate validates against. Without it, the server
        //    silently drops our auth_input block_actions.
        sendPredictBreak(client, eid, target, face, botState);
        sendBreakTransaction(client, botState, target, face, {
          blockRuntimeId: world.get(tkey)?.runtimeId ?? 0,
          hotbarSlot: botState.heldHotbarSlot ?? 0,
          heldItem: botState.heldItem,
        });
        console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}]   -> predict_break + break_block transaction sent | gamemode=${botState.gamemode ?? '?'} eye=(${(botState.pos?.x ?? 0).toFixed(2)},${(botState.pos?.y ?? 0).toFixed(2)},${(botState.pos?.z ?? 0).toFixed(2)}) reach=${dist}`));
        // Give the server up to 500ms to send back the resulting update_block.
        const confirmDeadline = Date.now() + 500;
        while (Date.now() < confirmDeadline) {
          if (isBroken()) { confirmed = true; break; }
          const cur = world.get(tkey);
          if (cur && ridBefore != null && cur.runtimeId !== ridBefore) {
            if (debug) console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}]   -> rid changed ${ridBefore} → ${cur.runtimeId} (treating as broken)`));
            confirmed = true;
            break;
          }
          await sleep(20);
        }
        botState._currentBreakTarget = null;
        botState._currentBreakRidBefore = null;
        botState._currentBreakBroken = false;
      }

      // Determine the rid that was just punched/broken (preferred sources, in order):
      //   1. punch event for this target (carries the live rid in event data)
      //   2. ridBefore captured pre-break from the world map
      //   3. world map's current entry (post-break it'd be air, so only useful pre-break)
      const punchedRid = botState._punchRidByKey?.get(tkey);
      const learnedRid = (punchedRid != null && punchedRid !== botState._airRid)
        ? punchedRid
        : (ridBefore != null && ridBefore !== botState._airRid) ? ridBefore : null;

      if (confirmed) {
        broken++;
        consecutiveFailures = 0;
        if (learnedRid != null && !botState._breakableRids.has(learnedRid)) {
          botState._breakableRids.add(learnedRid);
          console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] Learned BREAKABLE rid = ${learnedRid} (now strict to ${[...botState._breakableRids].join(',')})`));
        }
        console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}]   -> CONFIRMED broken (total ${broken})`));
        // After the FIRST successful break, the server is definitively responsive
        // for this bot. Clear the no-echo blacklist because any entries added
        // before the first success were likely from chunk-subscription lag
        // immediately after /tpa/rtp (world map was empty at that time), not
        // genuine air pockets. Subsequent no-echo aborts will rebuild the
        // blacklist correctly with real air positions.
        // NOTE: previously we cleared _airTargetBlacklist on the first
        // successful break (assuming pre-warmup entries were stale chunk-load
        // false positives). That was wrong — those entries are real air-pocket
        // positions the server confirmed empty via no-echo. Clearing them
        // lets a same-location cycle 2 retry the SAME air pockets, eat
        // 5×1.5s no-echo aborts, and trip the protected-zone fast-bail.
        // The blacklist now persists for the whole break phase.
      } else {
        consecutiveFailures++;
        // Don't blacklist a rid after a SINGLE position failure — the bot might just be
        // standing in a protected claim or facing a bad angle. Require N=3 distinct
        // positions of the same rid to fail (and no successful breaks of that rid yet)
        // before we permanently filter it out. This avoids the bot mistakenly blacklisting
        // netherrack itself just because the first chunk teleport landed on a claim.
        if (stuckAborted && learnedRid != null && !botState._breakableRids.has(learnedRid)) {
          if (!botState._abortCountByRid) botState._abortCountByRid = new Map();
          const cur = (botState._abortCountByRid.get(learnedRid) || 0) + 1;
          botState._abortCountByRid.set(learnedRid, cur);
          if (cur >= 3 && !botState._unbreakableRids.has(learnedRid)) {
            botState._unbreakableRids.add(learnedRid);
            if (debug) console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] Learned UNBREAKABLE rid = ${learnedRid} (${cur} aborts, blacklisted: ${[...botState._unbreakableRids].join(',')})`));
          } else if (debug) {
            console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}]   -> abort count for rid ${learnedRid} = ${cur}/3 (not yet blacklisted)`));
          }
        }
        const after = world.get(tkey);
        // Always log first few + every 10th — silent failure is the #1 thing
        // users ask about when 30-consecutive-aborts fires.
        if (consecutiveFailures <= 3 || consecutiveFailures % 10 === 0) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] ${stuckAborted ? 'ABORTED (no-progress)' : 'FAILED'} target=(${target.x},${target.y},${target.z}) name=${targetName || '?'} rid=${after?.runtimeId ?? punchedRid ?? '?'} dist=${dist} held=${botState.heldItem?.network_id ?? '?'} bareHands=${bareHands} (consec ${consecutiveFailures})`));
        } else if (debug) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}]   -> ${stuckAborted ? 'ABORTED' : 'FAILED'} (rid=${after?.runtimeId ?? punchedRid ?? '?'}, ${consecutiveFailures} consecutive)`));
        }
      }
      // On confirmed break, reset the per-rid abort counter — that rid is breakable.
      if (confirmed && learnedRid != null && botState._abortCountByRid?.has(learnedRid)) {
        botState._abortCountByRid.delete(learnedRid);
      }

      // FAST BAIL for protected/shadow-banned zones: if we hit 5 consecutive
      // no-echo aborts BEFORE the first successful break, the server is silently
      // dropping our block-action packets (claim protection, anti-cheat auto-mine
      // detection, or chunk subscription never resolved). Continuing to thrash
      // through 30 aborts wastes ~45 s — exit immediately so the outer cycle
      // /rtp's us to a fresh chunk. Once a break succeeds, this fast bail is
      // disabled (consecutiveFailures is reset on success anyway) and we fall
      // through to the normal 30-abort threshold for genuinely-exhausted terrain.
      if (broken === 0 && stuckAborted && consecutiveFailures >= 5) {
        console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] 5 consecutive no-echo aborts with 0 breaks — likely protected/anti-cheat zone, bailing fast (/rtp via cycle loop)`));
        botState._breakStuckExit = true;
        botState._protectedZoneSuspected = true;
        break;
      }

      // Chat-driven bail: if the server printed a protection / anti-cheat
      // message anywhere in the phase, abort regardless of break count.
      if (botState._protectedZoneSuspected) {
        console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] Protected-zone chat detected — bailing break phase (/rtp via cycle loop)`));
        botState._breakStuckExit = true;
        break;
      }

      // If we hit 30 consecutive aborts the bot is most likely stuck in a region with no
      // breakable terrain in reach (protected claim, pocket of air, etc). EXIT the break
      // phase so the caller can run PLACE on whatever the bot already broke this pass,
      // then trigger /rtp from the cycle loop (which already handles fresh teleport +
      // state reset between cycles). This preserves BREAK → PLACE → /rtp ordering and
      // ensures place always runs after a break attempt, even when the chunk was bad.
      if (consecutiveFailures >= 30) {
        console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] 30 consecutive aborts — exiting break phase (caller will run PLACE then /rtp)`));
        // Flag so the caller knows this was a stuck-exit (vs reaching succeed target),
        // useful if any caller wants to skip place — current cycles do not.
        botState._breakStuckExit = true;
        break;
      }

      if (interAttemptDelayMs > 0) {
        await sleep(interAttemptDelayMs);
      }
    }
  } finally {
    botState.blockFarmInProgress = false;
    if (typeof botState.setForceOnGround === 'function') botState.setForceOnGround(false);
    try { client.removeListener('text', onProtectionText); } catch (_) {}
  }

  console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Block farm: broke ${broken} blocks (attempted ${attempted.size})`));
  return broken;
}

// ---- Place phase ----
function findPlaceableInventory(botState) {
  // Use the cached inventory_content from the bot's main inventory window.
  // Slot 9..35 = main inventory, 0..8 = hotbar (the typical Bedrock layout).
  const inv = botState.inventoryCache && botState.inventoryCache.get('inventory');
  if (!Array.isArray(inv)) return [];
  const out = [];
  for (let i = 0; i < inv.length; i++) {
    const it = inv[i];
    if (!it) continue;
    const count = it.count ?? it.stack_size ?? 0;
    if (!count) continue;
    if (!it.network_id && it.network_id !== 0) continue;
    if (!it.stack_id) continue;
    out.push({ slot: i, item: it });
  }
  return out;
}

async function runPlacePhase(botState, client, opts = {}) {
  const { radius = 4, maxAttempts = 40, debug = false } = opts;
  if (botState.isShuttingDown || botState.isRestarting) return 0;
  const eid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : (client.entityId?.toString() || '0');
  const inv = findPlaceableInventory(botState);
  if (inv.length === 0) {
    if (debug) console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] No placeable items in inventory`));
    return 0;
  }
  const world = botState.world;
  const placed = [];
  let attempts = 0;

  for (const { slot, item } of inv) {
    if (attempts >= maxAttempts) break;
    if (botState.isShuttingDown || botState.isRestarting) break;

    // Find an air position adjacent to a solid block in the world map
    let target = null;
    let face = 1; // place on top by default
    for (const [k, entry] of world.entries()) {
      if (!entry || !entry.name) continue;
      if (AIR_NAMES.has(entry.name) || AIR_NAMES.has('minecraft:' + entry.name)) continue;
      const p = unkey(k);
      if (botState.pos && manhattan(p, botState.pos) > radius) continue;
      const above = { x: p.x, y: p.y + 1, z: p.z };
      const aboveEntry = world.get(key(above.x, above.y, above.z));
      const aboveName = aboveEntry?.name;
      if (!aboveName || AIR_NAMES.has(aboveName) || AIR_NAMES.has('minecraft:' + aboveName)) {
        target = p;
        face = 1;
        break;
      }
    }
    if (target) {
      // Look at the block and swing arm so the place packet looks natural.
      lookAt(botState, target);
    }
    if (!target) {
      if (debug) console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] No air-on-solid spot to place item`));
      break;
    }

    // Determine which hotbar slot the item is in. In Bedrock the unified
    // hotbar_and_inventory container is 0..35 where 0..8 are the hotbar.
    // If the item is in slots 9..35, swap it to hotbar slot 0 first.
    let hotbarSlot = slot;
    if (slot > 8) {
      try {
        client.queue('item_stack_request', {
          requests: [{
            request_id: -7000 - attempts,
            actions: [{
              type_id: 'swap',
              source: { slot_type: { container_id: 'hotbar_and_inventory' }, slot, stack_id: item.stack_id },
              destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: 0, stack_id: 0 }
            }],
            custom_names: [],
            cause: -1,
          }]
        });
      } catch (_) {}
      hotbarSlot = 0;
      await sleep(150);
    }

    // Tell the server which hotbar slot is now selected, swing arm, then place.
    selectHotbarSlot(client, eid, hotbarSlot, item);
    sendSwingArm(client, eid);
    await sleep(150);

    // Build and send inventory_transaction item_use click_block. Position is the
    // block we're clicking ON; click_pos is a FRACTIONAL OFFSET (0..1) within
    // that block, NOT absolute world coords. Face is fixed at 1 (top) here so
    // the offset is (0.5, 1.0, 0.5) — center of the top face.
    const placePos = target;
    const clickPos = { x: 0.5, y: 1.0, z: 0.5 };
    const playerPos = botState.pos ? { x: botState.pos.x, y: botState.pos.y, z: botState.pos.z } : { x: placePos.x + 0.5, y: placePos.y + 1, z: placePos.z + 0.5 };
    try {
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_block',
            trigger_type: 'player_input',
            block_position: { x: placePos.x, y: placePos.y, z: placePos.z },
            face,
            hotbar_slot: hotbarSlot,
            held_item: {
              network_id: item.network_id,
              count: item.count ?? 1,
              metadata: item.metadata ?? 0,
              has_stack_id: 1,
              stack_id: item.stack_id,
              block_runtime_id: item.block_runtime_id ?? 0,
              extra: item.extra ?? { has_nbt: 0, can_place_on: [], can_destroy: [] }
            },
            player_pos: playerPos,
            click_pos: clickPos,
            block_runtime_id: 0,
            client_prediction: 'success',
            client_cooldown_state: 0,
          }
        }
      });
    } catch (err) {
      if (debug) console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] place packet error: ${err.message}`));
    }
    placed.push({ pos: placePos, slot });
    attempts++;
    await sleep(300);
  }

  console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Place phase: placed ${placed.length} blocks`));
  return placed.length;
}

// ---- Totem helpers ----
// On Donut SMP, totem of undying ships as network_id 607 from the /shop GUI.
const TOTEM_NID = 607;
function countTotemsInInventory(botState) {
  const inv = botState && botState.inventoryCache && botState.inventoryCache.get('inventory');
  if (!Array.isArray(inv)) return 0;
  let total = 0;
  for (const it of inv) {
    if (it && it.network_id === TOTEM_NID) total += (it.count ?? 1);
  }
  return total;
}

// ---- Totem buy phase ----
// /shop -> slot 13 (gear category) -> slot 13 (totem of undying)
// -> slot 23 (confirm purchase) x5 -> /sell
//
// IMPORTANT: this uses the SAME packet structure as the end-stone /shop flow
// (`type_id: 'place'` from container→container) because the take→cursor
// variant doesn't navigate Donut's nested shop menus reliably.
//
// On success we set `botState.totemBuyCompleted = true` AND return `true`.
// We only return `true` if at least one confirm click landed on a real item
// (slot 23 had stack_id + network_id when clicked). The caller persists.
async function runTotemBuyPhase(botState, client, opts = {}) {
  const { debug = false } = opts;
  const bn = botState.botNumber;
  if (botState.isShuttingDown || botState.isRestarting) return false;
  // NOTE: we deliberately DON'T early-return on `totemBuyCompleted` here.
  // If the bot already has totems on hand (e.g. previous /sell silently
  // failed) we still want to /sell them. The caller does the gating for
  // the buy-step.

  // ---- Step 0: scan inventory for totems already on hand. If we already
  //              have totems, skip the entire /shop buy step and go straight
  //              to /sell. ----
  const existingTotems = countTotemsInInventory(botState);
  if (existingTotems > 0) {
    console.log(chalk.cyan(`[Totem] [Bot ${bn}] Found ${existingTotems} totem(s) already in inventory — running /sell workflow`));
    const sellOk = await runSellInventoryWorkflow(botState, client, bn);
    if (sellOk) {
      botState.totemBuyCompleted = true;
      console.log(chalk.green(`[Totem] [Bot ${bn}] Totem /sell SUCCESS (had ${existingTotems})`));
      return true;
    }
    console.log(chalk.yellow(`[Totem] [Bot ${bn}] Totem /sell FAILED — will retry next cycle`));
    return false;
  }

  console.log(chalk.cyan(`[Totem] [Bot ${bn}] Totem buy phase: opening /shop`));

  // ---- NBT dumper: print every non-empty slot for a GUI snapshot ----
  const nbtTextLines = (it) => {
    if (!it) return [];
    const out = [];
    const NBT_TYPE_TAGS = new Set(['byte','short','int','long','float','double','string','compound','list','byteArray','intArray','longArray','end']);
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      if (typeof node !== 'object') return;
      if (typeof node.type === 'string' && 'value' in node) {
        if (node.type === 'string' && typeof node.value === 'string') {
          if (!NBT_TYPE_TAGS.has(node.value)) out.push(node.value);
        } else if (typeof node.value === 'object') {
          walk(node.value);
        }
        return;
      }
      for (const v of Object.values(node)) walk(v);
    };
    const extra = it.extra || it;
    if (extra && extra.nbt) walk(extra.nbt);
    if (it.nbt) walk(it.nbt);
    return out;
  };
  const describeSlot = (it) => {
    if (!it || !it.network_id) return '(empty)';
    const parts = [`nid=${it.network_id}`, `stack_id=${it.stack_id ?? '?'}`, `count=${it.count ?? 1}`];
    const id = (it.name || it.identifier || '').toString();
    if (id) parts.push(`id="${id}"`);
    const lines = nbtTextLines(it).filter(Boolean);
    if (lines.length) {
      const cleaned = lines.map(l => l.replace(/§./g, '').trim()).filter(l => l && l.length < 80);
      if (cleaned[0]) parts.push(`name="${cleaned[0]}"`);
      const lore = cleaned.slice(1, 4).join(' | ');
      if (lore) parts.push(`lore="${lore}"`);
    }
    return parts.join(' | ');
  };
  const dumpGui = (label, windowId, items) => {
    console.log(chalk.cyan(`[Totem] [Bot ${bn}] [GUI dump: ${label}] win=${windowId} slots=${items.length}`));
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.network_id) continue;
      console.log(chalk.gray(`[Totem] [Bot ${bn}]   slot${i.toString().padStart(2,' ')} = ${describeSlot(it)}`));
    }
  };

  // ---- GUI signature: window_id + concatenated (slot,nid,stack_id) for the
  //      "interesting" slots so we can tell two GUI states apart. Donut
  //      replays the same window's inventory_content multiple times during a
  //      menu transition; if we just resolve on the first arrival we end up
  //      clicking the OLD menu. ----
  const guiSignature = (windowId, items) => {
    if (!Array.isArray(items)) return `${windowId}|<no-items>`;
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.network_id) continue;
      parts.push(`${i}:${it.network_id}:${it.stack_id ?? 0}`);
    }
    return `${windowId}|${parts.join(',')}`;
  };

  // Wait for the next inventory_content that represents a *different* GUI
  // state than `prevSig`. After the first matching packet we keep listening
  // for `settleMs` more in case Donut sends a follow-up refresh — we take
  // the LAST one before returning. Returns { windowId, items, sig } or null.
  const waitForGuiChange = (prevSig, timeoutMs, settleMs = 600, minSlots = 27) => new Promise((resolve) => {
    let done = false;
    let latest = null;
    let settleTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      client.removeListener('inventory_content', onContent);
      if (settleTimer) clearTimeout(settleTimer);
      resolve(latest);
    };
    const onContent = (packet) => {
      if (done || !packet) return;
      const wid = packet.window_id;
      if (wid === 'inventory' || wid === 'armor' || wid === 'offhand') return;
      const items = packet.input || packet.contents || [];
      if (!Array.isArray(items) || items.length < minSlots) return;
      const sig = guiSignature(wid, items);
      if (sig === prevSig) return; // same GUI state — keep waiting
      latest = { windowId: wid, items, sig };
      // (Re)arm settle timer so any follow-up refresh wins.
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, settleMs);
    };
    client.on('inventory_content', onContent);
    setTimeout(() => {
      if (done) return;
      done = true;
      client.removeListener('inventory_content', onContent);
      if (settleTimer) clearTimeout(settleTimer);
      resolve(latest); // may be null if nothing arrived
    }, timeoutMs);
  });

  // ---- Track every window the server opens for us so we can close them
  //      ALL in reverse at the end of the buy phase. Donut keeps its menu
  //      stack server-side and /sell silently no-ops if any of the parent
  //      windows are still considered open. ----
  const openedWindows = new Set();
  const onAnyContainerOpen = (pkt) => {
    if (!pkt) return;
    const wid = pkt.window_id;
    if (wid === undefined || wid === null) return;
    if (wid === 'inventory' || wid === 'armor' || wid === 'offhand' || wid === 'ui' || wid === 'hotbar') return;
    openedWindows.add(wid);
  };
  try { client.on('container_open', onAnyContainerOpen); } catch (_) {}

  // ---- Open /shop ----
  botState.sendChatCommand(client, '/shop');
  const shopGui = await waitForGuiChange('<none>', 25000, 800);
  if (!shopGui) {
    console.log(chalk.yellow(`[Totem] [Bot ${bn}] /shop GUI did not open`));
    try { client.removeListener('container_open', onAnyContainerOpen); } catch (_) {}
    return false;
  }
  openedWindows.add(shopGui.windowId);
  dumpGui('/shop main', shopGui.windowId, shopGui.items);
  await sleep(700); // let any trailing refresh settle

  // ---- End-stone-style click: source=container[slot] → destination=container[other slot] ----
  let clickSeq = 0;
  const clickSlot = (slotIdx, items, label) => {
    const it = items[slotIdx];
    if (!it || !it.stack_id || !it.network_id) {
      console.log(chalk.yellow(`[Totem] [Bot ${bn}] Empty slot ${slotIdx} (${label}) — abort`));
      return false;
    }
    const destSlot = slotIdx === 0 ? 1 : 0;
    clickSeq++;
    const req = -9000 - clickSeq;
    try {
      client.queue('item_stack_request', {
        requests: [{
          request_id: req,
          actions: [{
            type_id: 'place',
            count: 1,
            source: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: slotIdx, stack_id: it.stack_id },
            destination: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: destSlot, stack_id: 0 },
          }],
          custom_names: [],
          cause: -1,
        }],
      });
    } catch (e) {
      console.log(chalk.red(`[Totem] [Bot ${bn}] click slot ${slotIdx} (${label}) packet error: ${e.message}`));
      return false;
    }
    console.log(chalk.gray(`[Totem] [Bot ${bn}] clicked slot ${slotIdx} (${label}) req=${req} -> dest=${destSlot} | clicked=${describeSlot(it)}`));
    return true;
  };

  // ---- Step 1: click slot 13 (gear category) — wait for menu to CHANGE ----
  if (!clickSlot(13, shopGui.items, 'gear category')) return false;
  const gearGui = await waitForGuiChange(shopGui.sig, 25000, 800);
  if (!gearGui) {
    console.log(chalk.yellow(`[Totem] [Bot ${bn}] Gear-category GUI did not appear (no GUI change within 10s)`));
    return false;
  }
  openedWindows.add(gearGui.windowId);
  dumpGui('gear category', gearGui.windowId, gearGui.items);
  await sleep(900);

  // ---- Step 2: click slot 13 (totem of undying) — wait for buy menu ----
  if (!clickSlot(13, gearGui.items, 'totem item')) return false;
  const totemBuyGui = await waitForGuiChange(gearGui.sig, 25000, 800);
  if (!totemBuyGui) {
    console.log(chalk.yellow(`[Totem] [Bot ${bn}] Totem-buy GUI did not appear (no GUI change within 10s)`));
    return false;
  }
  openedWindows.add(totemBuyGui.windowId);
  dumpGui('totem buy menu', totemBuyGui.windowId, totemBuyGui.items);
  await sleep(900);

  // ---- Step 3: click slot 23 (confirm) up to 5 times. Each click should
  //              deduct $$ and add a totem to inventory. We re-read the GUI
  //              between clicks so we always have a fresh stack_id. ----
  let lastItems = totemBuyGui.items;
  let lastWin = totemBuyGui.windowId;
  let lastSig = totemBuyGui.sig;
  let confirmedClicks = 0;
  for (let i = 0; i < 5; i++) {
    if (botState.isShuttingDown || botState.isRestarting) break;
    const slot23 = lastItems[23];
    if (!slot23 || !slot23.network_id) {
      console.log(chalk.yellow(`[Totem] [Bot ${bn}] confirm click ${i + 1}/5: slot 23 is EMPTY — stopping`));
      break;
    }
    console.log(chalk.cyan(`[Totem] [Bot ${bn}] confirm click ${i + 1}/5 -> slot23=${describeSlot(slot23)}`));
    if (!clickSlot(23, lastItems, `confirm-${i + 1}`)) break;
    confirmedClicks++;
    // Wait for the GUI to refresh (server bumps stack_ids after each purchase).
    // If it doesn't change within 4s, keep the old snapshot and try again.
    const refreshed = await waitForGuiChange(lastSig, 15000, 600);
    if (refreshed) {
      lastItems = refreshed.items;
      lastWin = refreshed.windowId;
      lastSig = refreshed.sig;
    }
    await sleep(900);
  }
  console.log(chalk.cyan(`[Totem] [Bot ${bn}] confirm clicks landed: ${confirmedClicks}/5`));

  // Stop tracking new opens for the rest of the function.
  try { client.removeListener('container_open', onAnyContainerOpen); } catch (_) {}

  if (confirmedClicks === 0) {
    console.log(chalk.red(`[Totem] [Bot ${bn}] No confirm clicks landed — treating as FAILURE (no DB persist)`));
    await closeAllOpenedWindows(client, bn, openedWindows);
    return false;
  }

  // ---- Close EVERY window we opened, in reverse, with two packet variants ----
  // Donut's /shop is a 3-deep menu stack (main → category → buy-confirm).
  // Closing only the leaf window leaves the parents server-side, which
  // silently no-ops any subsequent /sell. We close every tracked window in
  // reverse order, sending both `server: false` and `server: true` for each
  // (different server builds expect different sides), then a final settle.
  await closeAllOpenedWindows(client, bn, openedWindows);

  // ---- Step 4: /sell to convert totems → money ----
  const sellOk = await runSellInventoryWorkflow(botState, client, bn);
  if (!sellOk) {
    console.log(chalk.yellow(`[Totem] [Bot ${bn}] buy succeeded but /sell FAILED — not persisting`));
    return false;
  }

  botState.totemBuyCompleted = true;
  console.log(chalk.green(`[Totem] [Bot ${bn}] Totem buy/sell SUCCESS (${confirmedClicks} purchases)`));
  return true;
}

// Close every window in a Set in REVERSE order with BOTH packet variants.
// We try `server: false` first (client-initiated close, the common case)
// then `server: true` (acknowledgement of a server-initiated close, used
// by some plugin menus). 250ms between each packet so the server can
// process them in order. Final 2s settle once all done.
async function closeAllOpenedWindows(client, bn, openedWindows) {
  const winIds = Array.from(openedWindows).reverse();
  if (winIds.length === 0) {
    console.log(chalk.gray(`[Totem] [Bot ${bn}] no open windows to close`));
    return;
  }
  console.log(chalk.gray(`[Totem] [Bot ${bn}] closing ${winIds.length} window(s) in reverse: ${winIds.join(', ')}`));
  for (const wid of winIds) {
    for (const serverFlag of [false, true]) {
      try {
        client.queue('container_close', { window_id: wid, server: serverFlag });
        console.log(chalk.gray(`[Totem] [Bot ${bn}]   → container_close window_id=${wid} server=${serverFlag}`));
      } catch (e) {
        console.log(chalk.yellow(`[Totem] [Bot ${bn}]   ✗ container_close window_id=${wid} server=${serverFlag} error: ${e.message}`));
      }
      await sleep(250);
    }
  }
  // Final settle so Donut fully drains its menu stack before /sell.
  await sleep(2000);
}

// ---- /sell workflow with retry (mirrors legacy ready-workflow flow) ----
// Single attempt:
//   1. /sell
//   2. wait for container_open with window_id='first'
//   3. call botState.putAllInventoryIntoSellGui(...)
//   4. wait for chat '+$' confirmation
// Wrapped in a retry loop (max 3) — between attempts we send a defensive
// container_close + extra sleep in case Donut still considers a prior shop
// window open (which silently swallows /sell).
async function runSellInventoryWorkflow(botState, client, bn, opts = {}) {
  const maxAttempts = Math.max(1, opts.maxAttempts || 3);

  // Snapshot once — we'll re-snapshot inside the loop in case inventory
  // changed (it shouldn't between /sell retries, but be safe).
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (botState.isShuttingDown || botState.isRestarting) return false;

    const invSnapshot = botState.inventoryCache && botState.inventoryCache.get('inventory');
    const nonEmptyCount = Array.isArray(invSnapshot)
      ? invSnapshot.filter(it => it && it.network_id && (it.count ?? 0) > 0).length
      : 0;
    if (nonEmptyCount === 0) {
      console.log(chalk.yellow(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: inventory empty — nothing to sell`));
      return false;
    }

    let confirmed = false;
    let moved = false;
    let sellWindowId = null;
    // Log EVERY container_open + container_close so we can see exactly
    // what the server is emitting in response to /sell (or not).
    const onContainerOpen = (pkt) => {
      if (!pkt) return;
      console.log(chalk.gray(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: ←container_open window_id=${pkt.window_id} type=${pkt.window_type ?? pkt.type ?? '?'} pos=(${pkt.position?.x ?? '?'},${pkt.position?.y ?? '?'},${pkt.position?.z ?? '?'})`));
      // Accept ANY container_open that's not the player's own inventory/UI —
      // some Donut menus use numeric ids instead of 'first'. We grab the
      // first non-trivial window we see during this attempt.
      const ignored = new Set(['inventory', 'armor', 'offhand', 'ui', 'hotbar']);
      if (ignored.has(pkt.window_id)) return;
      if (sellWindowId !== null) return;
      sellWindowId = pkt.window_id;
      console.log(chalk.cyan(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: GUI opened (window=${pkt.window_id}) — moving ${nonEmptyCount} item stack(s) in`));
      try {
        botState.putAllInventoryIntoSellGui(client, pkt.window_id, invSnapshot);
        moved = true;
      } catch (e) {
        console.log(chalk.red(`[Totem] [Bot ${bn}] /sell: putAllInventoryIntoSellGui error: ${e.message}`));
      }
    };
    const onContainerClose = (pkt) => {
      if (!pkt) return;
      console.log(chalk.gray(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: ←container_close window_id=${pkt.window_id} server=${pkt.server}`));
    };
    const onInvContent = (pkt) => {
      if (!pkt) return;
      const wid = pkt.window_id;
      // Only log "interesting" inventory_content packets — skip player's own
      // inventory updates that flood the wire.
      const ignored = new Set(['inventory', 'armor', 'offhand', 'ui', 'hotbar']);
      if (ignored.has(wid)) return;
      const items = pkt.input || pkt.contents || [];
      const nonEmpty = Array.isArray(items) ? items.filter(it => it && it.network_id).length : 0;
      console.log(chalk.gray(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: ←inventory_content window_id=${wid} slots=${items.length} nonEmpty=${nonEmpty}`));

      // Fallback: in working sell-only logs the `inventory_content` for the
      // sell GUI arrives BEFORE `container_open` (UDP reorder). If we get a
      // 27+slot inventory_content for a non-player window and we haven't
      // detected the GUI yet, treat THIS as the GUI-opening signal and move
      // items in. Without this fallback we lose the sell flow whenever the
      // container_open packet is dropped/reordered out of our wait window.
      if (sellWindowId !== null) return;
      if (!Array.isArray(items) || items.length < 27) return;
      sellWindowId = wid;
      console.log(chalk.cyan(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: GUI inferred from inventory_content (window=${wid}) — moving ${nonEmptyCount} item stack(s) in`));
      try {
        botState.putAllInventoryIntoSellGui(client, wid, invSnapshot);
        moved = true;
      } catch (e) {
        console.log(chalk.red(`[Totem] [Bot ${bn}] /sell: putAllInventoryIntoSellGui (inv-content path) error: ${e.message}`));
      }
    };
    const onText = (pkt) => {
      const msg = (pkt && (pkt.message || pkt.parameters?.join?.(' ') || '')).toString();
      if (!msg) return;
      // Log ANY chat that arrives during the /sell window so we can see if
      // the server is saying "close your menu first" or similar.
      const trimmed = msg.trim().slice(0, 200);
      if (trimmed) console.log(chalk.gray(`[Totem] [Bot ${bn}] /sell chat: "${trimmed}"`));
      if (/\+\$\d/.test(msg) || /sold/i.test(msg)) {
        console.log(chalk.green(`[Totem] [Bot ${bn}] /sell: confirmation matched: "${trimmed}"`));
        confirmed = true;
      }
    };

    client.on('container_open', onContainerOpen);
    client.on('container_close', onContainerClose);
    client.on('inventory_content', onInvContent);
    client.on('text', onText);

    botState.performingSellPrep = false;
    botState.awaitingSellGui = true;
    botState.awaitingSellResult = true;

    // On retries, send fresh container_close packets for common Donut shop
    // window ids in case the prior shop state is still wedged server-side.
    // We blast every plausible window id with both `server: false` and
    // `server: true` to maximise our chances of clearing the menu stack.
    if (attempt > 1) {
      console.log(chalk.gray(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: defensive multi-close + 2.5s settle`));
      for (const wid of [0, 1, 2, 3, 4, 'first']) {
        for (const serverFlag of [false, true]) {
          try { client.queue('container_close', { window_id: wid, server: serverFlag }); } catch (_) {}
        }
      }
      await sleep(2500);
    }

    console.log(chalk.cyan(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: sending /sell`));
    try { botState.sendChatCommand(client, '/sell'); } catch (_) {}

    // Wait up to 8s for container_open + chat confirmation.
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (confirmed) break;
      await sleep(150);
    }

    try { client.removeListener('container_open', onContainerOpen); } catch (_) {}
    try { client.removeListener('container_close', onContainerClose); } catch (_) {}
    try { client.removeListener('inventory_content', onInvContent); } catch (_) {}
    try { client.removeListener('text', onText); } catch (_) {}
    botState.awaitingSellGui = false;
    botState.awaitingSellResult = false;

    if (moved && confirmed) return true;
    if (moved && !confirmed) {
      console.log(chalk.yellow(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: items moved but no '+$' chat seen — assuming success`));
      return true;
    }
    // Neither moved nor confirmed — retry.
    console.log(chalk.yellow(`[Totem] [Bot ${bn}] /sell attempt ${attempt}/${maxAttempts}: container_open with window='first' never arrived${attempt < maxAttempts ? ' — retrying' : ''}`));
    if (attempt < maxAttempts) await sleep(2000);
  }

  console.log(chalk.red(`[Totem] [Bot ${bn}] /sell FAILED after ${maxAttempts} attempts`));
  return false;
}

// ---- DEBUG_PLACE: End-stone buy & place-in-all-directions test ----
//
// Workflow:
//   1. Check inventory for end stone. If none:
//      a. /shop  → wait for GUI
//      b. Click slot 11 (END category)
//      c. Click slot 11 (End Stone item)
//      d. Click slot 17 (quantity = 64)
//      e. Click slot 23 (confirm)
//      f. Close window, wait for inventory_content
//   2. Verify end stone is now present in inventory.
//   3. For each of the 6 cardinal directions adjacent to the bot, try to
//      place end stone if that space is empty. Uses the same packet shape
//      as runPlacePhase.
async function runEndStonePlaceTest(botState, client, opts = {}) {
  const { debug = false } = opts;
  const bn = botState.botNumber;
  if (botState.isShuttingDown || botState.isRestarting) return false;

  // ---- Diagnostic: confirm our protocol.json patch is in effect ----
  // If `client_cooldown_state` is missing from TransactionUseItem the server's
  // parser will desync by one byte and silently reject all placements.
  try {
    const mc = require('minecraft-data')('bedrock_1.26.0');
    const useItem = mc?.protocol?.types?.TransactionUseItem;
    let hasCooldown = false;
    if (Array.isArray(useItem) && Array.isArray(useItem[1])) {
      hasCooldown = useItem[1].some(f => f && f.name === 'client_cooldown_state');
    }
    console.log(chalk.cyan(`[Place] [Bot ${bn}] Protocol schema check: TransactionUseItem.client_cooldown_state = ${hasCooldown ? '✓ PATCHED' : '✗ MISSING — schema patch not loaded, restart pm2'}`));
  } catch (e) {
    console.log(chalk.yellow(`[Place] [Bot ${bn}] Could not verify schema patch: ${e.message}`));
  }

  // ---- Listen for server "denied" / region-protection / not-enough-money chat ----
  // DonutSMP and similar servers usually push a text packet when you try to
  // place in a protected area OR when /shop confirm fails for lack of funds.
  // Capture both for the duration of this test.
  const protectionMessages = [];
  const placeState = { noMoney: false };
  const onText = (pkt) => {
    if (!pkt) return;
    const msg = (pkt.message || pkt.source_name || '').toString();
    const lower = msg.toLowerCase();
    if (/not\s+enough\s+(money|coin|balance|funds)|insufficient\s+(money|funds|balance|coin)|can'?t\s+afford|cannot\s+afford|too\s+poor|don'?t\s+have\s+enough\s+money/.test(lower)) {
      placeState.noMoney = true;
      console.log(chalk.red(`[Place] [Bot ${bn}] [chat:not-enough-money] ${msg}`));
      return;
    }
    if (lower.includes("can't") || lower.includes('cannot') || lower.includes('denied') || lower.includes('protected') || lower.includes('claim') || lower.includes('region') || lower.includes('permission') || lower.includes('build')) {
      protectionMessages.push(msg);
      console.log(chalk.red(`[Place] [Bot ${bn}] [server msg] ${msg}`));
    }
  };
  try { client.on('text', onText); } catch (_) {}

  // Helper: blast container_close for every common Donut window id so the
  // server unwinds the menu stack before we ship player_action packets. The
  // server silently drops start_break/place_block/swing_arm while ANY window
  // is open server-side, which is the root cause behind "purchased pickaxe
  // but break phase fails forever" — the /shop or /ah listing window stays
  // open even after a successful single-window close.
  const blastClose = async () => {
    try {
      const widSet = new Set();
      for (let i = 0; i <= 20; i++) widSet.add(i);
      widSet.add('first');
      for (const wid of widSet) {
        for (const serverFlag of [false, true]) {
          try { client.queue('container_close', { window_id: wid, server: serverFlag }); } catch (_) {}
        }
      }
      await sleep(600);
    } catch (_) {}
  };

  // End stone identifier: in Bedrock the server returns items with empty `name`
  // strings and identifies them by network_id + block_runtime_id. nid=121 is
  // end_stone. We also accept the name string as a fallback.
  const END_STONE_NETWORK_ID = 121;
  const END_STONE_BRID = 5815;
  const isEndStone = (it) => {
    if (!it) return false;
    if (it.network_id === END_STONE_NETWORK_ID) return true;
    if (it.block_runtime_id === END_STONE_BRID) return true;
    const nm = String(it.name || it.identifier || '').toLowerCase().replace(/^minecraft:/, '');
    return nm === 'end_stone';
  };

  let _lastFindEndStoneCount = -1;
  const findEndStone = (verbose = false) => {
    if (!botState.inventoryCache) return null;
    const candidates = ['inventory', ...botState.inventoryCache.keys()];
    const seen = new Set();
    for (const wid of candidates) {
      if (seen.has(wid)) continue;
      seen.add(wid);
      const inv = botState.inventoryCache.get(wid);
      if (!Array.isArray(inv)) continue;
      for (let i = 0; i < inv.length; i++) {
        const it = inv[i];
        if (!it) continue;
        const count = it.count ?? it.stack_size ?? 0;
        if (!count) continue;
        if (isEndStone(it)) {
          if (debug && (verbose || count !== _lastFindEndStoneCount)) {
            console.log(chalk.gray(`[Place] [Bot ${bn}] findEndStone: window="${wid}" slot=${i} nid=${it.network_id} brid=${it.block_runtime_id} count=${count} stack_id=${it.stack_id}`));
            _lastFindEndStoneCount = count;
          }
          return { slot: i, item: it, window: wid };
        }
      }
    }
    return null;
  };

  // Helper: deep-walk an NBT compound and pull strings (display name + lore).
  // bedrock-protocol returns nbt as either { type, name, value } or a plain
  // object, depending on the version. We handle both.
  const extractNbtText = (nbt) => {
    if (!nbt) return { name: '', lore: [], raw: null };
    const walk = (node) => {
      if (node == null) return node;
      if (Array.isArray(node)) return node.map(walk);
      if (typeof node === 'object') {
        // tag-style: { type, name, value }
        if ('value' in node && 'type' in node) return walk(node.value);
        const out = {};
        for (const k of Object.keys(node)) out[k] = walk(node[k]);
        return out;
      }
      return node;
    };
    let flat;
    try { flat = walk(nbt); } catch (_) { flat = nbt; }
    const display = flat?.display || {};
    const name = typeof display.Name === 'string' ? display.Name : '';
    let lore = display.Lore;
    if (Array.isArray(lore)) lore = lore.map(String);
    else if (typeof lore === 'string') lore = [lore];
    else lore = [];
    // Strip §-codes for readability.
    const strip = (s) => String(s || '').replace(/§./g, '').trim();
    return { name: strip(name), lore: lore.map(strip), raw: flat };
  };

  // Helper: rich "NBT" dump for a GUI's items array. Prints only non-empty slots.
  const dumpItems = (items, label) => {
    const lines = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it) continue;
      const count = it.count ?? it.stack_size ?? 0;
      const nid = it.network_id;
      if (!nid && nid !== 0) continue;
      if (!count && !it.stack_id) continue;
      const name = (it.name || it.identifier || '').toString().replace(/^minecraft:/, '');
      const brid = it.block_runtime_id ?? 0;
      const sid = it.stack_id ?? 0;
      const hasNbt = it?.extra?.has_nbt;
      const nbtInfo = hasNbt ? extractNbtText(it.extra.nbt) : null;
      const displayName = nbtInfo?.name || '';
      const lore = nbtInfo?.lore || [];
      let header = `    [${i.toString().padStart(2, ' ')}] nid=${nid} name="${name}" brid=${brid} count=${count} stack_id=${sid}`;
      if (displayName) header += ` display="${displayName}"`;
      lines.push(header);
      if (lore.length) {
        for (const l of lore.slice(0, 4)) lines.push(`        lore: ${l}`);
        if (lore.length > 4) lines.push(`        lore: …(+${lore.length - 4} more)`);
      } else if (hasNbt && !displayName) {
        // Fall back to a one-line JSON dump of the raw NBT so user can see
        // whatever the server actually sent.
        try {
          let raw = JSON.stringify(nbtInfo?.raw);
          if (raw && raw.length > 240) raw = raw.slice(0, 237) + '…';
          lines.push(`        nbt_raw: ${raw}`);
        } catch (_) {}
      }
    }
    console.log(chalk.gray(`[Place] [Bot ${bn}] ${label} dump (${lines.length} non-empty / ${items.length} slots):`));
    if (lines.length === 0) console.log(chalk.gray(`    (all slots empty)`));
    else for (const l of lines) console.log(chalk.gray(l));
  };

  // Track container_open + container_close to see when the server actually
  // opens a new menu and what coordinates it's anchored at (sign GUIs and
  // chest GUIs both fire this).
  const containerEvents = [];
  const onContainerOpen = (pkt) => {
    if (!pkt) return;
    const summary = `[ContainerOpen] win=${pkt.window_id} type=${pkt.window_type} eid=${pkt.runtime_entity_id} @(${pkt.coordinates?.x},${pkt.coordinates?.y},${pkt.coordinates?.z})`;
    containerEvents.push(summary);
    console.log(chalk.gray(`[Place] [Bot ${bn}] ${summary}`));
  };
  const onContainerClose = (pkt) => {
    if (!pkt) return;
    const summary = `[ContainerClose] win=${pkt.window_id} type=${pkt.window_type} server=${pkt.server}`;
    containerEvents.push(summary);
    console.log(chalk.gray(`[Place] [Bot ${bn}] ${summary}`));
  };
  client.on('container_open', onContainerOpen);
  client.on('container_close', onContainerClose);
  const cleanupContainerListeners = () => {
    try { client.removeListener('container_open', onContainerOpen); } catch (_) {}
    try { client.removeListener('container_close', onContainerClose); } catch (_) {}
  };

  // Helper: wait for a non-player inventory_content packet (GUI open / refresh).
  // Event-driven: resolves `settleMs` after the first arrival (so back-to-back
  // refresh packets are all captured), or after `timeoutMs` if nothing arrives.
  // Resolves immediately on arrival even on laggy servers — the timeout only
  // matters when the server truly never responds.
  const waitForGui = (timeoutMs, minWaitMs = 0) => new Promise((resolve) => {
    let done = false;
    let latest = null;
    let settleTimer = null;
    let hardTimer = null;
    const start = Date.now();
    const settleMs = 400;
    const finish = () => {
      if (done) return;
      done = true;
      try { client.removeListener('inventory_content', onContent); } catch (_) {}
      if (settleTimer) clearTimeout(settleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve(latest);
    };
    const onContent = (packet) => {
      if (done || !packet) return;
      const wid = packet.window_id;
      if (wid === 'inventory' || wid === 'armor' || wid === 'offhand') return;
      const items = packet.input || packet.contents || [];
      if (items.length < 27) return;
      latest = { windowId: wid, items };
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        const remaining = (minWaitMs || 0) - (Date.now() - start);
        if (remaining > 0) {
          settleTimer = setTimeout(finish, remaining);
        } else {
          finish();
        }
      }, settleMs);
    };
    try { client.on('inventory_content', onContent); } catch (_) {}
    hardTimer = setTimeout(finish, Math.max(timeoutMs, minWaitMs));
  });

  // Helper: send an item_stack_request to "click" a slot in a fake-chest menu.
  // Uses a single `place` action (same shape as the existing TPA/AFK GUI
  // clickers) which the server interprets as a menu button-press for these
  // virtual GUIs. The "destination" is an adjacent free slot — the server
  // never actually moves the item, but the operation is enough to trigger
  // the menu navigation handler.
  let clickSeq = 0;
  const clickSlot = (slotIdx, items, label) => {
    const it = items[slotIdx];
    if (!it || !it.stack_id || !it.network_id) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] Empty slot ${slotIdx} (${label}) — abort`));
      return false;
    }
    // Pick a destination slot inside the same container that's *not* slotIdx.
    // Slot 0 is usually safe (top-left empty in DonutSMP menus).
    const destSlot = slotIdx === 0 ? 1 : 0;
    clickSeq++;
    try {
      client.queue('item_stack_request', {
        requests: [{
          request_id: -9000 - clickSeq,
          actions: [{
            type_id: 'place',
            count: 1,
            source: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: slotIdx, stack_id: it.stack_id },
            destination: { slot_type: { container_id: 'container', dynamic_container_id: undefined }, slot: destSlot, stack_id: 0 },
          }],
          custom_names: [],
          cause: -1,
        }],
      });
    } catch (e) {
      console.log(chalk.red(`[Place] [Bot ${bn}] click slot ${slotIdx} (${label}) packet error: ${e.message}`));
      return false;
    }
    if (debug) console.log(chalk.gray(`[Place] [Bot ${bn}] clicked slot ${slotIdx} (${label}) req=-${9000 + clickSeq} -> dest=${destSlot}`));
    return true;
  };

  // ---- Step 1: Buy end stone if we don't have any ----
  let stock = findEndStone();
  if (!stock) {
    console.log(chalk.cyan(`[Place] [Bot ${bn}] No end stone in inventory — opening /shop`));
    try { botState.sendChatCommand(client, '/shop'); } catch (_) {}
    const shopGui = await waitForGui(25000);
    if (!shopGui) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] /shop GUI did not open — aborting`));
      await blastClose();
      try { client.removeListener('text', onText); } catch (_) {}
      return false;
    }
    console.log(chalk.cyan(`[Place] [Bot ${bn}] /shop opened win=${shopGui.windowId} slots=${shopGui.items.length}`));
    await sleep(800);

    // Helper: get the freshest version of a window's items from the bot's cache.
    const freshItems = (winId, fallback) => {
      const cached = botState.inventoryCache?.get(winId);
      return (Array.isArray(cached) && cached.length >= 27) ? cached : fallback;
    };

    // Step A: Slot 11 = END category
    let items = freshItems(shopGui.windowId, shopGui.items);
    if (!clickSlot(11, items, 'END category')) { await blastClose(); try { client.removeListener('text', onText); } catch (_) {} return false; }
    let endGui = await waitForGui(15000, 2500);
    if (!endGui) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] END category GUI did not refresh — using cache`));
      endGui = { windowId: shopGui.windowId, items: freshItems(shopGui.windowId, items) };
    }
    console.log(chalk.cyan(`[Place] [Bot ${bn}] END category win=${endGui.windowId}`));
    await sleep(800);

    // Step B: Slot 11 = End Stone item
    items = freshItems(endGui.windowId, endGui.items);
    if (!clickSlot(11, items, 'End Stone')) { await blastClose(); try { client.removeListener('text', onText); } catch (_) {} return false; }
    let buyGui = await waitForGui(15000, 2500);
    if (!buyGui) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] End Stone buy GUI did not refresh — using cache`));
      buyGui = { windowId: endGui.windowId, items: freshItems(endGui.windowId, items) };
    }
    console.log(chalk.cyan(`[Place] [Bot ${bn}] End Stone buy win=${buyGui.windowId}`));
    await sleep(800);

    // Step C: Slot 17 = set qty to 64
    items = freshItems(buyGui.windowId, buyGui.items);
    if (!clickSlot(17, items, 'qty=64')) { await blastClose(); try { client.removeListener('text', onText); } catch (_) {} return false; }
    const qtyGui = await waitForGui(15000, 1500);
    const confirmItems = qtyGui ? qtyGui.items : freshItems(buyGui.windowId, buyGui.items);
    const confirmWin = qtyGui ? qtyGui.windowId : buyGui.windowId;
    console.log(chalk.cyan(`[Place] [Bot ${bn}] After qty=64 click win=${confirmWin}`));
    await sleep(500);

    // Step D: Slot 23 = confirm
    if (!clickSlot(23, confirmItems, 'confirm')) { await blastClose(); try { client.removeListener('text', onText); } catch (_) {} return false; }

    // Wait actively for end stone to land in the player inventory. The server
    // can send either inventory_content (full refresh) or inventory_slot
    // (single-slot update) — listen to both.
    const waitForEndStoneArrival = (timeoutMs) => new Promise((resolve) => {
      let done = false;
      const finish = (hit) => {
        if (done) return;
        done = true;
        try { client.removeListener('inventory_content', onContent); } catch (_) {}
        try { client.removeListener('inventory_slot', onSlot); } catch (_) {}
        resolve(hit);
      };
      const onContent = (pkt) => {
        if (!pkt) return;
        const wid = pkt.window_id;
        if (wid !== 'inventory' && wid !== 0) return;
        const items = pkt.input || pkt.contents || [];
        for (let i = 0; i < items.length; i++) {
          if (isEndStone(items[i])) {
            if (debug) console.log(chalk.gray(`[Place] [Bot ${bn}] inventory_content delivered end stone @slot=${i} count=${items[i].count}`));
            return finish({ via: 'content', slot: i, item: items[i] });
          }
        }
      };
      const onSlot = (pkt) => {
        if (!pkt) return;
        const wid = pkt.window_id;
        if (wid !== 'inventory' && wid !== 0) return;
        const it = pkt.item;
        if (isEndStone(it)) {
          if (debug) console.log(chalk.gray(`[Place] [Bot ${bn}] inventory_slot delivered end stone @slot=${pkt.slot} count=${it.count}`));
          return finish({ via: 'slot', slot: pkt.slot, item: it });
        }
      };
      client.on('inventory_content', onContent);
      client.on('inventory_slot', onSlot);
      setTimeout(() => finish(null), timeoutMs);
    });

    console.log(chalk.cyan(`[Place] [Bot ${bn}] Waiting for end stone to arrive in inventory…`));
    const arrival = await waitForEndStoneArrival(6000);
    if (arrival) {
      console.log(chalk.green(`[Place] [Bot ${bn}] End stone arrived via ${arrival.via} @slot=${arrival.slot}`));
    } else {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] No end stone arrival event in 6s — falling back to cache scan`));
    }
    await sleep(500);

    // Close ALL shop windows. Single-window close only unwinds the top of
    // the menu stack — leftover parents (main shop, END category, qty modal)
    // can stay open server-side and gate every subsequent player_action.
    await blastClose();

    // Early bail if the server told us we're broke. No point waiting for
    // end stone that will never come; just exit cleanly with all containers
    // closed so the caller can fall back to a different placeable block.
    if (placeState.noMoney) {
      console.log(chalk.red(`[Place] [Bot ${bn}] /shop reported not enough money — aborting end-stone purchase (containers blasted closed)`));
      try { client.removeListener('text', onText); } catch (_) {}
      return false;
    }

    // ---- Step 2: Verify ----
    stock = findEndStone();
    if (!stock) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] Bought end stone but inventory doesn't reflect it yet — retrying after 2s`));
      await sleep(2000);
      stock = findEndStone();
    }
    if (!stock) {
      console.log(chalk.red(`[Place] [Bot ${bn}] End stone not in inventory after purchase — aborting place test`));
      await blastClose();
      try { client.removeListener('text', onText); } catch (_) {}
      return false;
    }
    console.log(chalk.green(`[Place] [Bot ${bn}] End stone acquired — slot=${stock.slot} count=${stock.item.count}`));
  } else {
    console.log(chalk.cyan(`[Place] [Bot ${bn}] Already have end stone — slot=${stock.slot} count=${stock.item.count}`));
  }

  // ---- Step 3: Place end stone in all 6 cardinal directions ----
  // Always force the end stone to hotbar slot 0 and equip it via mob_equipment
  // so the server knows it's in our main hand before we send any click_block.
  const eid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : (client.entityId?.toString() || '0');
  let { slot, item } = stock;
  // Decide which hotbar slot to equip end stone into:
  //   - If end stone is already in a hotbar slot (0..8), use that slot directly (no swap needed).
  //   - Else find the FIRST EMPTY hotbar slot and `place` end stone there (no destructive swap).
  //   - Else fall back to swapping with hotbar slot 0 (may displace whatever's there, e.g. pickaxe).
  let hotbarSlot = -1;
  if (slot >= 0 && slot <= 8) {
    hotbarSlot = slot;
  } else {
    const inv = botState.inventoryCache?.get('inventory') ?? [];
    for (let i = 0; i <= 8; i++) {
      const it = inv[i];
      const c = it?.count ?? it?.stack_size ?? 0;
      if (!c || !it?.network_id) { hotbarSlot = i; break; }
    }
    if (hotbarSlot < 0) hotbarSlot = 0; // all hotbar slots full — overwrite slot 0
    const destItem = inv[hotbarSlot];
    const destEmpty = !destItem || !(destItem.count ?? destItem.stack_size);
    console.log(chalk.cyan(`[Place] [Bot ${bn}] Moving end stone slot ${slot} → hotbar slot ${hotbarSlot} (${destEmpty ? 'empty target — place' : 'occupied — swap'})`));
    try {
      client.queue('item_stack_request', {
        requests: [{
          request_id: -9500,
          actions: [{
            type_id: destEmpty ? 'place' : 'swap',
            ...(destEmpty ? { count: item.count ?? 1 } : {}),
            source: { slot_type: { container_id: 'hotbar_and_inventory' }, slot, stack_id: item.stack_id },
            destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: hotbarSlot, stack_id: destEmpty ? 0 : (destItem.stack_id ?? 0) },
          }],
          custom_names: [],
          cause: -1,
        }],
      });
    } catch (_) {}
    await sleep(500);
    // Re-fetch the freshest item entry after the swap/place.
    const refreshed = findEndStone();
    if (refreshed) { stock = refreshed; item = refreshed.item; }
    // If the move worked, end stone is now in `hotbarSlot`. Verify and self-heal.
    if (stock.slot !== hotbarSlot) {
      if (stock.slot >= 0 && stock.slot <= 8) {
        console.log(chalk.yellow(`[Place] [Bot ${bn}] Swap landed end stone at slot ${stock.slot} instead — using that as hotbar slot`));
        hotbarSlot = stock.slot;
      } else {
        console.log(chalk.red(`[Place] [Bot ${bn}] Swap failed — end stone still at slot ${stock.slot} (will retry to slot 0 with swap)`));
        try {
          client.queue('item_stack_request', {
            requests: [{
              request_id: -9501,
              actions: [{
                type_id: 'swap',
                source: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: stock.slot, stack_id: stock.item.stack_id },
                destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: 0, stack_id: (botState.inventoryCache?.get('inventory')?.[0]?.stack_id ?? 0) },
              }],
              custom_names: [],
              cause: -1,
            }],
          });
        } catch (_) {}
        await sleep(500);
        const r2 = findEndStone();
        if (r2) { stock = r2; item = r2.item; hotbarSlot = r2.slot >= 0 && r2.slot <= 8 ? r2.slot : 0; }
      }
    }
  }
  // Equip in hand (mob_equipment selects which hotbar slot is "in main hand").
  console.log(chalk.cyan(`[Place] [Bot ${bn}] Equipping end stone in hand — hotbar=${hotbarSlot} stack_id=${item.stack_id} count=${item.count}`));
  selectHotbarSlot(client, eid, hotbarSlot, item);
  botState.heldHotbarSlot = hotbarSlot;
  botState.heldItem = item;
  await sleep(300);

  if (!botState.pos) {
    console.log(chalk.red(`[Place] [Bot ${bn}] No bot.pos — aborting place test`));
    return false;
  }

  // Build candidates from the WORLD MAP: only click blocks we actually know
  // are solid. For each known-solid block within reach, try every face that
  // points into an empty (or unknown-air) neighbour cell. We pass the click
  // target's real block_runtime_id to the server so it doesn't reject the
  // packet as "clicking air".
  const FACES = [
    { face: 0, dx:  0, dy: -1, dz:  0, name: 'down'  },
    { face: 1, dx:  0, dy: +1, dz:  0, name: 'up'    },
    { face: 2, dx:  0, dy:  0, dz: -1, name: 'north' },
    { face: 3, dx:  0, dy:  0, dz: +1, name: 'south' },
    { face: 4, dx: -1, dy:  0, dz:  0, name: 'west'  },
    { face: 5, dx: +1, dy:  0, dz:  0, name: 'east'  },
  ];
  const bx = botState.pos.x;
  const by = botState.pos.y;
  const bz = botState.pos.z;
  const eyeDist = (p) => {
    const dx = (p.x + 0.5) - bx;
    const dy = (p.y + 0.5) - by;
    const dz = (p.z + 0.5) - bz;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  };

  // Always wait a few seconds for chunks/update_block packets to populate the
  // world tracker. Even when size>0, more data drastically improves the
  // air/solid classification of dest cells — which is what gates real
  // placement success.
  const initialSize = botState.world?.size ?? 0;
  console.log(chalk.yellow(`[Place] [Bot ${bn}] Waiting 8s for chunk ingestion (world map size=${initialSize})…`));
  await sleep(8000);
  console.log(chalk.cyan(`[Place] [Bot ${bn}] Chunk ingestion done — world map size=${botState.world?.size ?? 0} (was ${initialSize})`));

  // BLIND FALLBACK: even if the world tracker hasn't ingested anything, the
  // bot is provably standing on a solid block (otherwise it'd be falling).
  // Seed candidates against that assumed floor block. block_runtime_id=0
  // means "don't know" — the server typically tolerates this for click_block.
  const feetExactY = botState.pos.y - 1.62 + 0.001;
  const feetY = Math.floor(feetExactY);
  const floorY = feetY - 1;
  const cx = Math.floor(botState.pos.x);
  const cz = Math.floor(botState.pos.z);
  const seedFloorBlock = (px, py, pz) => {
    const kk = key(px, py, pz);
    if (!botState.world) return;
    if (!botState.world.has(kk)) {
      // Use netherrack rid (13114) so the candidate generator accepts this as
      // a click target rather than skipping it as unknown.
      botState.world.set(kk, { name: 'netherrack', runtimeId: 13114, lastSeen: Date.now() });
      if (debug) console.log(chalk.gray(`[Place] [Bot ${bn}] seeded synthetic floor block @(${px},${py},${pz})`));
    }
  };
  // Seed a wide 5x5 floor grid around the bot (and an extra row reaching
  // 3 blocks in each cardinal direction). This gives the candidate generator
  // many more click targets to try without having to break anything — the
  // server will reveal which seeded cells are actually solid (vs air pockets)
  // via update_block as we click them.
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      seedFloorBlock(cx + dx, floorY, cz + dz);
    }
  }
  // Cardinal reach extensions to ~4 blocks out (helps find tunnel ends)
  for (let r = 3; r <= 4; r++) {
    seedFloorBlock(cx + r, floorY, cz);
    seedFloorBlock(cx - r, floorY, cz);
    seedFloorBlock(cx, floorY, cz + r);
    seedFloorBlock(cx, floorY, cz - r);
  }

  // Classifier: true/false/null (= unknown) for whether a world cell is air.
  const isAirEntry = (e) => {
    if (!e) return null;
    const rid = e.runtimeId ?? e.runtime_id ?? e.rid;
    if (rid === 12530) return true;
    if (rid && rid !== 12530) return false;
    if (e.name) {
      const n = e.name.replace(/^minecraft:/, '');
      if (AIR_NAMES.has(n) || AIR_NAMES.has('minecraft:' + n)) return true;
    }
    return null;
  };

  const faceRank = (f) => (f === 2 || f === 3 || f === 4 || f === 5) ? 0 : 1;
  const REACH = 6.5; // server-side reach cap is ~6, give a little headroom

  // Dynamic candidate generator — called BEFORE each placement attempt so
  // we always work off the latest world map (update_block events stream in
  // continuously as we click around). Returns a sorted array.
  //   triedKeys: Set of "destX,destY,destZ|face" keys to skip
  //   _unusedFlag: legacy param (ignored)
  //   lastSuccessCell: {x,y,z} or null — if set, we boost candidates whose
  //     dest is a neighbour of this cell (tunnel continuation heuristic)
  const buildCandidates = (triedKeys, _unusedFlag, lastSuccessCell) => {
    const known = [];
    const unknown = [];
    const fcx = Math.floor(botState.pos.x);
    const fcz = Math.floor(botState.pos.z);
    const fcy = Math.floor(botState.pos.y - 1.62 + 0.001);
    const bodyCell = (x, y, z) => x === fcx && (y === fcy || y === fcy + 1) && z === fcz;
    const nearLastSuccess = (d) => {
      if (!lastSuccessCell) return false;
      const dx = d.x - lastSuccessCell.x, dy = d.y - lastSuccessCell.y, dz = d.z - lastSuccessCell.z;
      // Manhattan ≤ 2 — direct neighbours and diagonals one step out
      return Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= 2;
    };

    for (const [k, entry] of (botState.world || new Map()).entries()) {
      if (!entry) continue;
      const eAir = isAirEntry(entry);
      if (eAir === true) continue;
      if (eAir === null && !(entry.runtimeId || entry.runtime_id || entry.rid)) continue;
      const p = unkey(k);
      if (eyeDist(p) > REACH) continue;
      for (const f of FACES) {
        const dest = { x: p.x + f.dx, y: p.y + f.dy, z: p.z + f.dz };
        const tkey = `${dest.x},${dest.y},${dest.z}|${f.face}`;
        if (triedKeys.has(tkey)) continue;
        if (bodyCell(dest.x, dest.y, dest.z)) continue;
        if (eyeDist(dest) > REACH) continue;
        const destEntry = botState.world.get(key(dest.x, dest.y, dest.z));
        const destAir = isAirEntry(destEntry);
        if (destAir === false) continue; // confirmed solid — skip
        const cand = {
          clickOn: p,
          face: f.face,
          faceName: f.name,
          dest,
          tkey,
          clickedBlockRid: entry.runtimeId ?? entry.runtime_id ?? entry.rid ?? 0,
          clickedBlockName: (entry.name || '').replace(/^minecraft:/, '') || `rid:${entry.runtimeId ?? entry.runtime_id ?? 0}`,
          label: `${f.name}-of-(${p.x},${p.y},${p.z})`,
          destKnownAir: destAir === true,
          nearSuccess: nearLastSuccess(dest),
        };
        if (destAir === true) known.push(cand); else unknown.push(cand);
      }
    }

    // Always include both known-air AND speculative — the user explicitly
    // wants the bot to find air spots by SEARCHING (not by breaking first).
    // Ordering priority:
    //   1. neighbours of the last successful placement (tunnel continuation)
    //   2. known-air dests
    //   3. side faces (look horizontal, more natural)
    //   4. closer to the bot
    const pool = known.concat(unknown);
    pool.sort((a, b) => {
      if (a.nearSuccess !== b.nearSuccess) return a.nearSuccess ? -1 : 1;
      if (a.destKnownAir !== b.destKnownAir) return a.destKnownAir ? -1 : 1;
      const fr = faceRank(a.face) - faceRank(b.face);
      if (fr !== 0) return fr;
      return eyeDist(a.dest) - eyeDist(b.dest);
    });
    return pool;
  };

  const triedKeys = new Set();
  // Cells the world has confirmed solid (from update_block after a click).
  // We use this to prune dests we've already proven won't work, AND to seed
  // *new* clickOn targets the next iteration. This is the main learning loop.
  const confirmedSolid = new Set();
  // Cells confirmed air via update_block — these become high-priority dests.
  const confirmedAir = new Set();
  // Last cell we successfully placed into — neighbours of this are very
  // likely also air (tunnel continuation), so we prioritise them.
  let lastSuccessCell = null;

  const initialCands = buildCandidates(triedKeys, false, lastSuccessCell);
  if (initialCands.length === 0) {
    console.log(chalk.yellow(`[Place] [Bot ${bn}] No usable placement targets — world map has no solid blocks within reach`));
    cleanupContainerListeners();
    return false;
  }
  const initialKnownAir = initialCands.filter(c => c.destKnownAir).length;
  console.log(chalk.green(`[Place] [Bot ${bn}] Initial scan: ${initialCands.length} candidates (${initialKnownAir} known-air, ${initialCands.length - initialKnownAir} speculative)`));

  // Get initial end-stone count to detect real placements via count decrement.
  const initialStock = findEndStone();
  let lastEndStoneCount = initialStock?.item?.count ?? 0;
  console.log(chalk.cyan(`[Place] [Bot ${bn}] Initial end-stone count: ${lastEndStoneCount}`));

  let placed = 0;
  // Honor caller-supplied target / cap (MIN_PLACE / MAX_PLACE from .env) — defaults preserve
  // the legacy hard cap of 30 attempts when no value is supplied.
  const succeedTarget = Math.max(0, Number.isFinite(opts.succeedTarget) ? opts.succeedTarget : 0);
  const MAX_ATTEMPTS = Math.max(succeedTarget * 3 || 30, succeedTarget || 30);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (succeedTarget > 0 && placed >= succeedTarget) {
      console.log(chalk.green(`[Place] [Bot ${bn}] Reached succeed target (${placed}/${succeedTarget}) — stopping end-stone test`));
      break;
    }
    if (botState.isShuttingDown || botState.isRestarting) break;

    // Re-scan EVERY iteration. update_block events from previous clicks
    // continuously update the world map — so candidates appear/disappear
    // attempt-by-attempt. We try both known-air AND speculative (unknown),
    // but the sort gives known-air + neighbours-of-success first.
    const liveCands = buildCandidates(triedKeys, false, lastSuccessCell);
    if (liveCands.length === 0) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] No more candidates after ${attempt} attempts (${placed} placed)`));
      break;
    }
    const cand = liveCands[0];
    triedKeys.add(cand.tkey);
    const knownAirLeft = liveCands.filter(c => c.destKnownAir).length;
    const tag = cand.nearSuccess
      ? chalk.magenta('[near-success]')
      : cand.destKnownAir ? chalk.green('[known-air]') : chalk.yellow('[speculative]');

    // Verify we still have end stone.
    const cur = findEndStone();
    if (!cur) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] Out of end stone after ${placed} placements`));
      break;
    }
    const placeItem = cur.item;

    // Look at the click-target so the place packet's facing matches.
    lookAt(botState, cand.clickOn);
    selectHotbarSlot(client, eid, hotbarSlot, placeItem);
    sendSwingArm(client, eid);
    // Give the auth_input loop several ticks to ship the new rotation before
    // the server validates the click_block packet against the player's facing.
    await sleep(450);

    const liveEntry = botState.world?.get(key(cand.clickOn.x, cand.clickOn.y, cand.clickOn.z));
    const liveRid = liveEntry?.runtimeId ?? liveEntry?.runtime_id ?? cand.clickedBlockRid ?? 0;
    const liveName = liveEntry?.name || cand.clickedBlockName;

    console.log(chalk.cyan(`[Place] [Bot ${bn}]   ${tag} attempt ${attempt + 1}/${MAX_ATTEMPTS} ${cand.label} → click=(${cand.clickOn.x},${cand.clickOn.y},${cand.clickOn.z}) face=${cand.face}(${cand.faceName}) dest=(${cand.dest.x},${cand.dest.y},${cand.dest.z}) | rot=${botState.rot.yaw.toFixed(1)}/${botState.rot.pitch.toFixed(1)} liveRid=${liveRid} (${liveName}) | pool=${liveCands.length} (${knownAirLeft} known-air)`));

    // CRITICAL: click_pos is a FRACTIONAL OFFSET within the clicked block
    // (0.0..1.0 on each axis), NOT absolute world coordinates. Geyser does
    // `blockPos + clickPos` and validates the result is within 1.0 of the
    // block center — so absolute coords get rejected as out-of-range. See
    // BedrockInventoryTransactionTranslator.java ITEM_USE case in Geyser source.
    const clickPos = { x: 0.5, y: 0.5, z: 0.5 };
    switch (cand.face) {
      case 0: clickPos.y = 0.0; break; // bottom face
      case 1: clickPos.y = 1.0; break; // top face
      case 2: clickPos.z = 0.0; break; // north face
      case 3: clickPos.z = 1.0; break; // south face
      case 4: clickPos.x = 0.0; break; // west face
      case 5: clickPos.x = 1.0; break; // east face
    }
    const playerPos = { x: botState.pos.x, y: botState.pos.y, z: botState.pos.z };

    // Build the held_item exactly mirroring what the server cached for us
    // — pull from inventoryCache (player inv) right now so stack_id/extra
    // never drift from the server's belief.
    const heldItem = {
      network_id: placeItem.network_id,
      count: placeItem.count ?? 1,
      metadata: placeItem.metadata ?? 0,
      has_stack_id: placeItem.stack_id ? 1 : 0,
      stack_id: placeItem.stack_id,
      block_runtime_id: placeItem.block_runtime_id ?? 0,
      extra: placeItem.extra ?? { has_nbt: 0, can_place_on: [], can_destroy: [] },
    };
    if (!heldItem.has_stack_id) delete heldItem.stack_id;

    // Modern Bedrock 1.21+ servers (Geyser/Floodgate especially) expect block
    // placement to ride on top of player_auth_input via input_data.item_interact
    // + input_data.start_using_item, NOT via standalone inventory_transaction.
    // We park the TransactionUseItem payload on the BotState and the auth_input
    // tick loop will ship it on the very next tick.
    //
    // We also fall back to a sensible default block_runtime_id (13114 = nether
    // netherrack) when the world tracker hasn't ingested the clicked block yet,
    // because sending block_runtime_id=0 makes the server treat the click as
    // "clicked air" → silent rejection.
    const NETHERRACK_RID = 13114;
    const fallbackRid = liveRid || NETHERRACK_RID;
    botState._pendingItemTransaction = {
      startUsing: true,
      data: {
        action_type: 'click_block',
        trigger_type: 'player_input',
        block_position: { x: cand.clickOn.x, y: cand.clickOn.y, z: cand.clickOn.z },
        face: cand.face,
        hotbar_slot: hotbarSlot,
        held_item: heldItem,
        player_pos: playerPos,
        click_pos: clickPos,
        block_runtime_id: fallbackRid,
        client_prediction: 'success',
        client_cooldown_state: 0,
      },
    };
    // Belt-and-suspenders: also send the legacy standalone inventory_transaction
    // packet in case the server tolerates the old path. Harmless duplicate.
    try {
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0, legacy_transactions: undefined },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_block',
            trigger_type: 'player_input',
            block_position: { x: cand.clickOn.x, y: cand.clickOn.y, z: cand.clickOn.z },
            face: cand.face,
            hotbar_slot: hotbarSlot,
            held_item: heldItem,
            player_pos: playerPos,
            click_pos: clickPos,
            block_runtime_id: fallbackRid,
            client_prediction: 'success',
            client_cooldown_state: 0,
          },
        },
      });
    } catch (e) {
      console.log(chalk.red(`[Place] [Bot ${bn}]   inventory_transaction error: ${e.message}`));
    }

    // Real success: either (a) dest cell becomes end_stone (rid 5815) via
    // update_block, OR (b) our end_stone inventory count decreases. (a) is the
    // more reliable signal — inventory updates can lag behind world updates
    // and on some server configs the item may even be refunded.
    const END_STONE_RID = 5815;
    const destKey = key(cand.dest.x, cand.dest.y, cand.dest.z);
    let confirmed = false;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      await sleep(120);
      const destEntry = botState.world?.get(destKey);
      const destRid = destEntry?.runtimeId ?? destEntry?.runtime_id ?? 0;
      if (destRid === END_STONE_RID) {
        confirmed = true;
        const now = findEndStone();
        const nowCount = now?.item?.count ?? lastEndStoneCount;
        console.log(chalk.green(`[Place] [Bot ${bn}]   ✓ placed @(${cand.dest.x},${cand.dest.y},${cand.dest.z}) — dest now end_stone (rid=${destRid}) count ${lastEndStoneCount}→${nowCount}`));
        lastEndStoneCount = nowCount;
        break;
      }
      const now = findEndStone();
      const nowCount = now?.item?.count ?? 0;
      if (nowCount > 0 && nowCount < lastEndStoneCount) {
        confirmed = true;
        console.log(chalk.green(`[Place] [Bot ${bn}]   ✓ placed @(${cand.dest.x},${cand.dest.y},${cand.dest.z}) — count ${lastEndStoneCount}→${nowCount}`));
        lastEndStoneCount = nowCount;
        break;
      }
    }
    if (!confirmed) {
      const destEntry = botState.world?.get(destKey);
      const destRid = destEntry?.runtimeId ?? destEntry?.runtime_id;
      const destInfo = destRid ? `dest_rid=${destRid}${destRid === 12530 ? ' (air)' : destRid === END_STONE_RID ? ' (end_stone — late detect?)' : ' (solid)'}` : 'dest unknown';
      console.log(chalk.red(`[Place] [Bot ${bn}]   ✗ no place — count still ${lastEndStoneCount} | ${destInfo}`));
      // Record confirmed-solid so future iterations don't even consider this
      // cell as a dest from a different face.
      if (destRid && destRid !== END_STONE_RID && destRid !== 12530) {
        confirmedSolid.add(destKey);
      } else if (destRid === 12530) {
        // Dest is air but server still rejected — likely a ray-trace miss or
        // duplicate-click cooldown. We won't retry this exact (dest,face), but
        // we DO mark it as known-air so other faces targeting the same dest
        // (which we already filter via triedKeys per-face) get scored higher.
        confirmedAir.add(destKey);
      }
    } else {
      placed++;
      lastSuccessCell = { x: cand.dest.x, y: cand.dest.y, z: cand.dest.z };
      confirmedAir.add(destKey);
    }
  }

  const droppedCount = Math.max(0, lastEndStoneCount - (findEndStone()?.item?.count ?? 0));
  console.log(chalk.green(`[Place] [Bot ${bn}] End-stone place test complete — confirmed placements: ${placed} | end-stone consumed: ${droppedCount}`));
  if (placed === 0 && protectionMessages.length === 0) {
    console.log(chalk.yellow(`[Place] [Bot ${bn}] No server-side protection messages captured. If schema check above says ✓ PATCHED, the most likely cause is silent region/claim protection at the TPA target's location. Try testing in an unclaimed area (e.g. fresh /rtp nether).`));
  } else if (protectionMessages.length > 0) {
    console.log(chalk.red(`[Place] [Bot ${bn}] Captured ${protectionMessages.length} likely protection messages — placements are being denied server-side.`));
  }
  try { client.removeListener('text', onText); } catch (_) {}
  cleanupContainerListeners();
  return placed > 0;
}

// ---- /rtp nether with teleport confirmation ----
// Sends `/rtp nether` and waits for the server-side confirmation that the
// teleport actually happened. DonutSMP prints "You teleported to a random
// location" on success; we accept that and a couple of generic variants so
// the helper still works if the wording drifts. Each attempt waits up to
// `timeoutMs` (default 30s); on timeout we retry up to `maxAttempts` times.
// Returns true if the teleport was confirmed, false if every attempt timed
// out (caller decides whether to bail or proceed anyway).
async function rtpNetherWithConfirm(botState, client, opts = {}) {
  // Pull the configured pool from .env. Each attempt picks a fresh
  // destination from this list so a sequence of retries looks like
  // legitimate roaming rather than `/rtp nether` spam.
  const poolRaw = process.env.RTP_COMMAND_POOL
    || '/rtp west,/rtp east,/rtp asia,/rtp eu central,/rtp eu west,/rtp oceania,/rtp nether';
  const pool = poolRaw.split(',').map(s => s.trim()).filter(Boolean);
  const pickRtp = () => (pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : '/rtp nether');
  const {
    timeoutMs = 30_000,
    maxAttempts = 3,
    command = null,
    label = 'rtp',
    // When true, return false immediately if the cooldown is still active
    // instead of blocking on a long sleep. Caller treats false as "skip
    // the teleport and keep grinding at the current location".
    skipIfCooldown = false,
  } = opts;
  if (!client || botState.isShuttingDown || botState.isRestarting) return false;

  const bn = botState.botNumber;
  const isConfirmText = (msg) => {
    if (!msg) return false;
    const s = String(msg).toLowerCase();
    // Strip color codes / extra whitespace before matching.
    const clean = s.replace(/§[0-9a-fk-or]/gi, '').trim();
    return (
      clean.includes('teleported to a random') ||
      clean.includes('you teleported to') ||
      clean.includes('you have been teleported')
    );
  };

  // ── Per-bot anti-spam cooldown. Donut's anti-cheat flags accounts that
  //    spam /rtp nether — we enforce a configurable minimum delay between
  //    sends per bot (default 1 HOUR via RTP_NETHER_COOLDOWN_MS env, persisted
  //    across reconnects via rtp_state.db). This
  //    runs BEFORE the first attempt so an early-cycle re-entry doesn't
  //    fire /rtp right after a previous cycle's /rtp.
  const localCooldownMs = Math.max(0, parseInt(process.env.RTP_NETHER_COOLDOWN_MS, 10) || 60 * 60 * 1000);
  if (localCooldownMs > 0) {
    const last = botState._lastRtpNetherAt || 0;
    const remaining = localCooldownMs - (Date.now() - last);
    if (remaining > 0) {
      const sec = Math.ceil(remaining / 1000);
      if (skipIfCooldown) {
        console.log(chalk.yellow(`[Grind] [Bot ${bn}] ${label} skipped — cooldown ${sec}s remaining (continuing at current location)`));
        return false;
      }
      console.log(chalk.yellow(`[Grind] [Bot ${bn}] ${label} cooldown — waiting ${sec}s before first send`));
      const sleepStart = Date.now();
      while ((Date.now() - sleepStart) < remaining) {
        if (botState.isShuttingDown || botState.isRestarting) return false;
        await sleep(Math.min(1000, remaining - (Date.now() - sleepStart)));
      }
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (botState.isShuttingDown || botState.isRestarting) return false;
    let confirmed = false;
    let cooldownSec = 0; // > 0 → server told us "You can't rtp for another Ns."
    let onText = null;
    let onTp = null;
    const wait = new Promise((resolve) => {
      onText = (pkt) => {
        try {
          const m = pkt && (pkt.message || pkt.source_name || '');
          if (isConfirmText(m)) { confirmed = true; resolve(); return; }
          // "You can't rtp for another 7s." — server-imposed cooldown.
          // Capture the wait time and bail this attempt early so we can
          // sleep precisely instead of burning the full 30s timeout.
          if (m) {
            const clean = String(m).replace(/§[0-9a-fk-or]/gi, '');
            const cd = clean.match(/can'?t\s+rtp\s+for\s+another\s+(\d+)\s*s/i);
            if (cd) { cooldownSec = parseInt(cd[1], 10) || 10; resolve(); return; }
          }
        } catch (_) {}
      };
      // teleport_event-style packets aren't consistently emitted on Bedrock
      // (the closest equivalent is move_player with mode=teleport). Listen
      // for that too as a fallback signal — large position delta + teleport
      // mode is a strong indicator the /rtp succeeded.
      onTp = (pkt) => {
        try {
          if (!pkt) return;
          const mode = pkt.mode;
          if (mode === 'teleport' || mode === 2) { confirmed = true; resolve(); }
        } catch (_) {}
      };
      try { client.on('text', onText); } catch (_) {}
      try { client.on('move_player', onTp); } catch (_) {}
      setTimeout(resolve, timeoutMs);
    });

    // Pick a fresh destination per attempt (or use the explicit override).
    const cmdToSend = command || pickRtp();
    botState._lastRtpCommand = cmdToSend;
    try { botState.sendChatCommand(client, cmdToSend); } catch (_) {}
    botState._lastRtpNetherAt = Date.now();
    // Persist through the hook d1.js installs at startup so the cooldown
    // survives a disconnect immediately after the send.
    if (typeof botState._persistRtpState === 'function' && botState.minecraftUsername) {
      try { botState._persistRtpState(botState.minecraftUsername, botState._lastRtpNetherAt, cmdToSend); } catch (_) {}
    }
    console.log(chalk.cyan(`[Grind] [Bot ${bn}] ${label} attempt ${attempt}/${maxAttempts} — sent ${cmdToSend}, waiting for confirmation (≤${Math.round(timeoutMs/1000)}s)`));

    await wait;
    try { if (onText) client.removeListener('text', onText); } catch (_) {}
    try { if (onTp) client.removeListener('move_player', onTp); } catch (_) {}

    if (confirmed) {
      console.log(chalk.green(`[Grind] [Bot ${bn}] ${label} ✓ teleport confirmed (attempt ${attempt}/${maxAttempts})`));
      // Small settle delay so chunks have a moment to populate at the
      // new location before the caller starts scanning blocks.
      await sleep(2_000);
      return true;
    }
    if (cooldownSec > 0) {
      // Server-side /rtp cooldown — don't burn a retry slot on this. Sleep
      // cooldown + small buffer and re-send WITHOUT incrementing attempt.
      const waitMs = (cooldownSec * 1000) + 3_000;
      console.log(chalk.yellow(`[Grind] [Bot ${bn}] ${label} blocked by server cooldown — waiting ${Math.round(waitMs/1000)}s before retry (attempt ${attempt} doesn't count)`));
      await sleep(waitMs);
      if (botState.isShuttingDown || botState.isRestarting) return false;
      attempt--; // refund this attempt
      continue;
    }
    console.log(chalk.yellow(`[Grind] [Bot ${bn}] ${label} attempt ${attempt}/${maxAttempts} timed out — ${attempt < maxAttempts ? 'retrying' : 'giving up'}`));
  }
  return false;
}

// ---- Top-level grind cycle ----
async function runGrindCycle(botState, client, ctx) {
  const {
    debug = false,
    radius = 4,
    breakDelayMs = 2500,
    confirmPollMs = 30,
    maxBreakAttempts = 60,
    whitelistSet = null,
    deathsMin = 30,
    deathsMax = 50,
    // Per-iteration break/place budgets from .env (MIN_BREAK/MAX_BREAK,
    // MIN_PLACE/MAX_PLACE). When provided we sample a random target in
    // [min, max] each iteration; otherwise the break phase runs until
    // maxBreakAttempts and the place phase places everything in inventory.
    breakMin = null,
    breakMax = null,
    placeMin = null,
    placeMax = null,
    // When false the cycle skips the /ah pickaxe purchase attempt entirely.
    autoBuyPickaxe = true,
    // Hard cap on how long the grind cycle is allowed to run. When the
    // elapsed time exceeds this, the loop exits cleanly (after the current
    // iteration's break/place finish) so the caller can transition the bot
    // back to /afk. Defaults to 1 hour. Set to 0 / null to disable.
    maxDurationMs = 60 * 60 * 1000,
    // DB-backed grind start lookup. When provided, the duration-cap check
    // reads the canonical start timestamp from afk_timer.db instead of an
    // in-process Date.now() value. This guarantees the cap survives bot
    // reconnects / BotState reuse: even if the process crashed and a new
    // cycle was prevented from re-running by the cooldown gate, the cap is
    // measured against the original start time persisted by recordGrindStart.
    getDbGrindStartedAt = null,
    markReady,
    unmarkReady,
    getBotBalance,
    getBotDeaths,
    markTotemDone,
    // Optional callback fired exactly once, immediately after the FIRST
    // /rtp nether of this cycle is confirmed. Used by d1.js to send a
    // "[Bot N] Username now grinding" message to WEBHOOK_URL.
    onGrindStarted = null,
  } = ctx;

  if (botState.grindCycleRunning) {
    console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Already running — skipping reentry`));
    return;
  }
  botState.grindCycleRunning = true;
  botState._debugGrind = debug;

  const target = deathsMin + Math.floor(Math.random() * (deathsMax - deathsMin + 1));
  botState.deathGrindTarget = target;
  botState.deathGrindStartCount = getBotDeaths(botState.botNumber) || 0;

  // Anchor the duration cap to the DB-persisted start timestamp when
  // available (the caller stamped it in afk_timer.db via recordGrindStart
  // *before* calling us). Fall back to Date.now() so the cap still works
  // even when the DB lookup isn't wired up.
  let grindStartedAt = Date.now();
  if (typeof getDbGrindStartedAt === 'function') {
    try {
      const dbStart = await getDbGrindStartedAt();
      if (dbStart && Number.isFinite(dbStart) && dbStart > 0) grindStartedAt = dbStart;
    } catch (_) { /* fall back to Date.now */ }
  }
  const grindCapMs = (maxDurationMs && maxDurationMs > 0) ? maxDurationMs : 0;
  const grindMaxMin = grindCapMs ? Math.round(grindCapMs / 60000) : 0;
  console.log(chalk.magenta(`[Grind] [Bot ${botState.botNumber}] === Grind cycle START (deaths target ${target}${grindCapMs ? `, max duration ${grindMaxMin}min, started ${new Date(grindStartedAt).toISOString()}` : ''}) ===`));

  try {
    while (true) {
      if (botState.isShuttingDown || botState.isRestarting) break;
      // Hard duration cap. The reference point is the DB-stored start
      // timestamp (refreshed every iteration in case afk_timer.db was
      // updated by another process), so reconnects / BotState reuse can't
      // reset the timer. Bot exits cleanly back to /afk on cap.
      if (grindCapMs) {
        let referenceStart = grindStartedAt;
        if (typeof getDbGrindStartedAt === 'function') {
          try {
            const dbStart = await getDbGrindStartedAt();
            if (dbStart && Number.isFinite(dbStart) && dbStart > 0) referenceStart = dbStart;
          } catch (_) { /* keep cached value */ }
        }
        const elapsed = Date.now() - referenceStart;
        if (elapsed >= grindCapMs) {
          const ranMin = Math.round(elapsed / 60000);
          console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Duration cap reached (${ranMin}min ≥ ${grindMaxMin}min, DB start=${new Date(referenceStart).toISOString()}) — exiting cycle, returning to AFK`));
          break;
        }
      }

      // 1. /rtp nether — teleport to a fresh chunk with breakable terrain.
      //    No /sell — we want the bot to keep its broken+placed blocks count.
      //    We wait for actual teleport confirmation (server text or
      //    move_player teleport packet) rather than a blind sleep, with a
      //    30s timeout + retries. This prevents the rest of the cycle
      //    (break / place) from running while the bot is still standing
      //    at spawn waiting for the teleport to land.
      // Try to /rtp for a fresh chunk. If we're still inside the 5-min
      // cooldown, SKIP the teleport and grind at the current location
      // instead of sleeping idle for the remainder. The user's stats grind
      // doesn't care about the chunk being "fresh" — re-breaking blocks we
      // placed last iteration is just as valid and avoids 5min of idle.
      // We still notify "now grinding" if this is the first iteration,
      // even when the /rtp was skipped, since the bot IS grinding.
      const firstRtp = await rtpNetherWithConfirm(botState, client, {
        label: 'rtp (cycle start)',
        skipIfCooldown: true,
      });
      if (!firstRtp) {
        // Cooldown active OR confirmation failed. Either way we just stay
        // here and grind. Only retry the actual /rtp on the next iteration.
        const cooldownMs = Math.max(0, parseInt(process.env.RTP_NETHER_COOLDOWN_MS, 10) || 60 * 60 * 1000);
        const remaining = Math.max(0, cooldownMs - (Date.now() - (botState._lastRtpNetherAt || 0)));
        if (remaining > 0) {
          console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] /rtp on cooldown (${Math.ceil(remaining/1000)}s) — grinding at current location this iteration`));
        } else {
          console.log(chalk.red(`[Grind] [Bot ${botState.botNumber}] /rtp failed to confirm after retries — grinding here anyway`));
        }
        // Don't continue — we still want to run totem/break/place at the
        // current location instead of looping back to /rtp immediately.
      }
      // Fire the "now grinding" notification exactly once per cycle, right
      // after the first /rtp of this cycle (sent or skipped). We use a
      // per-state flag so subsequent loop iterations don't re-fire it.
      if (!botState._grindStartNotified && typeof onGrindStarted === 'function') {
        botState._grindStartNotified = true;
        try { onGrindStarted(botState); } catch (_) {}
      }

      if (botState.isShuttingDown || botState.isRestarting) break;

      // 1.5. Totem buy+sell (one-shot per bot lifetime). Runs BEFORE break/
      //      place so the cash from /sell can fund subsequent /shop end-stone
      //      purchases this same iteration. Persistence is via markTotemDone
      //      keyed on the bot's gamertag (see totem_buysell.db schema).
      //      Threshold is TOTEM_MIN_BALANCE (default 10_000).
      const totemMinBalance = parseInt(process.env.TOTEM_MIN_BALANCE, 10) || 10_000;
      const earlyBal = getBotBalance(botState.botNumber);
      if (botState.totemBuyCompleted) {
        if (debug) console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Totem skipped — already done (totem_buysell.db)`));
      } else if (earlyBal === null) {
        console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Totem skipped — balance unknown (scoreboard not parsed yet)`));
      } else if (earlyBal < totemMinBalance) {
        if (debug) console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Totem skipped — balance ${earlyBal} < ${totemMinBalance}`));
      }
      if (!botState.totemBuyCompleted && earlyBal !== null && earlyBal >= totemMinBalance) {
        console.log(chalk.magenta(`[Grind] [Bot ${botState.botNumber}] Totem phase: balance $${earlyBal} ≥ $${totemMinBalance} — running buy+sell BEFORE break/place`));
        try {
          const ok = await runTotemBuyPhase(botState, client, { debug });
          if (ok === true && botState.totemBuyCompleted && typeof markTotemDone === 'function') {
            try { await markTotemDone(botState.botNumber, botState.minecraftUsername); } catch (_) {}
          }
        } catch (e) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] totem-buy error: ${e.message}`));
        }
        // The /sell triggered inside totem-buy may have auto-marked ready
        if (botState.isReady && unmarkReady) {
          try { await unmarkReady(botState.botNumber); } catch (_) {}
          botState.isReady = false;
        }
        if (botState.isShuttingDown || botState.isRestarting) break;
        // Totem workflow ends in shardshop/spawn; teleport back to nether
        // so the break phase has terrain to grind. Same confirmation
        // gating as the cycle-start /rtp. Skip if cooldown active and
        // grind at spawn anyway — better than 5 min idle.
        await rtpNetherWithConfirm(botState, client, { label: 'rtp (post-totem)', skipIfCooldown: true });
      }

      // 2. Break nearby blocks. If MIN_BREAK/MAX_BREAK are configured we
      //    sample a random target this iteration so the cycle stops once
      //    that many blocks are broken instead of grinding the full
      //    maxBreakAttempts budget.
      let breakSucceedTarget = undefined;
      if (breakMin && breakMax) {
        breakSucceedTarget = breakMin + Math.floor(Math.random() * (breakMax - breakMin + 1));
        if (debug) console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Break target this iter: ${breakSucceedTarget} (range ${breakMin}-${breakMax})`));
      }
      await runBlockFarmPhase(botState, client, {
        radius,
        breakDelayMs,
        confirmPollMs,
        maxAttempts: breakSucceedTarget ? breakSucceedTarget * 3 : maxBreakAttempts,
        succeedTarget: breakSucceedTarget,
        whitelistSet,
        debug,
        getBotBalance,
        autoBuyPickaxe,
      });
      if (botState.isShuttingDown || botState.isRestarting) break;

      // If the break loop exited because of a natural death, the death
      // handler is teleporting us to a fresh chunk and clearing world state.
      // Wait for it to finish (chunks loaded at the new spawn) before
      // attempting the place phase — otherwise place runs against an empty
      // world map and silently places 0 blocks.
      if (botState._naturalDeathInProgress) {
        console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] Waiting for natural-death recovery before PLACE phase`));
        const deathWaitStart = Date.now();
        while (botState._naturalDeathInProgress && (Date.now() - deathWaitStart) < 20_000) {
          if (botState.isShuttingDown || botState.isRestarting) break;
          await sleep(500);
        }
        // Give chunks a moment to populate at the new location
        await sleep(3_000);
      }
      if (botState.isShuttingDown || botState.isRestarting) break;

      // 3. Place blocks back. Sample a target from MIN_PLACE/MAX_PLACE if
      //    configured. Mirror the DEBUG_PLACE path: prefer placing blocks
      //    already in inventory (netherrack picked up during break) and
      //    only fall back to the /shop end-stone purchase workflow when
      //    inventory has nothing placeable. Without this fallback the
      //    grind cycle never triggers /shop after a 0-block break pass.
      let placeBudget = Infinity;
      if (placeMin && placeMax) {
        placeBudget = placeMin + Math.floor(Math.random() * (placeMax - placeMin + 1));
        if (debug) console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Place target this iter: ${placeBudget} (range ${placeMin}-${placeMax})`));
      }
      // PLACE_MIN_BALANCE: skip the place phase entirely when the bot is
      // too broke to be useful. Default $128 — below this the /shop
      // end-stone fallback is guaranteed to bail with "not enough money"
      // (which costs ~30s of GUI fumbling per cycle), and even the inventory
      // place phase has no incentive to spend the bot's last few blocks.
      // The bot just continues to break until /pay or grinding raises its
      // balance above the threshold.
      const placeMinBalance = parseInt(process.env.PLACE_MIN_BALANCE, 10) || 128;
      const placeCurBal = botState._lastKnownBalance ?? null;
      if (placeCurBal != null && placeCurBal < placeMinBalance) {
        console.log(chalk.gray(`[Grind] [Bot ${botState.botNumber}] Place skipped — balance ${placeCurBal} < $${placeMinBalance} (break-only mode)`));
      } else {
      const invPlaceable = findInventoryPlaceable(botState);
      if (invPlaceable) {
        await runPlaceFromInventoryPhase(botState, client, {
          item: invPlaceable,
          succeedTarget: placeBudget,
          debug,
        });
      } else {
        console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] No inventory blocks — running /shop end-stone buy & place (target ${placeBudget === Infinity ? 'all' : placeBudget})`));
        try {
          await runEndStonePlaceTest(botState, client, {
            debug,
            succeedTarget: placeBudget === Infinity ? 10 : placeBudget,
          });
        } catch (e) {
          console.log(chalk.yellow(`[Grind] [Bot ${botState.botNumber}] /shop end-stone place error: ${e.message}`));
        }
      }
      }
      if (botState.isShuttingDown || botState.isRestarting) break;

      // 4. Brief settle before scoreboard refresh. Deaths are now driven by
      //    natural causes only (lava, mobs, suffocation, etc.) — no /kill.
      await sleep(3000);

      // 5. Check death count
      const bal = getBotBalance(botState.botNumber);
      const curDeaths = getBotDeaths(botState.botNumber) ?? botState.deathGrindStartCount;
      const delta = curDeaths - botState.deathGrindStartCount;
      console.log(chalk.cyan(`[Grind] [Bot ${botState.botNumber}] Iter complete | deaths +${delta}/${target} | balance=${bal !== null ? bal : 'unknown'}`));
      if (delta >= target) {
        console.log(chalk.green(`[Grind] [Bot ${botState.botNumber}] Death target reached (${delta} >= ${target}) — marking ready`));
        try { await markReady(botState.botNumber); botState.isReady = true; } catch (_) {}
        break;
      }
    }
  } finally {
    botState.grindCycleRunning = false;
    // Reset so the next cycle (e.g. when the AFK poller re-launches the
    // bot into grind mode after the 12h cooldown) re-fires the "now
    // grinding" webhook notification.
    botState._grindStartNotified = false;
  }
}

// Find the best placeable block stack in inventory. "Placeable" means: has a count,
// has a stack_id, and has a non-zero block_runtime_id (i.e. it's a block item, not a
// raw material/food/tool). Returns the LARGEST stack so we have the most to place.
function findInventoryPlaceable(botState) {
  if (!botState.inventoryCache) return null;
  const inv = botState.inventoryCache.get('inventory');
  if (!Array.isArray(inv)) return null;
  let best = null;
  for (let i = 0; i < inv.length; i++) {
    const it = inv[i];
    if (!it) continue;
    const count = it.count ?? it.stack_size ?? 0;
    if (!count) continue;
    if (!it.stack_id) continue;
    const brid = it.block_runtime_id ?? 0;
    if (!brid) continue; // not a block — skip tools/food/etc.
    if (!best || count > (best.item.count ?? best.item.stack_size ?? 0)) {
      best = { slot: i, item: it };
    }
  }
  return best;
}

// Place a given inventory item (typically blocks the bot picked up from breaking,
// e.g. netherrack) in available air spots around the bot. Reuses the same packet
// structure as runEndStonePlaceTest but tracks success by inventory-count-decrement
// only (we don't know the resulting block's rid up-front).
async function runPlaceFromInventoryPhase(botState, client, opts = {}) {
  const { item: pickedItem = null, debug = false, maxAttempts = 60, succeedTarget = Infinity } = opts;
  const bn = botState.botNumber;
  if (botState.isShuttingDown || botState.isRestarting) return 0;
  const eid = botState.runtimeEntityId ? botState.runtimeEntityId.toString() : (client.entityId?.toString() || '0');

  const initial = pickedItem || findInventoryPlaceable(botState);
  if (!initial) {
    console.log(chalk.gray(`[Place] [Bot ${bn}] No placeable inventory blocks`));
    return 0;
  }
  const targetNid = initial.item.network_id;
  const findStack = () => {
    const inv = botState.inventoryCache?.get('inventory');
    if (!Array.isArray(inv)) return null;
    for (let i = 0; i < inv.length; i++) {
      const it = inv[i];
      if (!it) continue;
      if (it.network_id !== targetNid) continue;
      const count = it.count ?? it.stack_size ?? 0;
      if (!count || !it.stack_id) continue;
      return { slot: i, item: it };
    }
    return null;
  };

  // Move the stack to hotbar slot 0 if it's in the main inventory.
  let stack = findStack();
  if (!stack) return 0;
  if (stack.slot > 8) {
    try {
      client.queue('item_stack_request', {
        requests: [{
          request_id: -8000,
          actions: [{
            type_id: 'swap',
            source: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: stack.slot, stack_id: stack.item.stack_id },
            destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: 0, stack_id: 0 },
          }],
          custom_names: [],
          cause: -1,
        }],
      });
    } catch (_) {}
    await sleep(500);
    stack = findStack();
    if (!stack) return 0;
  }
  const hotbarSlot = stack.slot <= 8 ? stack.slot : 0;
  selectHotbarSlot(client, eid, hotbarSlot, stack.item);
  botState.heldHotbarSlot = hotbarSlot;

  const REACH = 4.5;
  const FACES = [
    { face: 1, name: 'top',    dx: 0, dy: +1, dz: 0 },
    { face: 4, name: 'west',   dx: -1, dy: 0, dz: 0 },
    { face: 5, name: 'east',   dx: +1, dy: 0, dz: 0 },
    { face: 2, name: 'north',  dx: 0, dy: 0, dz: -1 },
    { face: 3, name: 'south',  dx: 0, dy: 0, dz: +1 },
    { face: 0, name: 'bottom', dx: 0, dy: -1, dz: 0 },
  ];
  const isAirRid = (rid) => rid === botState._airRid || rid === 13114;
  const eyeDist = (p) => {
    if (!botState.pos) return 999;
    const dx = (p.x + 0.5) - botState.pos.x;
    const dy = (p.y + 0.5) - botState.pos.y;
    const dz = (p.z + 0.5) - botState.pos.z;
    return Math.sqrt(dx*dx + dy*dy + dz*dz);
  };

  // Build a list of candidate clickOn positions. The world map alone is often
  // insufficient (after a few breaks, most cached entries are AIR positions the
  // bot itself broke — surrounding solid netherrack was never sent via update_block,
  // so it isn't in the map). Augment with SPATIAL seeds derived from the bot's body:
  //   - the floor block directly under feet  (definitely solid — bot is standing on it)
  //   - adjacent floor blocks (very likely solid)
  //   - any other non-air world-map entries (e.g. blocks update_block has told us about)
  const buildClickOnPool = () => {
    const pool = []; // {pos, rid}
    const seen = new Set();
    const push = (pos, rid) => {
      const k = key(pos.x, pos.y, pos.z);
      if (seen.has(k)) return;
      seen.add(k);
      pool.push({ pos, rid });
    };
    if (!botState.pos) return pool;
    const cx = Math.floor(botState.pos.x);
    const cz = Math.floor(botState.pos.z);
    const feetExactY = botState.pos.y - 1.62 + 0.001;
    const feetY = Math.floor(feetExactY);
    const floorY = feetY - 1; // block bot stands on
    // 1) Spatial seeds — likely solid, even if not in world map
    const spatial = [
      { x: cx,     y: floorY, z: cz },
      { x: cx + 1, y: floorY, z: cz }, { x: cx - 1, y: floorY, z: cz },
      { x: cx,     y: floorY, z: cz + 1 }, { x: cx, y: floorY, z: cz - 1 },
      // Wall blocks at feet level
      { x: cx + 1, y: feetY,  z: cz }, { x: cx - 1, y: feetY,  z: cz },
      { x: cx,     y: feetY,  z: cz + 1 }, { x: cx, y: feetY,  z: cz - 1 },
      // Floor outer ring
      { x: cx + 2, y: floorY, z: cz }, { x: cx - 2, y: floorY, z: cz },
      { x: cx,     y: floorY, z: cz + 2 }, { x: cx, y: floorY, z: cz - 2 },
      { x: cx + 1, y: floorY, z: cz + 1 }, { x: cx + 1, y: floorY, z: cz - 1 },
      { x: cx - 1, y: floorY, z: cz + 1 }, { x: cx - 1, y: floorY, z: cz - 1 },
    ];
    for (const p of spatial) {
      const entry = botState.world?.get(key(p.x, p.y, p.z));
      const rid = entry?.runtimeId ?? entry?.runtime_id;
      if (rid != null && isAirRid(rid)) continue; // confirmed-air → not a clickOn
      push(p, rid ?? null);
    }
    // 2) Non-air world map entries
    if (botState.world) {
      for (const [k, entry] of botState.world.entries()) {
        if (!entry) continue;
        const rid = entry.runtimeId ?? entry.runtime_id;
        if (rid == null) continue;
        if (isAirRid(rid)) continue;
        push(unkey(k), rid);
      }
    }
    return pool;
  };

  // Cells we must NOT place into — the bot's own body (feet & head blocks).
  const bodyKey = (p) => {
    if (!botState.pos) return false;
    const cx = Math.floor(botState.pos.x);
    const cz = Math.floor(botState.pos.z);
    const feetExactY = botState.pos.y - 1.62 + 0.001;
    const feetY = Math.floor(feetExactY);
    return p.x === cx && p.z === cz && (p.y === feetY || p.y === feetY + 1);
  };

  const tried = new Set();
  let placed = 0;
  let consecutiveFails = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (botState.isShuttingDown || botState.isRestarting) break;
    stack = findStack();
    if (!stack) {
      console.log(chalk.yellow(`[Place] [Bot ${bn}] Stack exhausted after ${placed} placements`));
      break;
    }

    // Find a clickOn with an air-or-unknown dest face.
    let chosen = null;
    const clickOnPool = buildClickOnPool();
    if (debug && attempt === 0) console.log(chalk.cyan(`[Place] [Bot ${bn}] clickOn pool: ${clickOnPool.length} positions`));
    for (const { pos, rid: eRid } of clickOnPool) {
      if (eyeDist(pos) > REACH) continue;
      for (const f of FACES) {
        const dest = { x: pos.x + f.dx, y: pos.y + f.dy, z: pos.z + f.dz };
        const tk = `${dest.x},${dest.y},${dest.z}|${f.face}`;
        if (tried.has(tk)) continue;
        if (bodyKey(dest)) continue; // never place inside the bot
        if (eyeDist(dest) > REACH) continue;
        const destEntry = botState.world.get(key(dest.x, dest.y, dest.z));
        const dRid = destEntry?.runtimeId ?? destEntry?.runtime_id;
        // Allow known-air OR unknown. Skip if known-solid.
        if (dRid != null && !isAirRid(dRid)) continue;
        chosen = { clickOn: pos, face: f.face, faceName: f.name, dest, tk, rid: eRid ?? 13114 /* default to netherrack rid as a sensible click target */ };
        break;
      }
      if (chosen) break;
    }
    if (!chosen) {
      if (debug) console.log(chalk.gray(`[Place] [Bot ${bn}] No more candidates after ${placed} placements (pool=${clickOnPool.length})`));
      break;
    }
    tried.add(chosen.tk);

    lookAt(botState, chosen.clickOn);
    selectHotbarSlot(client, eid, hotbarSlot, stack.item);
    sendSwingArm(client, eid);
    await sleep(200);

    const clickPos = { x: 0.5, y: 0.5, z: 0.5 };
    switch (chosen.face) {
      case 0: clickPos.y = 0.0; break;
      case 1: clickPos.y = 1.0; break;
      case 2: clickPos.z = 0.0; break;
      case 3: clickPos.z = 1.0; break;
      case 4: clickPos.x = 0.0; break;
      case 5: clickPos.x = 1.0; break;
    }
    const playerPos = { x: botState.pos.x, y: botState.pos.y, z: botState.pos.z };
    const heldItem = {
      network_id: stack.item.network_id,
      count: stack.item.count ?? 1,
      metadata: stack.item.metadata ?? 0,
      has_stack_id: stack.item.stack_id ? 1 : 0,
      stack_id: stack.item.stack_id,
      block_runtime_id: stack.item.block_runtime_id ?? 0,
      extra: stack.item.extra ?? { has_nbt: 0, can_place_on: [], can_destroy: [] },
    };
    if (!heldItem.has_stack_id) delete heldItem.stack_id;

    const countBefore = stack.item.count;
    botState._pendingItemTransaction = {
      startUsing: true,
      data: {
        action_type: 'click_block',
        trigger_type: 'player_input',
        block_position: { x: chosen.clickOn.x, y: chosen.clickOn.y, z: chosen.clickOn.z },
        face: chosen.face,
        hotbar_slot: hotbarSlot,
        held_item: heldItem,
        player_pos: playerPos,
        click_pos: clickPos,
        block_runtime_id: chosen.rid,
        client_prediction: 'success',
        client_cooldown_state: 0,
      },
    };
    try {
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_block',
            trigger_type: 'player_input',
            block_position: { x: chosen.clickOn.x, y: chosen.clickOn.y, z: chosen.clickOn.z },
            face: chosen.face,
            hotbar_slot: hotbarSlot,
            held_item: heldItem,
            player_pos: playerPos,
            click_pos: clickPos,
            block_runtime_id: chosen.rid,
            client_prediction: 'success',
            client_cooldown_state: 0,
          },
        },
      });
    } catch (_) {}

    // Confirm placement. PRIMARY signal: the destination world cell becomes a non-air
    // block (server sends update_block within ~50-150ms of accepting the place). SECONDARY
    // signal: inventory count decrements (Geyser/DonutSMP often delays inventory_slot
    // packets by 1-3s, so we no longer rely on this alone).
    const destKey = key(chosen.dest.x, chosen.dest.y, chosen.dest.z);
    let confirmed = false;
    let confirmedBy = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await sleep(60);
      // World-map signal: dest now has a known non-air rid
      const destEntry = botState.world?.get(destKey);
      const destRid = destEntry?.runtimeId ?? destEntry?.runtime_id;
      if (destRid != null && !isAirRid(destRid)) {
        confirmed = true;
        confirmedBy = `dest rid=${destRid}`;
        break;
      }
      // Inventory signal: count went down
      const now = findStack();
      if (!now) { confirmed = true; confirmedBy = 'inv empty'; break; }
      if ((now.item.count ?? 0) < countBefore) { confirmed = true; confirmedBy = `inv ${countBefore}→${now.item.count}`; break; }
    }
    if (confirmed) {
      placed++;
      consecutiveFails = 0;
      console.log(chalk.green(`[Place] [Bot ${bn}]   ✓ placed @(${chosen.dest.x},${chosen.dest.y},${chosen.dest.z}) face=${chosen.faceName} (total ${placed}, ${confirmedBy})`));
      if (placed >= succeedTarget) {
        console.log(chalk.green(`[Place] [Bot ${bn}] Reached succeed target (${placed}/${succeedTarget}) — stopping place phase`));
        break;
      }
    } else {
      consecutiveFails++;
      if (debug) console.log(chalk.yellow(`[Place] [Bot ${bn}]   ✗ failed @(${chosen.dest.x},${chosen.dest.y},${chosen.dest.z}) face=${chosen.faceName} (${consecutiveFails} consec)`));
      if (consecutiveFails >= 10) {
        console.log(chalk.gray(`[Place] [Bot ${bn}] 10 consecutive failures — stopping place phase`));
        break;
      }
    }
  }

  console.log(chalk.cyan(`[Place] [Bot ${bn}] Place pass complete — ${placed} blocks placed`));
  return placed;
}

module.exports = {
  attachWorldTracker,
  attachPacketSniffer,
  attachBreakSpeedTracker,
  clearWorldTracker,
  runBlockFarmPhase,
  runPlacePhase,
  runTotemBuyPhase,
  countTotemsInInventory,
  runEndStonePlaceTest,
  runGrindCycle,
  purchasePickaxeFromAuction,
  findPickaxeInInventory,
  findInventoryPlaceable,
  runPlaceFromInventoryPhase,
};
