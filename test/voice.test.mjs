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
  assert.deepEqual(wakeOf('Captain, to the bridge!'), { wake: 'Captain to bridge', rest: '' })
  assert.deepEqual(wakeOf('computer'), { wake: 'Computer', rest: '' })
})

test('speech without a wake word is not for the ship', () => {
  assert.equal(wakeOf('Show peach.'), null)
  assert.equal(wakeOf('My computer is slow'), null)
  assert.equal(wakeOf('Computing the total'), null)
})

const { cleanSpeech, quietNow, speechSettings, voiceFor } = await import('../src/voice.mjs')
const { writeFileSync, mkdirSync } = await import('node:fs')

test('quiet hours, across midnight or within a day', () => {
  const at = (h, m = 0) => new Date(2026, 11, 20, h, m)
  const night = speechSettings({ quietFrom: '22:00', quietTo: '07:00' })
  assert.equal(quietNow(night, at(23)), true)
  assert.equal(quietNow(night, at(3)), true)
  assert.equal(quietNow(night, at(7)), false)
  assert.equal(quietNow(night, at(12)), false)
  const lunch = speechSettings({ quietFrom: '12:00', quietTo: '13:00' })
  assert.equal(quietNow(lunch, at(12, 30)), true)
  assert.equal(quietNow(lunch, at(13, 0)), false)
})

test('every speaker has a voice: chosen, the default cast, or a pack speaker of its own', () => {
  const speech = speechSettings({ cast: { steward: { voice: 'en_US-joe-medium', speaker: null, rate: 1.15 } } })
  assert.deepEqual(voiceFor('steward', speech), { voice: 'en_US-joe-medium', speaker: null, rate: 1.15 })
  assert.equal(voiceFor('crew-lead', speech).voice, 'en_US-ryan-high')
  const newcomer = voiceFor('night-watch', speech)
  assert.equal(newcomer.voice, 'en_GB-vctk-medium')
  assert.equal(newcomer.speaker, voiceFor('night-watch', speech).speaker)
  assert.notEqual(newcomer.speaker, voiceFor('day-watch', speech).speaker)
})

test('only downloaded voices can be chosen, and numbers are kept in range', () => {
  const dir = path.join(process.env.AGENT_PIPELINE_HOME, 'voice', 'voices')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'en_GB-vctk-medium.onnx'), '')
  writeFileSync(path.join(dir, 'en_GB-vctk-medium.onnx.json'), JSON.stringify({ num_speakers: 109 }))
  assert.throws(() => cleanSpeech({ cast: { steward: { voice: 'en_US-nobody-medium' } } }), /not downloaded/)
  assert.throws(() => cleanSpeech({ quietFrom: '25:00' }), /time like 22:00/)
  const out = cleanSpeech({ cast: { steward: { voice: 'en_GB-vctk-medium', speaker: 500, rate: 9 } }, announce: false })
  assert.deepEqual(out, { announce: false, cast: { steward: { voice: 'en_GB-vctk-medium', speaker: 108, rate: 1.6 } } })
})

const { closest } = await import('../src/hearing.mjs')

test('wake words are matched by how they sound', () => {
  assert.deepEqual(wakeOf('Captain tabridge, show peach'), { wake: 'Captain to bridge', rest: 'show peach' })
  assert.deepEqual(wakeOf('Kept in to bridge. Status.'), { wake: 'Captain to bridge', rest: 'Status.' })
  assert.deepEqual(wakeOf('Compute her, show dojo'), { wake: 'Computer', rest: 'show dojo' })
  assert.equal(wakeOf('Computing the total'), null)
  assert.equal(wakeOf('Show peach.'), null)
})

test('names are matched by how they sound, and not guessed when two are as close', () => {
  const names = ['adventurer', 'Musicianist', 'dojo', 'auditions', 'myos', 'activityplatform', 'peach', 'coin-op']
  assert.equal(closest('musicians', names), 'Musicianist')
  assert.equal(closest('do joe', names), 'dojo')
  assert.equal(closest('my os', names), 'myos')
  assert.equal(closest('activity platform', names), 'activityplatform')
  assert.equal(closest('weather', names), null)
  assert.equal(closest('bat', ['cat', 'hat']), null)
})

test('"Computer" however it comes out: with a filler first, or as "Computer\'s"', () => {
  assert.deepEqual(wakeOf("Computer's show the deck"), { wake: 'Computer', rest: 'show the deck' })
  assert.deepEqual(wakeOf('Hey computer, show peach'), { wake: 'Computer', rest: 'show peach' })
  assert.deepEqual(wakeOf('OK, captain to bridge. Status.'), { wake: 'Captain to bridge', rest: 'Status.' })
  assert.equal(wakeOf('So the deck'), null)
})
