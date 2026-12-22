// Who speaks in which voice, chosen by ear, and when the ship may speak up by itself.
import { useState } from 'react'
import { post } from '../api.js'
import { Button, Panel, inputClass } from '../ui.jsx'
import { say } from '../voice.js'

/** "en_GB-northern_english_male-medium" reads as "Northern english male · GB · medium". */
function voiceName(v) {
  const [lang, name, quality] = v.id.split('-')
  const who = name.replace(/_/g, ' ')
  return `${who[0].toUpperCase()}${who.slice(1)} · ${lang.split('_')[1] || lang} · ${quality}${v.speakers > 1 ? ` · ${v.speakers} speakers` : ''}`
}

const SAMPLE = {
  ship: 'Merge dojo number 809? Merging cannot be undone. Say confirm or cancel.',
  default: (name) => `${name} here. Peach's base branch fails its backend tests; I have left a note for the pipeline.`
}

export default function Voices({ state, fail }) {
  const voice = state.voice
  const [saving, setSaving] = useState(false)
  if (!voice?.installed || !voice.voices?.length) return null
  const { speech, voices } = voice
  const byId = new Map(voices.map((v) => [v.id, v]))
  const speakers = [{ id: 'ship', name: 'The ship', role: 'read-backs, "Listening"' }, ...(state.crew?.agents || []).filter((a) => !a.broken).map((a) => ({ id: a.id, name: a.name, role: '' })), ...(state.holodeck?.panel || []).map((m) => ({ id: m.id, name: m.call || m.name, role: `Holodeck · ${m.call ? `${m.name}, ` : ''}under ${m.station}` }))]
  const PACK = 'en_GB-vctk-medium'
  const hash = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7)
  const castOf = (id) => speech.cast[id] || { voice: PACK, speaker: hash(id) % 109, rate: 1 }

  const save = async (patch) => {
    setSaving(true)
    try {
      await post('voice', { action: 'speech', speech: patch })
    } catch (error) {
      fail(error)
    } finally {
      setSaving(false)
    }
  }
  const pick = (id, change) => save({ cast: { [id]: { ...castOf(id), ...change } } })
  const play = (s) => say(s.id === 'ship' ? SAMPLE.ship : SAMPLE.default(s.name), s.id, { trial: castOf(s.id), force: true })

  return (
    <Panel title="Voices" aside={`${voices.length} voices on this computer · ▶ to hear one`}>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {speakers.map((s) => {
          const c = castOf(s.id)
          const v = byId.get(c.voice)
          return (
            <li key={s.id} className="flex flex-wrap items-center gap-3 border-b border-line pb-2">
              <span className="w-36 font-bold">
                {s.name}
                {s.role && <span className="block text-xs font-normal text-dim">{s.role}</span>}
              </span>
              <label className="sr-only" htmlFor={`voice-${s.id}`}>
                {s.name}'s voice
              </label>
              <select id={`voice-${s.id}`} value={c.voice} disabled={saving} onChange={(e) => pick(s.id, { voice: e.target.value, speaker: 0 })} className={`${inputClass} w-auto min-w-72 flex-1`}>
                {voices.map((x) => (
                  <option key={x.id} value={x.id}>
                    {voiceName(x)}
                  </option>
                ))}
              </select>
              {v?.speakers > 1 && (
                <label className="flex items-center gap-2 text-sm text-dim">
                  Speaker
                  <input type="number" min="0" max={v.speakers - 1} value={c.speaker ?? 0} disabled={saving} onChange={(e) => pick(s.id, { speaker: Number(e.target.value) })} className={`${inputClass} w-20`} />
                </label>
              )}
              <label className="flex items-center gap-2 text-sm text-dim">
                Pace
                <select value={c.rate ?? 1} disabled={saving} onChange={(e) => pick(s.id, { rate: Number(e.target.value) })} className={`${inputClass} w-auto`}>
                  {[0.85, 1, 1.15, 1.3].map((r) => (
                    <option key={r} value={r}>
                      {r === 1 ? 'normal' : r < 1 ? 'slower' : r < 1.2 ? 'quicker' : 'quick'}
                    </option>
                  ))}
                </select>
              </label>
              <Button onClick={() => play(s)} aria-label={`Hear ${s.name}`}>
                ▶ Play
              </Button>
            </li>
          )
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-4 pt-1 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={speech.announce} disabled={saving} onChange={(e) => save({ announce: e.target.checked })} />
          Crew announce their notes out loud
        </label>
        <label className="flex items-center gap-2 text-dim">
          Quiet from
          <input type="time" value={speech.quietFrom} disabled={saving} onChange={(e) => e.target.value && save({ quietFrom: e.target.value })} className={`${inputClass} w-auto`} />
        </label>
        <label className="flex items-center gap-2 text-dim">
          to
          <input type="time" value={speech.quietTo} disabled={saving} onChange={(e) => e.target.value && save({ quietTo: e.target.value })} className={`${inputClass} w-auto`} />
        </label>
        <span className="text-dim">{voice.quiet ? 'Quiet hours now: the crew only answers you.' : 'In quiet hours the crew only answers you.'}</span>
      </div>
    </Panel>
  )
}
