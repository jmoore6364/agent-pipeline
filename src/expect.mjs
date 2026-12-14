// `agent-pipeline expect`: for a check on something that does not end by itself,
// such as an operating system booting in QEMU. The command's output is passed
// through as it comes; the check passes once a line matching the pattern shows,
// and fails if the command ends first or the time runs out. The command is
// stopped either way.

import { spawn } from 'node:child_process'
import { killTree } from './core.mjs'

export function expectLine(command, pattern, timeoutSeconds) {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let seen = ''
    let done = false
    const finish = (ok, message) => {
      if (done) return
      done = true
      clearTimeout(timer)
      process.stdout.write(`\n[expect] ${message}\n`)
      if (child.exitCode === null) killTree(child.pid)
      resolve(ok)
    }
    const watch = (chunk) => {
      process.stdout.write(chunk)
      seen = (seen + chunk.toString()).slice(-8000)
      if (pattern.test(seen)) finish(true, `Saw ${pattern}. Passed.`)
    }
    child.stdout.on('data', watch)
    child.stderr.on('data', watch)
    child.on('error', (error) => finish(false, `Could not start it: ${error.message}`))
    child.on('exit', (code) => finish(false, `It ended (code ${code}) before printing ${pattern}.`))
    const timer = setTimeout(() => finish(false, `${pattern} did not show within ${timeoutSeconds} seconds.`), timeoutSeconds * 1000)
  })
}
