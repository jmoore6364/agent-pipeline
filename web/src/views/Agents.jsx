import { motion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../api.js'
import { chatBus, takeWantedChat } from '../lib.js'
import { PreviewCard, previewId } from './Previews.jsx'
import { Button, ConfirmButton, Dot, Empty, Panel, usd } from '../ui.jsx'

const MODE_INFO = {
  plan: 'Read-only. The agent reads the code in your checkout and answers or plans. It cannot change anything.',
  code: 'The agent edits files in a worktree and branch of its own (chat/<id>), never in your checkout. It can install packages, run the checks and run the app from its worktree. Open PR turns its changes into a pull request.'
}

/** Agent prose with code fences and inline code; everything else is shown as written. */
function Prose({ text }) {
  return text.split(/```/).map((part, i) =>
    i % 2 ? (
      <pre key={i} className="my-2 overflow-x-auto rounded border border-line bg-ink p-3 font-mono text-xs leading-relaxed">
        {part.replace(/^[a-z]*\n/, '')}
      </pre>
    ) : (
      <span key={i} className="whitespace-pre-wrap">
        {part.split(/(`[^`\n]+`)/).map((bit, j) =>
          bit.startsWith('`') && bit.endsWith('`') && bit.length > 2 ? (
            <code key={j} className="font-mono text-[13px] text-cyan">
              {bit.slice(1, -1)}
            </code>
          ) : (
            bit
          )
        )}
      </span>
    )
  )
}

function Tools({ tools }) {
  if (!tools?.length) return null
  return (
    <details className="text-xs text-dim">
      <summary className="min-h-6 cursor-pointer font-mono">
        {tools.length} tool {tools.length === 1 ? 'call' : 'calls'}
      </summary>
      <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 font-mono">
        {tools.map((tool, i) => (
          <li key={i} className="break-all">
            {tool.name} {tool.target}
          </li>
        ))}
      </ul>
    </details>
  )
}

function Message({ message, onResend }) {
  if (message.role === 'user') {
    return <div className="max-w-[85%] self-end rounded-[14px_14px_2px_14px] bg-[#15304a] px-3.5 py-2.5 text-[15px] leading-snug whitespace-pre-wrap">{message.text}</div>
  }
  if (message.role === 'note') {
    return (
      <div className="flex flex-wrap items-center gap-3 self-start rounded border border-coral px-3 py-2 text-sm text-coral">
        <span>{message.text}</span>
        {onResend && (
          <Button tone="violet" onClick={onResend}>
            Resend
          </Button>
        )}
      </div>
    )
  }
  return (
    <div className="flex max-w-[94%] flex-col gap-2 self-start rounded-[14px_14px_14px_2px] border border-line bg-raised px-3.5 py-3 text-[15px] leading-normal">
      <div>
        <Prose text={message.text} />
      </div>
      <Tools tools={message.tools} />
      {message.cost_usd != null && (
        <span className="font-mono text-xs text-dim">
          {message.mode} · {usd(message.cost_usd)} est.
        </span>
      )}
    </div>
  )
}

/** A code chat's own app (run from its worktree) and its pull request. */
function ChatWork({ state, session, busy, fail, toast }) {
  const [pr, setPr] = useState(undefined) // undefined while looking, null when there is none
  const [opening, setOpening] = useState(false)
  const repoEntry = state.repos.find((r) => r.name === session.repo)
  const hasApps = repoEntry?.apps?.length > 0
  const preview = (state.previews || []).find((p) => p.id === previewId(session.repo, null, session.id))

  useEffect(() => {
    let stop = false
    setPr(undefined)
    get('chat/pr', { session: session.id }).then((r) => !stop && setPr(r.pr), () => !stop && setPr(null))
    return () => {
      stop = true
    }
  }, [session.id])

  const runApp = () =>
    post('previews', { action: 'launch', repo: session.repo, chat: session.id })
      .then(() => toast({ tone: 'cyan', title: 'Starting the app', text: 'From this chat’s worktree. It installs what it needs first.' }))
      .catch(fail)

  const openPr = () => {
    setOpening(true)
    post('chat/pr', { session: session.id })
      .then((r) => {
        setPr({ number: r.number, url: r.url })
        toast({ tone: 'mint', title: r.updated ? `Pushed to #${r.number}` : `Opened #${r.number}`, text: r.url })
      }, fail)
      .finally(() => setOpening(false))
  }

  return (
    <div className="flex flex-col gap-2.5">
      {preview ? (
        <PreviewCard preview={preview} repo={{ name: session.repo }} fail={fail} toast={toast} />
      ) : null}
      <div className="flex flex-wrap items-center gap-2.5">
        {hasApps && !preview && (
          <Button tone="violet" onClick={runApp} disabled={busy}>
            Run the app
          </Button>
        )}
        <Button tone="mint" onClick={openPr} disabled={busy || opening}>
          {opening ? 'Pushing…' : pr ? `Push changes to #${pr.number}` : 'Open PR'}
        </Button>
        {pr && (
          <a href={pr.url} target="_blank" rel="noreferrer" className="text-sm font-semibold text-cyan">
            #{pr.number} on GitHub
          </a>
        )}
        <span className="flex-1 text-xs text-dim">
          {pr ? 'Push changes adds what the agent has done since.' : 'Open PR commits what the agent changed and opens a pull request into the base branch.'}
        </span>
      </div>
    </div>
  )
}

export default function Agents({ state, repo, fail, toast }) {
  const [sessions, setSessions] = useState([])
  const [active, setActive] = useState(() => takeWantedChat()) // session id, or null for a new chat
  const [messages, setMessages] = useState([])
  const [live, setLive] = useState(null) // { text, tools } while the agent is answering
  const [mode, setMode] = useState('plan')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const activeRef = useRef(active)
  const bottom = useRef(null)
  activeRef.current = active

  const loadSessions = useCallback(() => get('chat/sessions').then(setSessions, fail), [fail])
  const loadMessages = useCallback(
    (id) =>
      get('chat/messages', { session: id }).then((data) => {
        if (activeRef.current !== id) return
        setMessages(data.messages)
        if (data.session) setMode(data.session.mode)
        setLive(data.running ? data.live || { text: '', tools: [] } : null)
      }, fail),
    [fail]
  )

  useEffect(() => {
    loadSessions()
  }, [loadSessions])

  useEffect(() => {
    setMessages([])
    setLive(null)
    if (active) loadMessages(active)
  }, [active, loadMessages])

  useEffect(() => {
    const onChat = ({ detail }) => {
      if (detail.type === 'done' || detail.type === 'error') loadSessions()
      if (detail.session !== activeRef.current) return
      if (detail.type === 'start') setLive({ text: '', tools: [] })
      else if (detail.type === 'delta') setLive((l) => ({ text: (l?.text || '') + detail.text, tools: l?.tools || [] }))
      else if (detail.type === 'tool') setLive((l) => ({ text: l?.text || '', tools: [...(l?.tools || []), detail.tool] }))
      else loadMessages(detail.session)
    }
    // Fix with an agent, pressed while this view is open.
    const onOpen = ({ detail }) => {
      takeWantedChat()
      loadSessions()
      activeRef.current = detail
      setActive(detail)
    }
    chatBus.addEventListener('chat', onChat)
    chatBus.addEventListener('open', onOpen)
    return () => {
      chatBus.removeEventListener('chat', onChat)
      chatBus.removeEventListener('open', onOpen)
    }
  }, [loadMessages, loadSessions])

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [messages, live])

  const session = sessions.find((s) => s.id === active)
  const chatRepo = session?.repo || repo?.name

  const send = (event) => {
    event.preventDefault()
    return sendText(draft.trim(), mode)
  }

  // An interrupted message can be sent again as it was.
  const resendable = (() => {
    const last = messages[messages.length - 1]
    if (live || last?.role !== 'note' || !/^Interrupted:/.test(last.text)) return null
    const asked = [...messages].reverse().find((m) => m.role === 'user')
    return asked ? () => sendText(asked.text, asked.mode || mode) : null
  })()

  const sendText = async (text, mode) => {
    if (!text || sending || live) return
    setSending(true)
    try {
      const { session: id } = await post('chat/send', { session: active, repo: chatRepo, mode, text })
      if (text === draft.trim()) setDraft('')
      activeRef.current = id
      setActive(id)
      setMessages((list) => [...list, { id: `pending-${Date.now()}`, role: 'user', text }])
      setLive({ text: '', tools: [] })
      loadSessions()
    } catch (error) {
      fail(error)
    }
    setSending(false)
  }

  const openTerminal = () =>
    post('chat/terminal', { session: active }).then(() => {
      toast({ tone: 'violet', title: 'Opened in Claude Code', text: 'A terminal window has the conversation. Ask it there for an artifact.' })
      loadSessions()
    }, fail)

  // While the chat is open in a terminal, notice when that window closes.
  const openElsewhere = Boolean(session?.terminal)
  useEffect(() => {
    if (!openElsewhere) return
    const timer = setInterval(loadSessions, 5000)
    return () => clearInterval(timer)
  }, [openElsewhere, loadSessions])

  const remove = () =>
    post('chat/delete', { session: active }).then(() => {
      setActive(null)
      loadSessions()
    }, fail)

  if (!repo) return <Empty>Add a repository first.</Empty>

  return (
    <div className="flex flex-wrap items-stretch gap-5">
      <Panel title="Chats" className="flex-1 basis-60">
        <Button tone={active === null ? 'cyan' : 'ghost'} shape="left" onClick={() => setActive(null)}>
          New chat
        </Button>
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                aria-pressed={s.id === active}
                onClick={() => setActive(s.id)}
                className={`flex min-h-11 w-full flex-col gap-0.5 rounded border bg-transparent px-3 py-2 text-left text-text ${s.id === active ? 'border-cyan' : 'border-line hover:border-edge'}`}
              >
                <span className="flex items-center gap-2 text-sm">
                  {s.running && <Dot tone="amber" pulse />}
                  <span className="line-clamp-2">{s.title}</span>
                </span>
                <span className="font-mono text-[11px] text-dim">
                  {s.repo.split('/').pop()} · {s.mode} · {usd(s.cost_usd)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {sessions.length === 0 && <p className="m-0 text-sm text-dim">No chats yet.</p>}
      </Panel>

      <Panel
        title="Agent comms"
        aside={session ? `${session.repo} · ${usd(session.cost_usd)} est. so far` : `new chat · ${chatRepo}`}
        corner="rounded-[6px_28px_6px_6px]"
        className="flex-[4] basis-[480px]"
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div role="group" aria-label="Mode" className="flex gap-1">
            {state.modes.map((m, i) => (
              <Button
                key={m}
                aria-pressed={mode === m}
                tone={mode === m ? 'amber' : 'ghost'}
                shape={i === 0 ? 'left' : i === state.modes.length - 1 ? 'right' : 'mid'}
                onClick={() => setMode(m)}
              >
                {m}
              </Button>
            ))}
          </div>
          {session && !live && (
            <span className="ml-auto flex flex-wrap gap-2">
              {session.claude_session && !session.terminal && (
                <Button tone="violet" onClick={openTerminal} title="Opens this conversation in an interactive Claude Code, where it can make artifacts">
                  Continue in Claude Code
                </Button>
              )}
              {!session.terminal && (
                <ConfirmButton confirm="Press again to delete" onConfirm={remove}>
                  Delete chat
                </ConfirmButton>
              )}
            </span>
          )}
        </div>
        {session?.terminal && (
          <p className="m-0 rounded border border-violet px-3 py-2 text-sm">
            This chat is open in a Claude Code terminal window, where it can make artifacts. Close that window to carry on here: the agent remembers what was said
            there, though it is not shown in this chat.
          </p>
        )}
        <p className="m-0 text-sm text-dim">{MODE_INFO[mode]}</p>
        {session?.worktree && <p className="m-0 font-mono text-xs break-all text-dim">Worktree: {session.worktree}</p>}
        {session?.worktree && <ChatWork state={state} session={session} busy={Boolean(live)} fail={fail} toast={toast} />}

        <div className="flex max-h-[60vh] min-h-64 flex-col gap-3 overflow-y-auto pr-1">
          {messages.length === 0 && !live && (
            <Empty>
              Ask about the code, or ask for a change. Each message runs an agent on your{' '}
              {state.settings.useApiKey ? 'API key' : 'subscription'}, capped at {usd(state.settings.stageBudgetUsd)}.
            </Empty>
          )}
          {messages.map((message) => (
            <Message key={message.id} message={message} onResend={message === messages[messages.length - 1] ? resendable : null} />
          ))}
          {live && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex max-w-[94%] flex-col gap-2 self-start rounded-[14px_14px_14px_2px] border border-amber bg-raised px-3.5 py-3 text-[15px] leading-normal">
              {live.text && (
                <div>
                  <Prose text={live.text} />
                </div>
              )}
              <span className="flex items-center gap-2 text-sm text-amber">
                <Dot tone="amber" pulse />
                {live.tools.length ? `Working: ${live.tools.at(-1).name} ${live.tools.at(-1).target}`.slice(0, 120) : 'Agent is working'}
              </span>
            </motion.div>
          )}
          <div ref={bottom} />
        </div>

        <form onSubmit={send} className="flex gap-2">
          <label className="flex min-w-0 flex-1 flex-col">
            <span className="sr-only">Message the agent</span>
            <textarea
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) send(e)
              }}
              placeholder="Message the agent. Enter sends, Shift+Enter adds a line."
              className="box-border min-h-11 resize-y rounded-[22px_4px_4px_22px] border border-edge bg-ink px-4 py-2.5 font-sans text-[15px] text-text placeholder:text-dim"
            />
          </label>
          {live ? (
            <Button tone="coral" shape="right" onClick={() => post('chat/stop', { session: active }).catch(fail)}>
              Stop
            </Button>
          ) : (
            <Button type="submit" tone="cyan" shape="right" disabled={sending || !draft.trim() || openElsewhere}>
              Send
            </Button>
          )}
        </form>
      </Panel>
    </div>
  )
}
