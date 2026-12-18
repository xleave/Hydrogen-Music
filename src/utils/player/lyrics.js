import { parseLyrics } from '../lyrics/lrcParser.mjs'
import { playerRefs, playerStore } from './state'

const { isLyricDelay, lyricAnimationRevision, lyricShow, playerChangeSong, widgetState } = playerRefs
let delayTimer = null

export async function loadLocalLyrics(filePath, requestId, currentRequestId) {
  try {
    const value = await windowApi.getLocalMusicLyric(filePath)
    if (requestId !== currentRequestId()) return false
    playerStore.applyParsedLyrics(parseLyrics(value ? { lrc: { lyric: value } } : null))
    return true
  } finally {
    // An unreadable sidecar must not leave the title and cover faded out.
    if (requestId === currentRequestId()) revealLyrics()
  }
}

export function resetLyricAnimation(delay = 600) {
  lyricAnimationRevision.value += 1
  isLyricDelay.value = false
  clearTimeout(delayTimer)
  delayTimer = setTimeout(() => { isLyricDelay.value = true }, delay)
}

export function prepareLyricsForTrackChange() {
  playerStore.clearLyrics()
  if (lyricShow.value) {
    lyricShow.value = false
    playerChangeSong.value = true
  }
}

function revealLyrics() {
  playerChangeSong.value = false
  if (!widgetState.value) lyricShow.value = true
}

export function disposeLyrics() {
  clearTimeout(delayTimer)
  delayTimer = null
}
