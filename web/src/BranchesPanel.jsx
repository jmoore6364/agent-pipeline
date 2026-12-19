import { useEffect, useState } from 'react'
import { get, post } from './api.js'
import { Field, Panel, inputClass } from './ui.jsx'

/** One repo's base branch: GitHub's default, or a branch picked from its remote branches. */
function BranchRow({ repo, fail, toast }) {
  const base = repo.base || { branch: '', from: '' }
  const [list, setList] = useState(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let live = true
    get('branches', { repo: repo.name }).then(
      (answer) => live && setList(answer),
      (error) => live && setList({ branches: [], default: '', error: error.message })
    )
    return () => {
      live = false
    }
  }, [repo.name])

  const choose = async (branch) => {
    setSaving(true)
    try {
      await post('repos/base', { repo: repo.name, branch })
      toast({ tone: 'mint', title: 'Base branch saved', text: `${repo.name}: new stories start from ${branch || list?.default || "GitHub's default branch"}.` })
    } catch (error) {
      fail(error)
    }
    setSaving(false)
  }

  if (base.from === 'config') {
    return (
      <Field label={repo.name} hint="Set by baseBranch in the repo's agent-pipeline.config.mjs, which wins over this. Take it out there to pick here.">
        <input className={inputClass} value={base.branch} disabled />
      </Field>
    )
  }

  const picked = base.from === 'limits' ? base.branch : ''
  const branches = list ? [...list.branches] : []
  const gone = picked && list && !list.error && !branches.includes(picked)
  if (picked && !branches.includes(picked)) branches.push(picked)
  const hint = list?.error
    ? `Could not list its branches: ${list.error.split('\n')[0]}`
    : gone
      ? `${picked} is no longer on GitHub, so stories cannot start. Pick another.`
      : 'Stories, chats and fixes start from it, and their pull requests target it.'

  return (
    <Field label={repo.name} hint={hint}>
      <select className={inputClass} value={picked} disabled={!list || saving} onChange={(e) => choose(e.target.value)}>
        <option value="">{list ? `GitHub default${list.default ? ` (${list.default})` : ''}` : 'Loading branches…'}</option>
        {branches.map((b) => (
          <option key={b} value={b}>
            {b}
          </option>
        ))}
      </select>
    </Field>
  )
}

export default function BranchesPanel({ state, fail, toast }) {
  if (!state.repos?.length) return null
  return (
    <Panel title="Branches" aside="where each repo's stories start · saved when you pick">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
        {state.repos.map((repo) => (
          <BranchRow key={repo.name} repo={repo} fail={fail} toast={toast} />
        ))}
      </div>
    </Panel>
  )
}
