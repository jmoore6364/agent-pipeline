// The command center's own storage: chat sessions and their messages.
// The pipeline's state (status, ledger, run records) stays in its JSON files,
// which the runners write; this database only holds what the UI adds.

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { HOME } from './core.mjs'

let db

/** Opens the database on first use. `node:sqlite` is built into Node 22.5 and later. */
async function open() {
  if (db) return db
  // The module prints an "experimental" warning when it loads; say nothing about that one.
  const emit = process.emitWarning
  process.emitWarning = (warning, ...rest) => {
    if (!/SQLite is an experimental feature/.test(String(warning?.message || warning))) emit.call(process, warning, ...rest)
  }
  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch {
    throw new Error('Chat needs Node 22.5 or later (it uses the built-in SQLite).')
  } finally {
    process.emitWarning = emit
  }
  mkdirSync(HOME, { recursive: true })
  db = new sqlite.DatabaseSync(path.join(HOME, 'command.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      title TEXT NOT NULL,
      mode TEXT NOT NULL,
      claude_session TEXT,
      worktree TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      mode TEXT,
      text TEXT NOT NULL,
      tools TEXT,
      cost_usd REAL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_session ON messages(session_id, id);
  `)
  return db
}

const now = () => new Date().toISOString()

export async function listSessions() {
  return (await open()).prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 100').all()
}

export async function getSession(id) {
  return (await open()).prepare('SELECT * FROM sessions WHERE id = ?').get(id)
}

export async function createSession({ repo, title, mode }) {
  const at = now()
  const { lastInsertRowid } = (await open())
    .prepare('INSERT INTO sessions (repo, title, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(repo, title, mode, at, at)
  return getSession(Number(lastInsertRowid))
}

const SESSION_FIELDS = ['title', 'mode', 'claude_session', 'worktree', 'cost_usd']

export async function updateSession(id, patch) {
  const keys = Object.keys(patch).filter((key) => SESSION_FIELDS.includes(key))
  const sets = [...keys.map((key) => `${key} = ?`), 'updated_at = ?'].join(', ')
  ;(await open()).prepare(`UPDATE sessions SET ${sets} WHERE id = ?`).run(...keys.map((key) => patch[key]), now(), id)
}

export async function deleteSession(id) {
  const d = await open()
  d.prepare('DELETE FROM messages WHERE session_id = ?').run(id)
  d.prepare('DELETE FROM sessions WHERE id = ?').run(id)
}

export async function listMessages(sessionId) {
  return (await open())
    .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id')
    .all(sessionId)
    .map((m) => ({ ...m, tools: m.tools ? JSON.parse(m.tools) : [] }))
}

export async function addMessage({ sessionId, role, mode = null, text, tools = [], costUsd = null }) {
  const { lastInsertRowid } = (await open())
    .prepare('INSERT INTO messages (session_id, role, mode, text, tools, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(sessionId, role, mode, text, tools.length ? JSON.stringify(tools) : null, costUsd, now())
  return Number(lastInsertRowid)
}
