import assert from 'node:assert/strict'
import test from 'node:test'
import { parseLyrics } from '../src/utils/lyrics/lrcParser.mjs'

test('LRC offset applies to every timestamp on a line', () => {
  const parsed = parseLyrics({
    lrc: { lyric: '[offset:+100]\n[01:10.00][02:20.00]副歌' },
  })

  assert.equal(parsed.synchronized, true)
  assert.deepEqual(parsed.lines.map((line) => [line.time, line.lyric]), [
    [70.1, '副歌'],
    [140.1, '副歌'],
  ])
})

test('carriage-return LRC lines keep separate text and respect a padded negative offset', () => {
  const parsed = parseLyrics({ lrc: { lyric: '[offset: -150 ]\r[00:00.10]A\r[00:02.00]B' } })
  assert.deepEqual(parsed.lines.map((line) => [line.time, line.lyric]), [[0, 'A'], [1.85, 'B']])
})

test('the word 纯音乐 never discards lyrics or makes plain text seekable', () => {
  const timed = parseLyrics({ lrc: { lyric: '[00:01]开头\n[00:02]如果这是纯音乐\n[00:03]结尾' } })
  assert.deepEqual(timed.lines.map((line) => line.lyric), ['开头', '如果这是纯音乐', '结尾'])
  const plain = parseLyrics({ lrc: { lyric: '纯音乐，请欣赏' } })
  assert.equal(plain.synchronized, false)
  assert.equal(plain.lines[0].time, null)
})

test('translation and romanization align within normal timestamp drift', () => {
  const parsed = parseLyrics({
    lrc: { lyric: '[00:01.000]Original' },
    tlyric: { lyric: '[00:01.008]Translation' },
    romalrc: { lyric: '[00:00.970]Romanization' },
  })

  assert.deepEqual(parsed.lines, [{
    lyric: 'Original',
    time: 1,
    tlyric: 'Translation',
    rlyric: 'Romanization',
  }])
  assert.deepEqual(parsed.availability, { original: true, trans: true, roma: true })
})

test('inline U+2009 translations use the existing secondary lyric field', () => {
  const parsed = parseLyrics({
    lrc: { lyric: '[00:01.43]Original line\u2009翻译行' },
  })

  assert.deepEqual(parsed.lines, [{
    lyric: 'Original line',
    time: 1.43,
    tlyric: '翻译行',
    rlyric: undefined,
  }])
  assert.deepEqual(parsed.availability, { original: true, trans: true, roma: false })
})

test('untimed lyrics remain untimed and ignore metadata tags', () => {
  const parsed = parseLyrics({
    lrc: { lyric: '[ar:Artist]\nFirst line\nSecond line' },
  })

  assert.equal(parsed.synchronized, false)
  assert.deepEqual(parsed.lines, [
    { active: true, lyric: 'First line', time: null, tlyric: undefined, rlyric: undefined },
    { active: true, lyric: 'Second line', time: null, tlyric: undefined, rlyric: undefined },
  ])
})
