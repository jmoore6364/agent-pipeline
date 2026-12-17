// What goes into a box and what may come back. No Docker needed.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { mayReturn, packTar, readSource, unpackTar, writeBack } from '../src/box-files.mjs'

const root = mkdtempSync(path.join(os.tmpdir(), 'box-files-'))
let dir
let count = 0
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
beforeEach(() => {
  dir = path.join(root, `repo-${++count}`)
  mkdirSync(dir)
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'core.autocrlf', 'true')
})
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const bytes = (text) => Buffer.from(text)
const returned = (name, text, source = readSource(dir)) => writeBack(dir, source, new Set([name]), [{ path: `./${name}`, data: bytes(text) }])

test('ordinary project files may come back', () => {
  for (const file of ['a.go', 'src/deep/file.test.ts', '.github/workflows/ci.yml', '.gitignore', '.env.example', 'package-lock.json', 'a b/ü.txt']) {
    assert.equal(mayReturn(file), true, file)
  }
})

test('files this computer acts on may not, in any spelling Windows accepts', () => {
  const bad = [
    '.git', '.git/config', '.GIT/hooks/pre-commit', 'sub/.Git/config', '.git./config', '.git /config', 'GIT~1/config', '.git::$DATA', '.git\\config',
    '.claude/settings.json', '.CLAUDE/settings.json', '.husky/pre-commit', '.mcp.json', '.MCP.json', '.gitattributes', '.gitmodules', 'agent-pipeline.config.mjs',
    '../outside', 'a/../../outside', '/etc/passwd', 'C:/Windows/x', 'C:x', 'a//b', 'a/./b', '', 'nul', 'CON.txt', 'a\nb', 'trailing.', 'stream.txt:hidden'
  ]
  for (const file of bad) assert.equal(mayReturn(file), false, JSON.stringify(file))
})

test('a tar survives the round trip, long names and empty files included', () => {
  const long = `${'folder/'.repeat(20)}file.txt`
  const files = [{ path: 'a.txt', data: bytes('hello') }, { path: long, data: Buffer.alloc(1500, 7) }, { path: 'empty', data: Buffer.alloc(0) }]
  assert.deepEqual(unpackTar(Buffer.concat([packTar(files), packTar([{ path: 'second.txt', data: bytes('x') }])])).map((f) => [f.path, f.data.length]), [
    ['a.txt', 5], [long, 1500], ['empty', 0], ['second.txt', 1]
  ])
})

test('links in a tar from the box are ignored, and a damaged one is refused', () => {
  assert.deepEqual(unpackTar(packTar([{ path: 'link', link: '/etc/passwd' }])), [])
  assert.throws(() => unpackTar(packTar([{ path: 'a', data: Buffer.alloc(2000) }]).subarray(0, 1024)), /damaged/)
})

test('source goes in as git stores it: LF, executable bits, nothing ignored', () => {
  writeFileSync(path.join(dir, '.gitignore'), '.env\nnode_modules/\n')
  writeFileSync(path.join(dir, 'run.sh'), '#!/bin/sh\r\necho hi\r\n')
  writeFileSync(path.join(dir, '.env'), 'SECRET=1')
  git('add', '-A')
  git('update-index', '--chmod=+x', 'run.sh')
  git('commit', '-qm', 'one')
  writeFileSync(path.join(dir, 'new.txt'), 'untracked\r\n')
  const source = readSource(dir)
  assert.deepEqual([...source.keys()].sort(), ['.gitignore', 'new.txt', 'run.sh'])
  assert.equal(source.get('run.sh').data.toString(), '#!/bin/sh\necho hi\n')
  assert.equal(source.get('run.sh').exec, true)
  assert.equal(source.get('new.txt').data.toString(), 'untracked\n')
})

test('a changed file comes back with the line ends it had', () => {
  writeFileSync(path.join(dir, 'a.txt'), 'one\r\n')
  git('add', '-A')
  assert.deepEqual(returned('a.txt', 'one\ntwo\n'), { changed: ['a.txt'], refused: [] })
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\r\ntwo\r\n')
})

test('a new file comes back, in a new folder', () => {
  assert.deepEqual(returned('new/deep/b.txt', 'b').changed, ['new/deep/b.txt'])
  assert.equal(readFileSync(path.join(dir, 'new/deep/b.txt'), 'utf8'), 'b')
})

test('an edit made here while the command ran is kept', () => {
  writeFileSync(path.join(dir, 'a.txt'), 'old')
  const source = readSource(dir)
  writeFileSync(path.join(dir, 'a.txt'), 'newer')
  assert.deepEqual(returned('a.txt', 'from the box', source), { changed: [], refused: ['a.txt'] })
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'newer')
})

test('a file nobody asked for is refused', () => {
  assert.deepEqual(writeBack(dir, new Map(), new Set(['a.txt']), [{ path: './b.txt', data: bytes('x') }]), { changed: [], refused: ['b.txt'] })
  assert.equal(existsSync(path.join(dir, 'b.txt')), false)
})

test('nothing is written through a linked folder', () => {
  const outside = path.join(root, `outside-${count}`)
  mkdirSync(outside)
  symlinkSync(outside, path.join(dir, 'linked'), 'junction')
  assert.deepEqual(returned('linked/x.txt', 'x', new Map()).refused, ['linked/x.txt'])
  assert.equal(existsSync(path.join(outside, 'x.txt')), false)
})
