// Shared pieces of the console look.

import { useEffect, useState } from 'react'
import { MODELS } from './lib.js'

export const usd = (n) => `$${Number(n || 0).toFixed(2)}`

const TONES = {
  amber: 'bg-amber text-[#1a1203]',
  cyan: 'bg-cyan text-[#04202b]',
  coral: 'bg-coral text-[#200704]',
  violet: 'bg-violet text-[#150b33]',
  mint: 'bg-mint text-[#062415]',
  ghost: 'bg-ink text-text border border-edge hover:border-cyan'
}

const SHAPES = { left: 'rounded-[22px_4px_4px_22px]', right: 'rounded-[4px_22px_22px_4px]', mid: 'rounded-[4px]', pill: 'rounded-[22px]' }

export function Button({ tone = 'ghost', shape = 'pill', className = '', ...props }) {
  return (
    <button
      type="button"
      className={`min-h-11 px-4 text-[13px] font-bold tracking-[0.12em] uppercase transition-[filter,border-color] hover:brightness-110 ${TONES[tone]} ${SHAPES[shape]} ${className}`}
      {...props}
    />
  )
}

/** A button that asks once more before it acts: the first press arms it for a few seconds. */
export function ConfirmButton({ children, confirm = 'Press again to confirm', onConfirm, ...props }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(timer)
  }, [armed])
  return (
    <Button
      {...props}
      onClick={() => {
        if (!armed) return setArmed(true)
        setArmed(false)
        onConfirm()
      }}
    >
      {armed ? confirm : children}
    </Button>
  )
}

export function Panel({ title, aside, corner = '', className = '', children }) {
  return (
    <section className={`relative flex min-w-0 flex-col gap-4 border border-line bg-panel p-5 ${corner || 'rounded-md'} ${className}`}>
      {(title || aside) && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          {title && <h2 className="m-0 text-xl font-bold tracking-[0.1em] uppercase">{title}</h2>}
          {aside && <span className="font-mono text-xs text-dim">{aside}</span>}
        </div>
      )}
      {children}
    </section>
  )
}

const DOTS = { mint: 'bg-mint', amber: 'bg-amber', coral: 'bg-coral', cyan: 'bg-cyan', violet: 'bg-violet', off: 'bg-[#3a4c6b]' }

export function Dot({ tone = 'mint', pulse = false }) {
  return <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${DOTS[tone]} ${pulse ? 'pulse-dot' : ''}`} />
}

const PILLS = {
  mint: 'bg-[#0f2a22] text-mint',
  amber: 'bg-[#2d210c] text-amber',
  coral: 'bg-[#33140f] text-coral',
  cyan: 'bg-[#0c2533] text-cyan',
  violet: 'bg-[#1e1838] text-violet',
  plain: 'bg-panel text-text border border-line'
}

export function Pill({ tone = 'plain', children }) {
  return (
    <span className={`inline-flex min-h-8 items-center gap-2 rounded-full px-3 text-xs font-semibold tracking-[0.1em] uppercase ${PILLS[tone]}`}>
      {children}
    </span>
  )
}

export function Stat({ label, value, note, tone = 'amber' }) {
  const color = { amber: 'text-amber border-amber', cyan: 'text-cyan border-cyan', mint: 'text-mint border-mint', violet: 'text-violet border-violet' }[tone]
  return (
    <div className={`notch flex flex-1 basis-48 flex-col gap-1.5 border-t-[3px] bg-panel px-4 py-4 ${color}`}>
      <span className="label">{label}</span>
      <span className="font-mono text-3xl font-bold">{value}</span>
      <span className="text-xs text-dim">{note}</span>
    </div>
  )
}

export function Empty({ children }) {
  return <p className="m-0 rounded-md border border-dashed border-line px-4 py-6 text-center text-sm text-dim">{children}</p>
}

export function Field({ label, hint, children }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="text-xs text-dim">{hint}</span>}
    </label>
  )
}

/**
 * A model chooser: the known models, plus whatever id is set now if it is not
 * one of them, plus "Other…" for typing any id the CLI accepts.
 */
export function ModelSelect({ value = '', onChange, inherit, id }) {
  const known = MODELS.some((m) => m.id === value)
  const [typing, setTyping] = useState(!known)
  if (typing) {
    return (
      <div className="flex gap-2">
        <input id={id} className={`${inputClass} min-w-0 flex-1`} type="text" value={value} placeholder="model id" onChange={(e) => onChange(e.target.value)} />
        <Button onClick={() => setTyping(false)}>List</Button>
      </div>
    )
  }
  return (
    <select id={id} className={inputClass} value={value} onChange={(e) => (e.target.value === '\u0000' ? setTyping(true) : onChange(e.target.value))}>
      {MODELS.map((m) => (
        <option key={m.id} value={m.id}>
          {m.id === '' && inherit ? inherit : m.name}
        </option>
      ))}
      <option value={'\u0000'}>Other…</option>
    </select>
  )
}

export const inputClass =
  'min-h-11 box-border rounded border border-edge bg-ink px-3 font-mono text-sm text-text placeholder:text-dim'
