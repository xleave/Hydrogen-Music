import assert from 'node:assert/strict'
import test from 'node:test'
import { lyricPlaybackState, visibleLyricLines } from '../src/utils/lyricLayout.mjs'
import { parseLyrics } from '../src/utils/lyrics/lrcParser.mjs'

function timeline(lyric, preferences = ['original']) {
  const { lines } = parseLyrics({ lrc: { lyric } })
  const visible = visibleLyricLines(lines, preferences)
  return (position) => lyricPlaybackState(lines, visible, position, 13)
}

test('a gap exactly at the threshold counts down until the next lyric becomes active', () => {
  const at = timeline('[00:05]A\n[00:18]B')
  assert.deepEqual(at(4), { activeIndex: -1, interlude: null })
  assert.equal(at(5.2).interlude.visible, false)
  assert.deepEqual(at(6).interlude, { visible: true, remaining: 12 })
  assert.deepEqual(at(17.2).interlude, { visible: true, remaining: 1 })
  assert.deepEqual(at(17.8), { activeIndex: 1, interlude: null })
})

test('seeking into or out of a long gap derives visibility from playback time', () => {
  const at = timeline('[00:05]A\n[00:35]B')
  assert.deepEqual(at(22.1).interlude, { visible: true, remaining: 13 })
  assert.equal(at(5.1).interlude.visible, false)
  assert.equal(at(35).interlude, null)
})

test('translation-only display never mistakes missing translations for silence', () => {
  const at = timeline('[00:05]A\u2009甲\n[00:09]B\n[00:13]C\n[00:17]D\n[00:21]E\n[00:25]F\u2009己', ['trans'])
  assert.deepEqual(at(10), { activeIndex: 0, interlude: null })
  assert.deepEqual(at(25), { activeIndex: 1, interlude: null })
})

test('untimed, hidden and empty lyrics have no active line or interlude', () => {
  for (const at of [timeline('First\nSecond'), timeline('[00:05]A', []), timeline('')]) {
    assert.deepEqual(at(10), { activeIndex: -1, interlude: null })
  }
})
