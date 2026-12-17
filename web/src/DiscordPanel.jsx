// Discord: connect the bot, pair a channel, and choose what it sends.
import { useEffect, useState } from 'react'
import { post } from './api.js'
import { Button, ConfirmButton, Field, ModelSelect, Panel, Pill, inputClass } from './ui.jsx'

const MODE_NAME = { send: 'Send now', digest: 'In the digest', off: 'Off' }
const MODE_TONE = { send: 'text-mint', digest: 'text-cyan', off: 'text-dim' }
const STATE_TONE = { connected: 'mint', connecting: 'cyan', error: 'coral', off: 'plain' }

function Setup({ d, fail, toast }) {
  const [token, setToken] = useState('')
  const [code, setCode] = useState(d.pairing || '')
  const act = (body, done) =>
    post('discord', body)
      .then(done)
      .catch(fail)
  const paired = Boolean(d.settings.channelId)
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Pill tone={STATE_TONE[d.state] || 'plain'}>{d.state}</Pill>
        <span className="text-sm">
          {d.bot ? `Bot: ${d.bot.name}` : d.hasToken ? 'Token saved' : 'No bot yet'}
          {paired ? ' · paired with a channel' : ''}
          {d.note ? ` · ${d.note}` : ''}
        </span>
      </div>
      {!d.hasToken || d.state === 'error' ? (
        <>
          <ol className="m-0 flex flex-col gap-1 pl-5 text-sm text-dim">
            <li>In the Discord Developer Portal, make a New Application, open Bot, and press Reset Token. Copy it.</li>
            <li>On the same page, switch on Message Content Intent, so you can write to it in plain words.</li>
            <li>Under OAuth2, URL Generator, tick bot and applications.commands, then Send Messages, Create Public Threads, Send Messages in Threads and Read Message History. Open the URL and add the bot to a private server of your own.</li>
            <li>Paste the token here. It is saved on this computer only and never shown again.</li>
          </ol>
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              act({ action: 'token', token }, () => {
                setToken('')
                toast({ tone: 'mint', title: 'Token saved', text: 'The bot is connecting.' })
              })
            }}
          >
            <label htmlFor="discord-token" className="sr-only">
              Bot token
            </label>
            <input id="discord-token" type="password" autoComplete="off" className={`${inputClass} min-w-0 flex-1 basis-72`} value={token} onChange={(e) => setToken(e.target.value)} placeholder="Bot token" />
            <Button tone="cyan" type="submit" disabled={!token.trim()}>
              Connect
            </Button>
          </form>
        </>
      ) : !paired ? (
        <div className="flex flex-col gap-2">
          <p className="m-0 text-sm">Pair the channel: make a code, then type <code className="font-mono">/pair</code> with it in the private channel you want messages in.</p>
          <div className="flex flex-wrap items-center gap-3">
            <Button tone="amber" disabled={d.state !== 'connected'} onClick={() => act({ action: 'pair' }, (r) => setCode(r.code))}>
              Make a pairing code
            </Button>
            {code && <span className="font-mono text-2xl font-bold tracking-[0.2em] text-amber">{code}</span>}
            {code && <span className="text-xs text-dim">Good for 10 minutes.</span>}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1">
          <Button shape="left" onClick={() => act({ action: 'test' }, () => toast({ tone: 'mint', title: 'Sent', text: 'Look in your channel.' }))}>
            Send a test
          </Button>
          <Button shape="mid" onClick={() => act({ action: 'pair' }, (r) => setCode(r.code))}>
            Pair another channel
          </Button>
          <ConfirmButton shape="right" confirm="Press again to disconnect" onConfirm={() => act({ action: 'forget' }, () => toast({ tone: 'amber', title: 'Disconnected', text: 'The token is deleted.' }))}>
            Disconnect
          </ConfirmButton>
          {code && <span className="ml-3 self-center font-mono text-xl font-bold tracking-[0.2em] text-amber">{code}</span>}
        </div>
      )}
    </div>
  )
}

export default function DiscordPanel({ state, fail, toast }) {
  const d = state.discord
  const [form, setForm] = useState(() => d?.settings)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    // Pairing fills these in from the server; keep the rest of what is being edited.
    if (d) setForm((f) => ({ ...f, userId: d.settings.userId, channelId: d.settings.channelId, enabled: d.settings.enabled }))
  }, [d?.settings.channelId, d?.settings.enabled])
  if (!d || !form) return null
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))
  const agents = (state.crew?.agents || []).filter((a) => !a.broken)
  const save = async () => {
    setSaving(true)
    try {
      setForm(await post('discord', { action: 'settings', discord: form }))
      toast({ tone: 'mint', title: 'Discord settings saved', text: 'They apply from the next message.' })
    } catch (error) {
      fail(error)
    }
    setSaving(false)
  }
  return (
    <Panel title="Discord" aside="one private channel, one person: you">
      <Setup d={d} fail={fail} toast={toast} />
      {d.settings.channelId && (
        <>
          <label htmlFor="discord-on" className="flex min-h-11 items-center gap-3 border-t border-line pt-4 text-[15px]">
            <input id="discord-on" type="checkbox" className="h-5 w-5 accent-[#ffb454]" checked={Boolean(form.enabled)} onChange={(e) => set('enabled', e.target.checked)} />
            Send messages · {d.sentToday} sent today{d.waiting ? `, ${d.waiting} waiting for the digest` : ''}
          </label>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-4">
            <Field label="Messenger" hint="Speaks for the crew. Others go through it unless set to Direct on the Crew screen.">
              <select id="discord-messenger" className={inputClass} value={form.messenger} onChange={(e) => set('messenger', e.target.value)}>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Digest">
              <select id="discord-digest" className={inputClass} value={form.digest} onChange={(e) => set('digest', e.target.value)}>
                <option value="morning">Morning, 7 am</option>
                <option value="hourly">Hourly</option>
                <option value="both">Morning and hourly</option>
              </select>
            </Field>
            <Field label="Messages a day" hint="Blockers do not count.">
              <input id="discord-cap" className={inputClass} type="number" min="1" max="200" value={form.maxPerDay} onChange={(e) => set('maxPerDay', e.target.value)} />
            </Field>
            <Field label="Quiet from" hint="Only blockers come through.">
              <input id="discord-quiet-from" className={inputClass} type="time" value={form.quiet.from} onChange={(e) => set('quiet', { ...form.quiet, from: e.target.value })} />
            </Field>
            <Field label="until">
              <input id="discord-quiet-until" className={inputClass} type="time" value={form.quiet.until} onChange={(e) => set('quiet', { ...form.quiet, until: e.target.value })} />
            </Field>
            <Field label="Model for look-into" hint="Sonnet answers most questions well within $1.">
              <ModelSelect id="discord-look-model" value={form.lookModel} onChange={(v) => set('lookModel', v)} />
            </Field>
            <Field label="Cap per look-into ($)" hint={state.settings.useApiKey ? 'For each question, billed to the API key.' : 'Only when billing an API key. On your plan, plan usage is the limit.'}>
              <input id="discord-look-cap" className={inputClass} type="number" min="0.1" max="20" step="0.1" value={form.lookCapUsd} onChange={(e) => set('lookCapUsd', e.target.value)} />
            </Field>
          </div>
          <label htmlFor="discord-held" className="flex min-h-11 items-center gap-3 text-[15px]">
            <input id="discord-held" type="checkbox" className="h-5 w-5 accent-[#ffb454]" checked={Boolean(form.heldFromDiscord)} onChange={(e) => set('heldFromDiscord', e.target.checked)} />
            Approve held changes from Discord (Approve, then Confirm within a minute)
          </label>
          <div className="overflow-x-auto">
            <table className="w-full max-w-2xl border-collapse text-[15px]">
              <tbody>
                {Object.entries(d.kinds).map(([k, info]) => (
                  <tr key={k} className="border-b border-line">
                    <td className="py-1.5 pr-3">
                      <label htmlFor={`discord-ev-${k}`}>{info.name}</label>
                      <span className="block text-xs text-dim">{info.hint}</span>
                    </td>
                    <td className="w-44 py-1.5">
                      <select id={`discord-ev-${k}`} className={`${inputClass} w-full ${MODE_TONE[form.events[k]]}`} value={form.events[k]} onChange={(e) => set('events', { ...form.events, [k]: e.target.value })}>
                        {Object.entries(MODE_NAME).map(([v, n]) => (
                          <option key={v} value={v}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Button tone="amber" shape="left" className="self-start" disabled={saving} onClick={save}>
            {saving ? 'Saving…' : 'Save Discord settings'}
          </Button>
        </>
      )}
    </Panel>
  )
}
