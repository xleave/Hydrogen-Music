import assert from 'node:assert/strict'
import test from 'node:test'

import {
  calculateLyricLineHeight,
  centeredLyricBlockOffset,
  centeredLyricLineOffset,
  lyricBlurRadius,
  measureLyricLineCenter,
  visibleLyricLines,
} from '../src/utils/lyricLayout.mjs'

test('row and text sharing an offset parent do not double the vertical offset', () => {
  const line = {
    offsetTop: 340,
    offsetHeight: 150, // 70px text plus the interlude indicator
    firstElementChild: { offsetTop: 340, offsetHeight: 70 },
  }
  assert.equal(measureLyricLineCenter(line), 375)
  assert.equal(measureLyricLineCenter(undefined), null)
})

test('translation-only and romanization-only modes skip rows without that variant', () => {
  const lines = [
    { lyric: 'A', tlyric: '一', time: 1 },
    { lyric: 'B', time: 2 },
    { lyric: 'C', rlyric: 'shi', time: 3 },
  ]
  assert.deepEqual(visibleLyricLines(lines, ['trans']), [lines[0]])
  assert.deepEqual(visibleLyricLines(lines, ['roma']), [lines[2]])
  assert.deepEqual(visibleLyricLines(lines, ['trans', 'roma']), [lines[0], lines[2]])
  assert.equal(visibleLyricLines(lines, ['original', 'trans']), lines)
  assert.deepEqual(visibleLyricLines(lines, []), [])
})

test('the active timed lyric stays at the vertical center of the lyric viewport', () => {
  const viewportCenter = 400
  const measuredLines = [
    { top: 0, height: 58 },
    { top: 68, height: 92 },
    { top: 170, height: 64 },
  ]

  for (const line of measuredLines) {
    const trackOffset = centeredLyricLineOffset(line.top, line.height)
    const renderedLineCenter = viewportCenter + trackOffset + line.top + line.height / 2

    assert.equal(renderedLineCenter, viewportCenter)
  }
})

test('untimed lyrics center the complete text block instead of pretending a line is active', () => {
  const totalHeight = 360
  const trackOffset = centeredLyricBlockOffset(totalHeight)

  assert.equal(trackOffset + totalHeight / 2, 0)
})

test('lyric blur is symmetric around the active line and disabled without a timeline', () => {
  assert.equal(lyricBlurRadius(3, 5, true, true), lyricBlurRadius(7, 5, true, true))
  assert.equal(lyricBlurRadius(5, 5, true, true), 0)
  assert.equal(lyricBlurRadius(7, -1, true, true), 0)
  assert.equal(lyricBlurRadius(7, 5, true, false), 0)
  assert.equal(lyricBlurRadius(7, 5, false, true), 0)
})

test('line height includes only lyric variants selected and available for this track', () => {
  const height = calculateLyricLineHeight(
    { original: 20, trans: 13, roma: 12 },
    ['original', 'trans', 'roma'],
    { original: true, trans: true, roma: false },
  )

  assert.equal(height, (20 + 13) * 1.5 + 30)
})
