const crypto = require('crypto');
const bigInt = require('big-integer');
const { utils } = require('telegram');
const { Api } = require('telegram/tl');
const Helpers = require('telegram/Helpers');

const MAX_SEEN_IDS = 5000;
const FORWARD_GAP_MS = 250;
const DEFAULT_POLL_MS = 10000;

const sourceMap = new Map();
const seenSourceMsgs = new Set();
let targetInputPeer = null;
let targetPeerId = null;
let forwardChain = Promise.resolve();
let pollTimer = null;
let pollInProgress = false;

function cleanString(val) {
  if (val === undefined || val === null) return '';
  let s = String(val).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseSourceList(raw) {
  const cleaned = cleanString(raw);
  if (!cleaned) return [];
  return cleaned
    .split(',')
    .map((entry) => cleanString(entry))
    .filter(Boolean);
}

function generateRandomId() {
  if (typeof Helpers.generateRandomBigInt === 'function') {
    return Helpers.generateRandomBigInt();
  }
  return bigInt(crypto.randomBytes(7).toString('hex'), 16);
}

function rememberSourceMsg(key) {
  seenSourceMsgs.add(key);
  if (seenSourceMsgs.size > MAX_SEEN_IDS) {
    const oldest = seenSourceMsgs.values().next().value;
    if (oldest !== undefined) seenSourceMsgs.delete(oldest);
  }
}

function parseFloodWaitSeconds(err) {
  if (err && typeof err.seconds === 'number' && err.seconds > 0) {
    return err.seconds;
  }
  const msg = String(err?.errorMessage || err?.message || '');
  const match = msg.match(/FLOOD_WAIT_(\d+)/i);
  return match ? parseInt(match[1], 10) : 0;
}

function getFileLabel(message) {
  const attrs = message.media?.document?.attributes || [];
  const fn = attrs.find((a) => a.fileName);
  return fn ? fn.fileName : `msg_${message.id}`;
}

function stopAutoForward() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  pollInProgress = false;
  sourceMap.clear();
  targetInputPeer = null;
  targetPeerId = null;
}

/**
 * Resolve a bot DM, user, group, or channel from @username, t.me link, title, or numeric ID.
 */
async function resolveSourcePeer(client, rawInput) {
  const cleanInput = cleanString(rawInput);
  if (!cleanInput) return null;

  let target = cleanInput;
  const privateLink = cleanInput.match(/t\.me\/c\/(\d+)/i);
  const publicLink = cleanInput.match(/t\.me\/([a-zA-Z0-9_]+)/i);
  if (privateLink) {
    target = `-100${privateLink[1]}`;
  } else if (publicLink) {
    target = publicLink[1];
  }

  const stripped = target.replace(/^-100/, '').replace(/^@/, '').toLowerCase();
  const targetLower = target.toLowerCase();
  const cleanLower = cleanInput.toLowerCase();

  try {
    for await (const dialog of client.iterDialogs({ limit: 1000 })) {
      const entity = dialog.entity;
      if (!entity) continue;

      const entityId = entity.id ? entity.id.toString() : '';
      const username = (entity.username || '').toLowerCase();
      const title = (entity.title || '').toLowerCase();
      const fullName = [entity.firstName, entity.lastName].filter(Boolean).join(' ').trim().toLowerCase();
      const firstName = (entity.firstName || '').toLowerCase();

      if (
        entityId === cleanInput ||
        `-100${entityId}` === cleanInput ||
        entityId === target ||
        entityId === stripped ||
        `-100${entityId}` === target ||
        (username && (username === stripped || username === targetLower)) ||
        (title && (title === cleanLower || title === targetLower)) ||
        (firstName && (firstName === cleanLower || firstName === targetLower)) ||
        (fullName && (fullName === cleanLower || fullName === targetLower))
      ) {
        return entity;
      }
    }
  } catch (err) {
    console.warn(`[AutoForward] Dialog lookup error for "${cleanInput}":`, err?.message || err);
  }

  const candidates = [target];
  if (target.startsWith('@')) candidates.push(target.slice(1));
  if (/^-?\d+$/.test(target)) candidates.push(Number(target));

  for (const candidate of candidates) {
    try {
      const resolved = await client.getEntity(candidate);
      if (resolved) return resolved;
    } catch (_) {}
  }

  return null;
}

/**
 * Seed baseline of already-present audio messages on boot so restarts don't re-forward old history,
 * while leaving pending placeholder messages unmarked so subsequent edits get picked up.
 */
async function seedSourceBaseline(client, source, isAudioDocument) {
  try {
    const recent = await client.getMessages(source.inputPeer, { limit: 20 });
    const ids = [];
    for (const msg of recent || []) {
      if (!msg || !msg.id) continue;
      ids.push(msg.id);
      const doc = msg.media?.document;
      if (doc && isAudioDocument(doc)) {
        rememberSourceMsg(`${source.peerIdStr}:${msg.id}`);
      }
    }
    source.minMsgId = ids.length > 0 ? Math.min(...ids) : 0;
  } catch (err) {
    console.warn(`[AutoForward] Baseline check skipped for ${source.label}:`, err?.message || err);
    source.minMsgId = 0;
  }
}

async function forwardSingleMessage(client, source, message, deps) {
  const env = typeof deps.readEnvMap === 'function' ? deps.readEnvMap() : {};
  const dropAuthor = (env.AUTO_FORWARD_DROP_AUTHOR || process.env.AUTO_FORWARD_DROP_AUTHOR) !== 'false';
  const dropMediaCaptions = (env.AUTO_FORWARD_DROP_CAPTIONS || process.env.AUTO_FORWARD_DROP_CAPTIONS) === 'true';
  const fileLabel = getFileLabel(message);

  const sendRequest = () => client.invoke(
    new Api.messages.ForwardMessages({
      fromPeer: source.inputPeer,
      toPeer: targetInputPeer,
      id: [message.id],
      randomId: [generateRandomId()],
      dropAuthor,
      dropMediaCaptions,
    })
  );

  let result;
  try {
    result = await sendRequest();
  } catch (err) {
    const waitSec = parseFloodWaitSeconds(err);
    if (waitSec > 0 && waitSec <= 35) {
      console.warn(`[AutoForward] FloodWait ${waitSec}s while copying "${fileLabel}"; retrying...`);
      await new Promise((r) => setTimeout(r, (waitSec + 1) * 1000));
      result = await sendRequest();
    } else {
      throw err;
    }
  }

  console.log(`[AutoForward] Copied "${fileLabel}" from ${source.label} -> Music Channel`);

  // Index newly posted channel message(s) immediately; processTrackUpload deduplicates by msg.id if NewMessage also fires
  const updates = result?.updates || [];
  for (const upd of updates) {
    const fwdMsg = upd?.message;
    const doc = fwdMsg?.media?.document;
    if (fwdMsg && doc && deps.isAudioDocument(doc)) {
      const track = await deps.parseTrackMessage(fwdMsg, true);
      if (track) {
        await deps.processTrackUpload(track);
      }
    }
  }
}

function enqueueSourceAudio(source, message, deps, originTag) {
  const dedupeKey = `${source.peerIdStr}:${message.id}`;
  if (seenSourceMsgs.has(dedupeKey)) {
    return false;
  }
  rememberSourceMsg(dedupeKey);

  const fileLabel = getFileLabel(message);
  console.log(`[AutoForward] Queued (${originTag}) "${fileLabel}" from ${source.label}...`);

  forwardChain = forwardChain
    .then(async () => {
      await forwardSingleMessage(deps.client, source, message, deps);
      await new Promise((r) => setTimeout(r, FORWARD_GAP_MS));
    })
    .catch((err) => {
      const msgText = err?.errorMessage || err?.message || String(err);
      if (/FORWARDS_RESTRICTED|FORWARDING_RESTRICTED/i.test(msgText)) {
        console.warn(`[AutoForward] Cannot copy from ${source.label}: sender has "Restrict Saving Content" enabled.`);
      } else {
        console.warn(`[AutoForward] Failed to copy message ${message.id} from ${source.label}:`, msgText);
      }
    });

  return true;
}

function shouldSkipOutgoing(source, message, deps) {
  const env = typeof deps.readEnvMap === 'function' ? deps.readEnvMap() : {};
  const includeOutgoing = (env.AUTO_FORWARD_INCLUDE_OUTGOING || process.env.AUTO_FORWARD_INCLUDE_OUTGOING) === 'true';
  return source.isUserOrBot && message.out && !includeOutgoing;
}

async function pollSourcesOnce(deps) {
  if (pollInProgress || sourceMap.size === 0 || !deps?.client?.connected || !deps?.channelEntity) {
    return;
  }
  pollInProgress = true;
  try {
    for (const source of sourceMap.values()) {
      try {
        const recent = await deps.client.getMessages(source.inputPeer, { limit: 10 });
        if (!recent || recent.length === 0) continue;

        // Process oldest -> newest so albums preserve track order
        const ordered = [...recent].reverse();
        for (const msg of ordered) {
          if (!msg || !msg.id) continue;
          if (source.minMsgId && msg.id < source.minMsgId) continue;
          if (shouldSkipOutgoing(source, msg, deps)) continue;

          const doc = msg.media?.document;
          if (!doc || !deps.isAudioDocument(doc)) continue;

          enqueueSourceAudio(source, msg, deps, 'poll');
        }
      } catch (err) {
        const msgText = err?.message || String(err);
        if (!/Not connected|TIMEOUT/i.test(msgText)) {
          console.warn(`[AutoForward] Poll error for ${source.label}:`, msgText);
        }
      }
    }
  } finally {
    pollInProgress = false;
  }
}

/**
 * Initialize watched source peers from AUTO_FORWARD_FROM env config and start fallback polling.
 */
async function initAutoForward(deps) {
  stopAutoForward();

  const { client, channelEntity, isAudioDocument, readEnvMap } = deps || {};
  if (!client || !channelEntity) return 0;

  const env = typeof readEnvMap === 'function' ? readEnvMap() : {};
  const rawSources = env.AUTO_FORWARD_FROM || process.env.AUTO_FORWARD_FROM || '';
  const entries = parseSourceList(rawSources);
  if (entries.length === 0) return 0;

  targetPeerId = utils.getPeerId(channelEntity).toString();
  try {
    targetInputPeer = await client.getInputEntity(channelEntity);
  } catch (_) {
    targetInputPeer = channelEntity;
  }

  for (const entry of entries) {
    const entity = await resolveSourcePeer(client, entry);
    if (!entity) {
      console.warn(`[AutoForward] Could not resolve source "${entry}". Make sure you started a chat or joined it first.`);
      continue;
    }

    const peerIdStr = utils.getPeerId(entity).toString();
    if (peerIdStr === targetPeerId) {
      console.warn(`[AutoForward] Skipping "${entry}" because it matches the target Music channel.`);
      continue;
    }

    let inputPeer = entity;
    try {
      inputPeer = await client.getInputEntity(entity);
    } catch (_) {}

    const isUserOrBot = entity.className === 'User' || Boolean(entity.bot);
    const label = entity.username
      ? `@${entity.username}`
      : (entity.title || entity.firstName || peerIdStr);

    const sourceObj = {
      entity,
      inputPeer,
      peerIdStr,
      label,
      isUserOrBot,
      minMsgId: 0,
    };

    await seedSourceBaseline(client, sourceObj, isAudioDocument);
    sourceMap.set(peerIdStr, sourceObj);
  }

  if (sourceMap.size > 0) {
    const labels = Array.from(sourceMap.values()).map((s) => `${s.label} (${s.peerIdStr})`);
    console.log(`[AutoForward] Watching ${sourceMap.size} source(s): ${labels.join(', ')} -> Music Channel`);

    const rawPoll = env.AUTO_FORWARD_POLL_MS || process.env.AUTO_FORWARD_POLL_MS;
    const pollMs = rawPoll !== undefined && rawPoll !== '' ? parseInt(rawPoll, 10) : DEFAULT_POLL_MS;
    if (pollMs > 0) {
      const safePollMs = Math.max(5000, pollMs);
      pollTimer = setInterval(() => {
        pollSourcesOnce(deps).catch(() => {});
      }, safePollMs);
    }
  }

  return sourceMap.size;
}

/**
 * Intercept incoming or edited audio files from configured source bots/channels and copy them to the Music channel.
 * Returns true if the message belonged to a watched source peer.
 */
async function handleIncomingMessage(message, deps, chatIdFallback = null, isEdit = false) {
  if (sourceMap.size === 0 || !message || !deps?.client || !deps?.channelEntity) {
    return false;
  }

  const peerIdStr = message.peerId
    ? utils.getPeerId(message.peerId).toString()
    : (chatIdFallback ? String(chatIdFallback) : '');
  if (!peerIdStr) return false;

  const source = sourceMap.get(peerIdStr);
  if (!source) return false;

  if (shouldSkipOutgoing(source, message, deps)) {
    return true;
  }

  const doc = message.media?.document;
  if (!doc) {
    console.log(`[AutoForward] Saw ${isEdit ? 'edited ' : ''}message ${message.id} from ${source.label} (no file attached yet)`);
    return true;
  }
  if (!deps.isAudioDocument(doc)) {
    console.log(`[AutoForward] Skipping non-audio document${isEdit ? ' (edit)' : ''} "${getFileLabel(message)}" from ${source.label} (mime: ${doc.mimeType || 'unknown'})`);
    return true;
  }

  enqueueSourceAudio(source, message, deps, isEdit ? 'edit' : 'new');
  return true;
}

module.exports = {
  initAutoForward,
  handleIncomingMessage,
  stopAutoForward,
};
