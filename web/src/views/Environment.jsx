import { useEffect, useState } from 'react'
import { get, post } from '../api.js'
import { Button, ConfirmButton, Empty, Panel, inputClass } from '../ui.jsx'

/** One key: hidden until asked for, then editable in place. */
function EnvRow({ repo, entry, onSaved, fail }) {
  const [value, setValue] = useState(null) // null: not loaded, so not shown
  const [busy, setBusy] = useState(false)

  const show = async () => {
    try {
      setValue((await get('env/value', { repo: repo.name, key: entry.key })).value)
    } catch (error) {
      fail(error)
    }
  }
  const save = async (remove = false) => {
    setBusy(true)
    try {
      onSaved(await post('env', { repo: repo.name, key: entry.key, value: remove ? undefined : value, remove }))
      setValue(null)
    } catch (error) {
      fail(error)
    }
    setBusy(false)
  }

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[#16223a] py-2.5">
      <span className="w-72 max-w-full font-mono text-sm break-all">{entry.key}</span>
      {value === null ? (
        <>
          <span className="flex-1 font-mono text-sm text-dim">{entry.set ? '••••••••' : '(empty)'}</span>
          <Button onClick={show}>Show / edit</Button>
        </>
      ) : (
        <>
          <label className="flex flex-1 basis-64">
            <span className="sr-only">Value of {entry.key}</span>
            <input className={`${inputClass} w-full font-mono`} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck="false" />
          </label>
          <Button tone="mint" shape="left" disabled={busy} onClick={() => save()}>
            Save
          </Button>
          <Button shape="mid" disabled={busy} onClick={() => setValue(null)}>
            Hide
          </Button>
          <ConfirmButton tone="ghost" shape="right" confirm="Press again to remove" onConfirm={() => save(true)}>
            Remove
          </ConfirmButton>
        </>
      )}
    </li>
  )
}

/**
 * The repo's env file (keys, database URL), kept in its main checkout and copied
 * into every worktree, preview and chat. Values are fetched one at a time when shown.
 */
export default function Environment({ repo, fail, toast }) {
  const [info, setInfo] = useState(null)
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')

  useEffect(() => {
    let live = true
    setInfo(null)
    get('env', { repo: repo.name })
      .then((data) => live && setInfo(data))
      .catch((error) => live && fail(error))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again only for another repo
  }, [repo.name])

  const saved = (data) => {
    setInfo(data)
    toast({ tone: 'mint', title: 'Saved', text: `${data.file} is updated. New worktrees get it; press Restart on a running preview to use it there.` })
  }
  const add = async (k = key, v = value) => {
    try {
      saved(await post('env', { repo: repo.name, key: k.trim(), value: v }))
      setKey('')
      setValue('')
    } catch (error) {
      fail(error)
    }
  }

  return (
    <Panel title="Environment" aside={info ? `${info.file} in the main checkout` : ''}>
      {!info && <Empty>Reading the env file…</Empty>}
      {info && (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-dim">
            {info.enabled
              ? `Copied into every worktree the pipeline makes: stories, previews and chats.`
              : `Not copied into worktrees yet: saving a value here turns on envFile in the config.`}
            {!info.ignored && ` ${info.file} is not ignored by git, so it cannot be edited here: add it to .gitignore first.`}
          </p>
          {info.keys.length === 0 && <Empty>{info.exists ? 'The file has no keys.' : `There is no ${info.file} yet.`}</Empty>}
          <ul className="m-0 flex list-none flex-col p-0">
            {info.keys.map((entry) => (
              <EnvRow key={entry.key} repo={repo} entry={entry} onSaved={saved} fail={fail} />
            ))}
          </ul>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              add()
            }}
          >
            <label className="flex flex-col gap-1">
              <span className="label">Key</span>
              <input className={`${inputClass} w-64 font-mono`} value={key} onChange={(e) => setKey(e.target.value)} placeholder="DATABASE_URL" autoComplete="off" spellCheck="false" />
            </label>
            <label className="flex flex-1 basis-64 flex-col gap-1">
              <span className="label">Value</span>
              <input className={`${inputClass} font-mono`} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck="false" />
            </label>
            <Button tone="mint" type="submit" disabled={!key.trim() || !info.ignored}>
              Add
            </Button>
          </form>
          {info.missing.length > 0 && (
            <div className="flex flex-col gap-2">
              <span className="label">In {info.example} but not set here</span>
              <div className="flex flex-wrap gap-2">
                {info.missing.map((m) => (
                  <Button
                    key={m.key}
                    disabled={!info.ignored}
                    onClick={() => {
                      setKey(m.key)
                      setValue(m.example)
                    }}
                  >
                    {m.key}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </Panel>
  )
}
