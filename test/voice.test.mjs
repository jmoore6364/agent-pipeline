// Voice: which words wake the ship, and what is left to act on.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.AGENT_PIPELINE_HOME = mkdtempSync(path.join(os.tmpdir(), 'ap-voice-'))
const { wakeOf } = await import('../src/voice.mjs')

test('wake words, however Whisper punctuates them', () => {
  assert.deepEqual(wakeOf('Computer, show peach.'), { wake: 'Computer', rest: 'show peach.' })
  assert.deepEqual(wakeOf('Captain to bridge. What needs me?'), { wake: 'Captain to bridge', rest: 'What needs me?' })
  assert.deepEqual(wakeOf('Captain, to the bridge!'), { wake: 'Captain, to the bridge', rest: '' })
  assert.deepEqual(wakeOf('computer'), { wake: 'computer', rest: '' })
})

test('speech without a wake word is not for the ship', () => {
  assert.equal(wakeOf('Show peach.'), null)
  assert.equal(wakeOf('My computer is slow'), null)
  assert.equal(wakeOf('Computers are fun'), null)
})
