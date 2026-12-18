import { markRaw } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'
import { playerRefs, playerStore } from './state'
import { noticeOpen } from '../dialog'
import { loadLocalLyrics, prepareLyricsForTrackChange, resetLyricAnimation } from './lyrics'
import { PlaybackClock } from './playbackClock.mjs'
import { trackEndAction } from './playbackOrder.mjs'

const {
  currentIndex,
  currentMusic,
  localCoverUrl,
  playMode,
  playing,
  progress,
  songId,
  songList,
  time,
  volume,
} = playerRefs
const PROGRESS_POLL_INTERVAL_MS = 200
const NATIVE_STATUS_INTERVAL_MS = 1_000
const BACKGROUND_PROGRESS_RENDER_INTERVAL_MS = 1_000
let progressTimer = null
let progressRevision = 0
let lastProgressRenderAt = 0
let nextTrackHandler = null
let playbackCheckpointHandler = null
let trackRequestId = 0
let loading = false
let commands = Promise.resolve()

function reportAudioError(source, error) {
  const detail = error instanceof Error ? error.message : String(error)
  console.error(`[${source}]`, error)
  windowApi.reportFrontendError(source, detail).catch((reportError) => console.error('[audio error reporter]', reportError))
}

function syncSystemPlayback(status) {
  return windowApi.setSystemMediaPlayback(status.playing, status.position)
    .catch((error) => reportAudioError('media.playback', error))
}

function checkpointPlayback() {
  try {
    const result = playbackCheckpointHandler?.()
    result?.catch?.((error) => console.error('[playback checkpoint]', error))
  } catch (error) {
    console.error('[playback checkpoint]', error)
  }
}

// Play, pause and seek run on a blocking pool in the native player. Submit
// mutations in order, but let a fresh selection supersede a slow decoder.
function enqueue(operation) {
  const result = commands.then(operation)
  commands = result.catch(() => {})
  return result
}

function stopSource() {
  return enqueue(() => windowApi.audioStop()).catch((error) => reportAudioError('audio.stop', error))
}

function clearMedia() {
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null
  windowApi.clearSystemMedia().catch((error) => reportAudioError('media.clear', error))
}

class NativeMusic {
  constructor(status) {
    this.clock = new PlaybackClock(status, performance.now())
    this.looping = false
    this.endHandled = false
    this.revision = 0
    this.polling = false
    this.dragging = false
    this.pendingVolume = undefined
  }

  async command(action, operation, { retryDevice = false, seekTarget } = {}) {
    const revision = ++this.revision
    const isCurrent = () => this === currentMusic.value && revision === this.revision
    stopProgress()
    try {
      const status = await enqueue(() => this === currentMusic.value ? operation() : null)
      if (!isCurrent()) return
      if (status.ended && seekTarget < this.duration()) {
        // The song drained while the pointer was down. Honour the user's
        // target instead of advancing the queue on the late end signal.
        return getSongUrl(currentIndex.value, playing.value, seekTarget)
      }
      this.clock.apply(status, performance.now())
      if (!this.dragging) progress.value = this.clock.position
      this.endHandled = Boolean(status.ended)
      if (this.endHandled && playing.value && action === 'seek') {
        handleTrackEnd()
        return
      }
      playing.value = this.clock.playing
      if (action === 'stop') {
        windowApi.setSystemMediaStopped().catch((error) => reportAudioError('media.stop', error))
      } else {
        syncSystemPlayback(status)
      }
      if (!this.dragging) {
        if (playing.value) startProgress()
        checkpointPlayback()
      }
    } catch (error) {
      if (!isCurrent()) return
      if (retryDevice && String(error).includes('audio output device faulted')) {
        return getSongUrl(currentIndex.value, true, progress.value)
      }
      reportAudioError('audio.' + action, error)
      // A rejected seek need not have stopped the native source.
      const status = await windowApi.audioStatus().catch(() => null)
      if (!isCurrent()) return
      if (status) {
        this.clock.apply(status, performance.now())
        this.endHandled = Boolean(status.ended)
      }
      playing.value = Boolean(status?.playing)
      if (!this.dragging) {
        progress.value = this.clock.position
        if (playing.value) startProgress()
      }
      if (!playing.value) syncSystemPlayback({ playing: false, position: this.clock.position })
    }
  }

  seek(position) {
    if (position === undefined) return this.estimatedPosition()
    const target = this.clock.boundPosition(position)
    if (this !== currentMusic.value) return target
    if (this.endHandled) {
      // Rodio has drained the source. Seeking an empty player is a no-op.
      getSongUrl(currentIndex.value, false, target)
    } else {
      this.command('seek', () => windowApi.audioSeek(target), { seekTarget: target })
    }
    return target
  }
  duration() { return this.clock.duration }
  estimatedPosition(now = performance.now()) { return this.clock.estimate(now) }
  shouldReconcile(now = performance.now()) {
    return this.clock.shouldReconcile(now, NATIVE_STATUS_INTERVAL_MS)
      || this.clock.needsEndConfirmation(now, PROGRESS_POLL_INTERVAL_MS / 1_000)
  }
  volume(value) {
    if (value === undefined) return volume.value
    if (this !== currentMusic.value) return value
    // Read the latest slider value only when the write reaches the front.
    // During a slow write, keep at most one trailing update in the queue.
    if (this.pendingVolume === undefined) {
      enqueue(async () => {
        const target = this.pendingVolume
        this.pendingVolume = undefined
        // A replacement source loads with volume.value. Keep the system
        // control in sync if that setting is still current across the switch.
        const active = this === currentMusic.value
        if (!active && target !== volume.value) return
        await Promise.all([
          active && windowApi.audioSetVolume(target).catch((error) => reportAudioError('audio.volume', error)),
          windowApi.setSystemMediaVolume(target).catch((error) => reportAudioError('media.volume', error)),
        ])
      })
    }
    this.pendingVolume = value
    return value
  }
  loop(value) { if (value === undefined) return this.looping; this.looping = value; return value }
  state() { return this === currentMusic.value ? 'loaded' : 'unloaded' }
}

export function registerNextTrackHandler(handler) { nextTrackHandler = handler }
export function registerPlaybackCheckpointHandler(handler) { playbackCheckpointHandler = handler }
function currentTrack() { return songList.value?.[currentIndex.value] ?? null }

function shouldRenderProgress() {
  const now = performance.now()
  if (document.hasFocus() || now - lastProgressRenderAt >= BACKGROUND_PROGRESS_RENDER_INTERVAL_MS) {
    lastProgressRenderAt = now
    return true
  }
  return false
}

export function stopProgress() {
  progressRevision += 1
  if (progressTimer !== null) clearInterval(progressTimer)
  progressTimer = null
  lastProgressRenderAt = 0
}

async function updateProgress() {
  const music = currentMusic.value
  if (!playing.value || !music) return
  const now = performance.now()
  if (shouldRenderProgress()) progress.value = music.estimatedPosition(now)
  if (music.polling || !music.shouldReconcile(now)) return

  const revision = progressRevision
  music.polling = true
  try {
    const status = await windowApi.audioStatus()
    if (revision !== progressRevision || music !== currentMusic.value) return
    music.clock.apply(status, performance.now())
    if (status.ended || shouldRenderProgress()) progress.value = music.clock.position
    if (status.ended && !music.endHandled) {
      music.endHandled = true
      handleTrackEnd()
    }
  } catch (error) {
    if (revision !== progressRevision || music !== currentMusic.value) return
    stopProgress()
    playing.value = false
    syncSystemPlayback({ playing: false, position: progress.value })
    reportAudioError('audio.status', error)
  } finally {
    music.polling = false
  }
}

export function startProgress() {
  stopProgress()
  updateProgress()
  progressTimer = setInterval(updateProgress, PROGRESS_POLL_INTERVAL_MS)
}

function handleTrackEnd() {
  stopProgress()
  const action = trackEndAction(playMode.value, currentIndex.value, songList.value.length)
  if (action === 'stop') {
    playing.value = false
    syncSystemPlayback({ playing: false, position: progress.value })
    checkpointPlayback()
    return
  }
  if (action === 'repeat') {
    progress.value = 0
    resetLyricAnimation()
    getSongUrl(currentIndex.value, true)
    return
  }
  nextTrackHandler?.()
}

async function loadSource(filePath, requestId, resumeAt) {
  const initialVolume = volume.value
  // Load paused. The user can still toggle play while the decoder is busy,
  // and a discarded load must never start making sound.
  let status = await windowApi.audioLoad(filePath, false, initialVolume)
  if (requestId !== trackRequestId) return null
  if (resumeAt > 0 && (!status.duration || resumeAt < status.duration)) {
    try {
      status = await enqueue(() => windowApi.audioSeek(resumeAt))
    } catch (error) {
      if (requestId === trackRequestId) reportAudioError('audio.resume', error)
    }
    if (requestId !== trackRequestId) return null
  }
  const music = markRaw(new NativeMusic(status))
  music.loop(playMode.value === 2)
  currentMusic.value = music
  loading = false
  time.value = music.duration()
  progress.value = music.clock.position
  if (initialVolume !== volume.value) music.volume(volume.value)
  updateMediaSession(requestId).catch((error) => reportAudioError('media.metadata', error))
  if (playing.value) await music.command('play', () => windowApi.audioPlay())
  else syncSystemPlayback(status)
  return music === currentMusic.value ? music : null
}

export async function updateMediaSession(requestId = trackRequestId) {
  const track = currentTrack()
  if (!track) return false
  const metadata = {
    title: track.name || track.localName || '',
    artist: (track.ar || []).map((artist) => artist.name).join(', '),
    album: track.album || '',
  }
  if ('mediaSession' in navigator && 'MediaMetadata' in window) {
    navigator.mediaSession.metadata = new MediaMetadata(metadata)
  }

  let coverPath
  try {
    const result = await windowApi.setSystemMediaMetadata({
      ...metadata,
      duration: time.value,
      filePath: track.url,
    })
    if (!result?.applied) return false
    coverPath = result.coverPath
  } catch (error) {
    if (requestId !== trackRequestId) return false
    reportAudioError('media.metadata', error)
    // A desktop media service failure should not hide local artwork.
    coverPath = await windowApi.getLocalMusicImage(track.url)
  }
  if (requestId !== trackRequestId) return false
  const cover = coverPath ? convertFileSrc(coverPath) : null
  localCoverUrl.value = cover
  if ('mediaSession' in navigator && 'MediaMetadata' in window) {
    if (cover) metadata.artwork = [{ src: cover }]
    navigator.mediaSession.metadata = new MediaMetadata(metadata)
  }
  return true
}

export async function getSongUrl(index, autoplay, resumeAt = 0) {
  const track = songList.value?.[index]
  if (!track) return null
  const requestId = ++trackRequestId
  const replacing = loading || currentMusic.value !== null
  stopProgress()
  loading = true
  currentMusic.value = null
  playing.value = Boolean(autoplay)
  progress.value = resumeAt
  time.value = 0
  localCoverUrl.value = null
  prepareLyricsForTrackChange()
  loadLocalLyrics(track.url, requestId, () => trackRequestId)
    .catch((error) => reportAudioError('lyrics.load', error))

  try {
    if (replacing) await stopSource()
    else await commands
    if (requestId !== trackRequestId) return null
    return await loadSource(track.url, requestId, resumeAt)
  } catch (error) {
    if (requestId === trackRequestId) {
      loading = false
      playing.value = false
      clearMedia()
      reportAudioError('audio.load', error)
      noticeOpen('无法播放「' + (track.name || track.localName || '当前歌曲') + '」，请检查文件或音频设备', 4)
    }
    return null
  }
}

export function addSong(id, index, autoplay = false) {
  const list = songList.value || []
  const targetIndex = Number.isInteger(index) ? index : list.findIndex((track) => track.id === id)
  if (!list[targetIndex]) return
  currentIndex.value = targetIndex
  songId.value = list[targetIndex].id
  return getSongUrl(targetIndex, autoplay)
}

export function startMusic() {
  if (playing.value || !currentTrack()) return
  if (loading) {
    playing.value = true
    return
  }
  const music = currentMusic.value
  if (!music) return getSongUrl(currentIndex.value, true, progress.value)
  if (music.endHandled) {
    if (playMode.value === 0 && currentIndex.value === songList.value.length - 1) return nextTrackHandler?.()
    return getSongUrl(currentIndex.value, true)
  }
  playing.value = true
  resetLyricAnimation(700)
  return music.command('play', () => windowApi.audioPlay(), { retryDevice: true })
}

export function pauseMusic() {
  if (!playing.value) return
  playing.value = false
  return currentMusic.value?.command('pause', () => windowApi.audioPause())
}

export async function stopMusic() {
  playing.value = false
  progress.value = 0
  const music = currentMusic.value
  if (!music || music.endHandled) {
    clearPlayback()
    checkpointPlayback()
    return
  }
  await music.command('stop', async () => {
    await windowApi.audioPause()
    return windowApi.audioSeek(0)
  })
}

export function clearPlayback() {
  ++trackRequestId
  stopProgress()
  loading = false
  currentMusic.value = null
  playing.value = false
  progress.value = 0
  time.value = 0
  localCoverUrl.value = null
  playerStore.clearLyrics()
  playerRefs.playerChangeSong.value = false
  clearMedia()
  return stopSource()
}

export function changeProgress(toTime) {
  if (!currentMusic.value) return
  resetLyricAnimation()
  progress.value = currentMusic.value.seek(toTime)
}
export function changeProgressByDragStart() {
  // Ignore older seeks. Media keys can still change play state while dragging.
  if (!currentMusic.value) return
  currentMusic.value.revision += 1
  currentMusic.value.dragging = true
  stopProgress()
}
export function changeProgressByDragEnd(toTime) {
  if (!currentMusic.value) return
  currentMusic.value.dragging = false
  changeProgress(toTime)
}
export function disposePlayback() {
  clearPlayback()
  nextTrackHandler = null
  playbackCheckpointHandler = null
}
