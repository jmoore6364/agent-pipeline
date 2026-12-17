// The Discord bot: one private channel, one person. It connects out to Discord's
// gateway (nothing listens on this machine), sends what notify.mjs decides,
// and turns your buttons, replies, slash commands and plain messages into the
// same actions the UI has. Anything from anyone but the paired account is ignored.
//
// The token lives in ~/.agent-pipeline/secrets.json (or DISCORD_BOT_TOKEN) and
// never reaches the page.
import { randomInt } from 'node:crypto'
import path from 'node:path'
import { HOME, readJson, repos, saveSettings, settings, writeJson } from './core.mjs'
import { addEvidence } from './evidence.mjs'
import { discordSettings, setSender } from './notify.mjs'

const API = 'https://discord.com/api/v10'
const SECRETS_FILE = path.join(HOME, 'secrets.json')
const REPLIES_FILE = path.join(HOME, 'discord', 'replies.json')
const INTENTS = { guilds: 1, guildMessages: 1 << 9, directMessages: 1 << 12, messageContent: 1 << 15 }
const CONFIRM_MS = 60_000
const COLORS = { blocker: 0xff7a66, question: 0xb79cff, ask: 0xb79cff, held: 0xff7a66, 'merge-warn': 0x7ce0a8, merged: 0x7ce0a8, look: 0x5cd6ff, plan: 0xffb454, brief: 0xffb454, digest: 0x5cd6ff }

// ---------------------------------------------------------------- token

export function discordToken() {
  return process.env.DISCORD_BOT_TOKEN || readJson(SECRETS_FILE, {}).discordToken || ''
}

export function saveToken(token) {
  const t = String(token || '').trim()
  // A bot token is three dot-separated base64 parts; this catches a pasted client secret or id.
  if (!/^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(t)) throw new Error('That does not look like a bot token. Copy it from the Bot page (Reset Token), not the client secret.')
  writeJson(SECRETS_FILE, { ...readJson(SECRETS_FILE, {}), discordToken: t })
}

export function forgetToken() {
  const s = readJson(SECRETS_FILE, {})
  delete s.discordToken
  writeJson(SECRETS_FILE, s)
}

// ---------------------------------------------------------------- REST

async function rest(method, route, body, retries = 3) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { Authorization: `Bot ${discordToken()}`, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (agent-pipeline, 1)' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  if (res.status === 429 && retries > 0) {
    const wait = Number((await res.json().catch(() => ({}))).retry_after || 1)
    await new Promise((r) => setTimeout(r, Math.min(30, wait) * 1000 + 100))
    return rest(method, route, body, retries - 1)
  }
  if (res.status === 204) return null
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Discord answered ${res.status}: ${data.message || 'error'}`)
  return data
}

/** Splits text into Discord-sized messages, on line breaks where it can. */
export function chunks(text, size = 1900) {
  const out = []
  let rest = String(text || '').trim()
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size / 2) cut = size
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  if (rest) out.push(rest)
  return out
}

export async function say(channelId, text) {
  let last = null
  for (const part of chunks(text)) last = await rest('POST', `/channels/${channelId}/messages`, { content: part, allowed_mentions: { parse: [] } })
  return last
}

const STYLE = { ok: 3, no: 4, plain: 2, link: 5 }
const row = (buttons) => (buttons?.length ? [{ type: 1, components: buttons.slice(0, 5).map((b) => ({ type: 2, style: STYLE[b.style] || 2, label: b.label.slice(0, 80), custom_id: b.id.slice(0, 100) })) }] : [])

/** One notification as an embed with its buttons. */
export function messageFor(m) {
  const embed = {
    title: String(m.title || '').slice(0, 250),
    description: String(m.text || '').slice(0, 3900) || undefined,
    color: COLORS[m.kind] || 0x8fa3c2,
    url: m.url || undefined,
    author: m.from ? { name: m.from.slice(0, 250) } : undefined,
    footer: m.repo ? { text: m.repo } : undefined
  }
  return { embeds: [embed], components: row(m.buttons), allowed_mentions: { parse: [] } }
}

// ---------------------------------------------------------------- the connection

const status = { state: 'off', bot: null, note: '', contentIntent: true, since: null }
let ws = null
let beat = null
let seq = null
let session = null
let resumeUrl = null
let appId = null
let stopping = false
let backoff = 2000
let hooks = {}
const registered = new Set()
let pairing = null // { code, until }

export const discordStatus = () => ({ ...status, hasToken: Boolean(discordToken()), pairing: pairing && pairing.until > Date.now() ? pairing.code : null })

/** Starts the bot if there is a token and it is switched on. Safe to call again. `h` are the server's hooks. */
export function startDiscord(h) {
  hooks = h || hooks
  setSender(send)
  if (!discordToken()) return Object.assign(status, { state: 'off', note: 'No bot token yet.' })
  if (ws) return status
  stopping = false
  connect(false)
  return status
}

export function stopDiscord(note = 'Switched off.') {
  stopping = true
  clearInterval(beat)
  try {
    ws?.close(1000)
  } catch {}
  ws = null
  session = null
  Object.assign(status, { state: 'off', note })
}

function connect(resume) {
  const url = `${resume && resumeUrl ? resumeUrl : 'wss://gateway.discord.gg'}/?v=10&encoding=json`
  Object.assign(status, { state: 'connecting', note: '' })
  const sock = new WebSocket(url)
  ws = sock
  sock.addEventListener('message', (e) => {
    let p
    try {
      p = JSON.parse(e.data)
    } catch {
      return
    }
    if (p.s) seq = p.s
    if (p.op === 10) {
      clearInterval(beat)
      beat = setInterval(() => sock.readyState === 1 && sock.send(JSON.stringify({ op: 1, d: seq })), p.d.heartbeat_interval)
      if (resume && session) sock.send(JSON.stringify({ op: 6, d: { token: discordToken(), session_id: session, seq } }))
      else identify(sock)
    } else if (p.op === 1) sock.send(JSON.stringify({ op: 1, d: seq }))
    else if (p.op === 7) sock.close(4900) // asked to reconnect
    else if (p.op === 9) {
      session = null
      setTimeout(() => identify(sock), 1500)
    } else if (p.op === 0) dispatch(p.t, p.d).catch((error) => console.error(`Discord ${p.t}: ${error.message}`))
  })
  sock.addEventListener('close', (e) => {
    clearInterval(beat)
    if (ws !== sock) return
    ws = null
    if (stopping) return
    if (e.code === 4004) return Object.assign(status, { state: 'error', note: 'Discord refused the token. Paste a new one.' })
    if (e.code === 4014 && status.contentIntent) {
      // Message Content is a switch on the bot's page; without it, plain messages need an @mention.
      status.contentIntent = false
      return setTimeout(() => connect(false), 1000)
    }
    if ([4010, 4011, 4012, 4013, 4014].includes(e.code)) return Object.assign(status, { state: 'error', note: `Discord closed the connection (${e.code}).` })
    Object.assign(status, { state: 'connecting', note: 'Reconnecting.' })
    setTimeout(() => connect(Boolean(session)), backoff)
    backoff = Math.min(backoff * 2, 60_000)
  })
  sock.addEventListener('error', () => {})
}

function identify(sock) {
  const intents = INTENTS.guilds | INTENTS.guildMessages | INTENTS.directMessages | (status.contentIntent ? INTENTS.messageContent : 0)
  sock.send(JSON.stringify({ op: 2, d: { token: discordToken(), intents, properties: { os: process.platform, browser: 'agent-pipeline', device: 'agent-pipeline' } } }))
}

async function dispatch(type, d) {
  if (type === 'READY' || type === 'RESUMED') {
    backoff = 2000
    if (type === 'READY') {
      session = d.session_id
      resumeUrl = d.resume_gateway_url
      appId = d.application.id
      status.bot = { id: d.user.id, name: d.user.username }
    }
    Object.assign(status, {
      state: 'connected',
      since: new Date().toISOString(),
      note: status.contentIntent ? '' : 'Message Content is off on the bot page, so mention the bot (or use /look) to ask it something.'
    })
  } else if (type === 'GUILD_CREATE') {
    await registerCommands(d.id).catch((error) => console.error(`Discord commands: ${error.message}`))
  } else if (type === 'INTERACTION_CREATE') {
    await onInteraction(d)
  } else if (type === 'MESSAGE_CREATE') {
    await onMessage(d)
  }
}

// ---------------------------------------------------------------- sending

async function send(m) {
  const d = discordSettings()
  if (!d.channelId) throw new Error('Not paired with a channel yet.')
  if (status.state !== 'connected' && !discordToken()) throw new Error('No bot token.')
  const sent = await rest('POST', `/channels/${m.thread || d.channelId}/messages`, messageFor(m))
  // A question an agent asked: your reply under it goes back to that agent.
  if (m.replyTo && sent?.id) {
    const map = readJson(REPLIES_FILE, {})
    map[sent.id] = m.replyTo
    writeJson(REPLIES_FILE, Object.fromEntries(Object.entries(map).slice(-300)))
  }
  return sent
}

/** Sends a test message, from the UI. */
export async function sendTest() {
  await send({ kind: 'brief', title: 'Connected', text: 'The pipeline can reach this channel. Notes you switched on will arrive here; write here to ask it to look into something.' })
}

// ---------------------------------------------------------------- pairing

export function startPairing() {
  if (status.state !== 'connected') throw new Error('Connect the bot first: it has to be online to pair.')
  pairing = { code: String(randomInt(100000, 1000000)), until: Date.now() + 10 * 60_000 }
  return pairing.code
}

function pairWith(i, code) {
  if (!pairing || pairing.until < Date.now() || String(code).trim() !== pairing.code) return 'That code is wrong or has expired. Make a new one in the pipeline UI (Limits, Discord).'
  if (!i.guild_id) return 'Pair in the private channel you want messages in, not in a direct message.'
  pairing = null
  const userId = i.member?.user?.id
  saveSettings({ discord: { ...discordSettings(), enabled: true, userId, channelId: i.channel_id, guildId: i.guild_id } })
  return 'Paired. This channel now gets the pipeline\'s messages, and only you can give it commands.'
}

// ---------------------------------------------------------------- commands

async function registerCommands(guildId) {
  if (!appId || registered.has(guildId)) return
  const repoChoices = repos()
    .slice(0, 25)
    .map((r) => ({ name: r.name.split('/').pop().slice(0, 100), value: r.name }))
  const agentChoices = (hooks.agents?.() || []).slice(0, 25).map((a) => ({ name: a.name.slice(0, 100), value: a.id }))
  const repoOpt = (required) => ({ type: 3, name: 'repo', description: 'Which repo', required, ...(repoChoices.length ? { choices: repoChoices } : {}) })
  const commands = [
    { name: 'pair', description: 'Pair this channel with the pipeline', options: [{ type: 3, name: 'code', description: 'The code the UI shows', required: true }] },
    { name: 'status', description: 'Runners, queues, waiting pull requests and plan usage' },
    { name: 'pause', description: "Stop a repo's runner", options: [repoOpt(true)] },
    { name: 'resume', description: "Start a repo's runner", options: [repoOpt(true)] },
    { name: 'ask', description: 'A note to a crew agent', options: [{ type: 3, name: 'agent', description: 'Which agent', required: true, ...(agentChoices.length ? { choices: agentChoices } : {}) }, { type: 3, name: 'text', description: 'What to ask', required: true }] },
    { name: 'brief', description: 'A brief from the messenger, now' },
    { name: 'quiet', description: 'Only blockers for a while', options: [{ type: 4, name: 'hours', description: 'How many hours (0 ends it)', required: true, min_value: 0, max_value: 24 }] },
    { name: 'look', description: 'Look into something in a repo', options: [{ type: 3, name: 'question', description: 'What to look into', required: true }, repoOpt(false)] }
  ]
  await rest('PUT', `/applications/${appId}/guilds/${guildId}/commands`, commands)
  registered.add(guildId)
}

/** Re-registers commands, so new repos and agents appear in their choices. */
export function refreshCommands() {
  registered.clear()
  const g = discordSettings().guildId
  if (g && status.state === 'connected') registerCommands(g).catch(() => {})
}

const userOf = (i) => i.member?.user?.id || i.user?.id || i.author?.id
/** Only the paired account, and only in its channel or a thread under it. */
export function allowed(d, userId, channelId, parentId) {
  return Boolean(d.userId) && userId === d.userId && (channelId === d.channelId || parentId === d.channelId)
}

const reply = (i, content, ephemeral = false) => rest('POST', `/interactions/${i.id}/${i.token}/callback`, { type: 4, data: { content: content.slice(0, 1990), flags: ephemeral ? 64 : 0, allowed_mentions: { parse: [] } } })
const defer = (i, update = false) => rest('POST', `/interactions/${i.id}/${i.token}/callback`, { type: update ? 6 : 5 })
const finish = (i, content) => rest('PATCH', `/webhooks/${appId}/${i.token}/messages/@original`, { content: content.slice(0, 1990), allowed_mentions: { parse: [] } })
const followUp = (i, content) => rest('POST', `/webhooks/${appId}/${i.token}`, { content: content.slice(0, 1990), flags: 64, allowed_mentions: { parse: [] } })

async function onInteraction(i) {
  const d = discordSettings()
  const opts = Object.fromEntries((i.data?.options || []).map((o) => [o.name, o.value]))
  if (i.type === 2 && i.data.name === 'pair') return reply(i, pairWith(i, opts.code), true)
  if (!allowed(d, userOf(i), i.channel_id, i.channel?.parent_id)) return reply(i, 'This bot only takes commands from the account it is paired with, in its channel.', true)
  if (i.type === 2) return onCommand(i, i.data.name, opts)
  if (i.type === 3) return onButton(i, i.data.custom_id)
}

async function onCommand(i, name, o) {
  const h = hooks
  await defer(i)
  try {
    let out
    if (name === 'status') out = await h.status()
    else if (name === 'pause') out = await h.stopRunner(o.repo)
    else if (name === 'resume') out = await h.startRunner(o.repo)
    else if (name === 'ask') out = h.askAgent(o.agent, o.text)
    else if (name === 'brief') out = await h.brief()
    else if (name === 'quiet') {
      const hours = Number(o.hours) || 0
      saveSettings({ discord: { ...discordSettings(), quietUntil: hours ? Date.now() + hours * 3600_000 : 0 } })
      out = hours ? `Quiet for ${hours} hour${hours === 1 ? '' : 's'}: only blockers and answers you asked for.` : 'Quiet ended.'
    } else if (name === 'look') {
      await finish(i, `Looking into: ${o.question}`)
      const msg = await rest('GET', `/channels/${i.channel_id}/messages?limit=1`)
      await h.look({ text: o.question, repo: o.repo || '', channelId: i.channel_id, messageId: msg?.[0]?.id })
      return
    }
    await finish(i, String(out || 'Done.'))
    if (['pause', 'resume'].includes(name)) addEvidence(o.repo, 'discord', name, `${name === 'pause' ? 'Paused' : 'Resumed'} from Discord`)
  } catch (error) {
    await finish(i, `Could not: ${String(error.message).split('\n')[0]}`)
  }
}

/** Replaces a message's buttons with a line saying what happened. */
async function settle(i, line, components = []) {
  const m = i.message
  const embeds = (m.embeds || []).map((e) => ({ ...e, footer: { text: `${e.footer?.text ? `${e.footer.text} · ` : ''}${line}`.slice(0, 2000) } }))
  await rest('PATCH', `/channels/${m.channel_id}/messages/${m.id}`, { embeds, components })
}

async function onButton(i, id) {
  const h = hooks
  const [kind, verb, ...rest] = id.split(':')
  await defer(i, true)
  try {
    if (kind === 'ask') {
      await h.decideCrew(rest[0], verb === 'y')
      return settle(i, verb === 'y' ? 'Approved' : 'Declined')
    }
    if (kind === 'held') {
      const number = Number(rest.at(verb === 'c' ? -2 : -1))
      const repo = rest.slice(0, verb === 'c' ? -2 : -1).join(':')
      if (!discordSettings().heldFromDiscord) return followUp(i, 'Approving held changes from Discord is switched off (Limits, Discord). Use the UI.')
      if (verb === 'y') {
        const until = Date.now() + CONFIRM_MS
        return settle(i, 'Press Confirm within a minute to merge', row([
          { id: `held:c:${repo}:${number}:${until}`, label: 'Confirm merge', style: 'no' },
          { id: `held:x:${repo}:${number}`, label: 'Cancel' }
        ]))
      }
      if (verb === 'x') return settle(i, 'Not merged', row([{ id: `held:y:${repo}:${number}`, label: 'Approve', style: 'ok' }]))
      if (verb === 'c') {
        if (Date.now() > Number(rest.at(-1))) return settle(i, 'Confirm expired', row([{ id: `held:y:${repo}:${number}`, label: 'Approve', style: 'ok' }]))
        const how = await h.merge(repo, number, 'you, from Discord')
        return settle(i, how === 'merged' ? 'Merged by you' : 'GitHub merges it once its requirements are met')
      }
    }
    if (kind === 'merge') {
      const number = Number(rest.at(-1))
      const repo = rest.slice(0, -1).join(':')
      if (verb === 'hold') {
        await h.hold(repo, number)
        return settle(i, 'Held: it waits for you')
      }
      if (verb === 'now') {
        await h.mergeNow(repo, number)
        return settle(i, 'Merging now')
      }
    }
    if (kind === 'look') {
      const out = await h.lookButton(verb, rest, i)
      return out ? settle(i, out) : null
    }
    await followUp(i, 'That button is no longer known.')
  } catch (error) {
    await followUp(i, `Could not: ${String(error.message).split('\n')[0]}`)
  }
}

// ---------------------------------------------------------------- plain messages

async function onMessage(m) {
  if (m.author?.bot) return
  const d = discordSettings()
  const parent = hooks.threadParent?.(m.channel_id)
  if (!allowed(d, m.author?.id, m.channel_id, parent)) return
  let text = String(m.content || '')
  if (status.bot) text = text.replaceAll(`<@${status.bot.id}>`, '').trim()
  if (!text) return
  // A reply under an agent's question is your answer to it.
  const ref = m.message_reference?.message_id
  const map = ref ? readJson(REPLIES_FILE, {}) : {}
  if (ref && map[ref]) {
    hooks.answerNote(map[ref], text)
    await rest('PUT', `/channels/${m.channel_id}/messages/${m.id}/reactions/${encodeURIComponent('✅')}/@me`).catch(() => {})
    return
  }
  if (parent) return hooks.threadMessage(m.channel_id, text)
  await hooks.look({ text, repo: '', channelId: m.channel_id, messageId: m.id })
}

/** Opens a thread under a message (or a new one in the channel) and returns its id. */
export async function openThread(channelId, messageId, name) {
  const title = String(name || 'Look into it').replace(/\s+/g, ' ').slice(0, 90)
  const t = messageId
    ? await rest('POST', `/channels/${channelId}/messages/${messageId}/threads`, { name: title, auto_archive_duration: 1440 })
    : await rest('POST', `/channels/${channelId}/threads`, { name: title, type: 11, auto_archive_duration: 1440 })
  return t.id
}

export async function sendTo(channelId, m) {
  return rest('POST', `/channels/${channelId}/messages`, messageFor(m))
}

export const _test = { rest }
