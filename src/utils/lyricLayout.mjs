export function calculateLyricLineHeight(sizes, preferences, availability) {
  const visibleSize = [
    preferences.includes('original') && availability.original ? Number(sizes.original) : 0,
    preferences.includes('trans') && availability.trans ? Number(sizes.trans) : 0,
    preferences.includes('roma') && availability.roma ? Number(sizes.roma) : 0,
  ].reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)

  return visibleSize * 1.5 + 30
}

export function centeredLyricLineOffset(lineTop, lineHeight) {
  return -(Math.max(0, lineTop) + Math.max(0, lineHeight) / 2)
}

export function measureLyricLineCenter(line) {
  if (!line) return null
  // The text starts at the row's top. Its offsetTop can already include
  // the row's offset when both elements share the same offset parent.
  const text = line.firstElementChild || line
  return line.offsetTop + text.offsetHeight / 2
}

export function visibleLyricLines(lines, preferences) {
  if (!lines) return []
  if (preferences.includes('original')) return lines
  const translations = preferences.includes('trans')
  const romanization = preferences.includes('roma')
  return lines.filter((line) => (translations && line.tlyric) || (romanization && line.rlyric))
}

function activeLineIndex(lines, position) {
  let low = 0
  let high = lines.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (lines[middle].time <= position + 0.2) low = middle + 1
    else high = middle
  }
  return low - 1
}

export function lyricPlaybackState(lines, visible, position, minimumGap) {
  if (!Number.isFinite(visible[0]?.time)) return { activeIndex: -1, interlude: null }
  const activeIndex = activeLineIndex(visible, position)
  if (activeIndex < 0) return { activeIndex, interlude: null }

  // Missing translations hide rows, but do not turn vocals into an interlude.
  const sourceIndex = lines === visible ? activeIndex : activeLineIndex(lines, position)
  const start = lines[sourceIndex].time
  const end = lines[sourceIndex + 1]?.time
  if (!Number.isFinite(end) || Math.round((end - start) * 1000) < minimumGap * 1000) {
    return { activeIndex, interlude: null }
  }

  // Playback time keeps the one-second reveal delay in sync across pauses and seeks.
  const interlude = { visible: position - start >= 1, remaining: Math.ceil(end - position) }
  return { activeIndex, interlude }
}

export function centeredLyricBlockOffset(totalHeight) {
  return -Math.max(0, totalHeight) / 2
}

export function lyricBlurRadius(index, activeIndex, enabled, synchronized) {
  if (!enabled || !synchronized || activeIndex < 0) return 0
  const distance = Math.abs(index - activeIndex)
  return distance > 0 ? Math.min(distance * 0.25, 1.8) : 0
}
