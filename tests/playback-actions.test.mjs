import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import test from 'node:test'
import { importWithStubs } from './helpers/import-with-stubs.mjs'

const status = (playing = false, position = 0, ended = false) => ({ duration: 120, position, playing, ended })

async function setup(t, overrides = {}) {
  const values = {
    currentIndex: 0, currentMusic: null, localCoverUrl: null, playing: false, playMode: 0,
    progress: 0, songId: 'A', time: 0, volume: 0.3, playerChangeSong: false,
    songList: ['A', 'B', 'C'].map((id) => ({ id, name: id, url: id })),
  }
  const refs = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]))
  const played = []
  const notices = []
  const errors = []
  let loaded = null
  let position = 0
  let active = false
  const api = {
    async audioLoad(path, autoplay) {
      loaded = path
      position = 0
      active = autoplay
      if (active) played.push(loaded)
      return status(active)
    },
    async audioPlay() {
      active = true
      played.push(loaded)
      return status(active, position)
    },
    async audioPause() { active = false; return status(active, position) },
    async audioSeek(target) { position = target; return status(active, position) },
    async audioStop() { active = false; loaded = null },
    async audioStatus() { return status(active, position) },
    async audioSetVolume() {},
    async setSystemMediaPlayback() {},
    async setSystemMediaVolume() {},
    async setSystemMediaStopped() {},
    async clearSystemMedia() {},
    async setSystemMediaMetadata({ filePath }) { return { applied: true, coverPath: filePath } },
    async reportFrontendError(source) { errors.push(source) },
    ...overrides,
  }
  globalThis.windowApi = api
  globalThis.document = { hasFocus: () => true }
  t.mock.method(console, 'error', () => {})
  const playerStore = { clearLyrics() {} }
  const player = await importWithStubs(new URL('../src/utils/player/playback.js', import.meta.url), {
    vue: { markRaw: (value) => value },
    '@tauri-apps/api/core': { convertFileSrc: (value) => value },
    './state': { playerRefs: refs, playerStore },
    '../dialog': { noticeOpen: (message) => notices.push(message) },
    './lyrics': { async loadLocalLyrics() {}, prepareLyricsForTrackChange() {}, resetLyricAnimation() {} },
  })
  t.after(() => {
    player.stopProgress()
    delete globalThis.document
    delete globalThis.windowApi
  })
  return { player, refs, api, played, notices, errors, native: () => active ? loaded : null }
}

test('a bad selection silences the previous track and retry loads the selected file', async (t) => {
  const { player, refs, api, native, notices } = await setup(t)
  await player.addSong('A', 0, true)
  const load = api.audioLoad
  api.audioLoad = async () => { throw new Error('missing file') }
  await player.addSong('B', 1, true)
  assert.equal(native(), null)
  assert.equal(refs.currentMusic.value, null)
  assert.equal(refs.localCoverUrl.value, null)
  assert.equal(refs.playing.value, false)
  assert.match(notices[0], /B/)
  api.audioLoad = load
  await player.startMusic()
  assert.equal(native(), 'B')
})

test('pause while decoding keeps B selected and never resumes A', async (t) => {
  const { player, api, refs, played } = await setup(t)
  await player.addSong('A', 0, true)
  const gate = Promise.withResolvers()
  const load = api.audioLoad
  api.audioLoad = async (...args) => { await gate.promise; return load(...args) }
  const pending = player.addSong('B', 1, true)
  await settle()
  player.pauseMusic()
  gate.resolve()
  await pending
  assert.equal(refs.playing.value, false)
  assert.deepEqual(played, ['A'])
  await player.startMusic()
  assert.deepEqual(played, ['A', 'B'])
})

test('pause leaves in-flight artwork valid for the same track', async (t) => {
  const artwork = Promise.withResolvers()
  const { player, refs } = await setup(t, { setSystemMediaMetadata: () => artwork.promise })
  await player.addSong('A', 0, true)
  await player.pauseMusic()
  artwork.resolve({ applied: true, coverPath: 'A' })
  await settle()
  assert.equal(refs.localCoverUrl.value, 'A')
})

test('clearing a paused startup restore discards the late native result', async (t) => {
  const gate = Promise.withResolvers()
  const { player, refs, played } = await setup(t, { audioLoad: () => gate.promise })
  const pending = player.getSongUrl(0, false, 72.5)
  await settle()
  assert.equal(refs.progress.value, 72.5)
  await player.clearPlayback()
  refs.songList.value = []
  gate.resolve(status())
  assert.equal(await pending, null)
  player.startMusic()
  assert.equal(refs.currentMusic.value, null)
  assert.equal(refs.time.value, 0)
  assert.deepEqual(played, [])
})

test('a slow restore seeks before starting, and never applies the old seek to a new track', async (t) => {
  const { player, refs, api, played } = await setup(t)
  const gate = Promise.withResolvers()
  const load = api.audioLoad
  api.audioLoad = async (...args) => {
    const result = await load(...args)
    if (args[0] === 'A') await gate.promise
    return result
  }
  const pending = player.getSongUrl(0, false, 42)
  await settle()
  await player.addSong('B', 1, true)
  gate.resolve()
  assert.equal(await pending, null)
  assert.deepEqual(played, ['B'])
  assert.ok(refs.progress.value < 1)
  const restoring = player.getSongUrl(1, false, 53)
  player.startMusic()
  await restoring
  assert.ok(refs.progress.value >= 53)
  assert.equal(refs.playing.value, true)
})

test('a stale native status error cannot halt the new track', async (t) => {
  const poll = Promise.withResolvers()
  const { player, refs, errors } = await setup(t, { audioStatus: () => poll.promise })
  const music = await player.addSong('A', 0, true)
  music.clock.syncedAt -= 2000
  player.startProgress()
  await player.addSong('B', 1, true)
  poll.reject(new Error('old device'))
  await settle()
  assert.equal(refs.playing.value, true)
  assert.deepEqual(errors, [])
})

test('dragging keeps the requested position until seek completes and ignores a late end poll', async (t) => {
  const poll = Promise.withResolvers()
  const seek = Promise.withResolvers()
  const { player, refs } = await setup(t, { audioStatus: () => poll.promise, audioSeek: () => seek.promise })
  const music = await player.addSong('C', 2, true)
  music.clock.syncedAt -= 2000
  player.startProgress()
  player.changeProgressByDragStart()
  player.changeProgressByDragEnd(56)
  poll.resolve(status(false, 120, true))
  await settle()
  assert.equal(refs.progress.value, 56)
  assert.equal(refs.playing.value, true)
  seek.resolve(status(true, 56))
  await settle()
  assert.ok(refs.progress.value >= 56)
})

test('manually selecting the final track resets its previous end state', async (t) => {
  const { player, refs } = await setup(t, { audioStatus: async () => status(false, 120, true) })
  let skipped = false
  player.registerNextTrackHandler(() => { skipped = true })
  const music = await player.addSong('C', 2, true)
  music.clock.syncedAt -= 2000
  player.startProgress()
  await settle()
  assert.equal(refs.playing.value, false)
  await player.addSong('C', 2, true)
  await player.pauseMusic()
  await player.startMusic()
  assert.equal(skipped, false)
  assert.equal(refs.playing.value, true)
})

test('rapid play/pause commands reach the native player in order', async (t) => {
  const { player, refs, api, native } = await setup(t)
  await player.addSong('A', 0, false)
  const gate = Promise.withResolvers()
  const play = api.audioPlay
  api.audioPlay = async () => { await gate.promise; return play() }
  const started = player.startMusic()
  await settle()
  const paused = player.pauseMusic()
  gate.resolve()
  await Promise.all([started, paused])
  assert.equal(refs.playing.value, false)
  assert.equal(native(), null)
})

test('a track that drains during a drag reloads at the requested position without skipping', async (t) => {
  const { player, refs, api } = await setup(t)
  const seek = api.audioSeek
  api.audioSeek = async () => { api.audioSeek = seek; return status(false, 120, true) }
  let skipped = false
  player.registerNextTrackHandler(() => { skipped = true })
  await player.addSong('A', 0, true)
  player.changeProgressByDragStart()
  player.changeProgressByDragEnd(31)
  await settle()
  assert.equal(skipped, false)
  assert.equal(refs.playing.value, true)
  assert.ok(refs.progress.value >= 31 && refs.progress.value < 32)
})

test('an unsupported resume seek still leaves a playable source', async (t) => {
  const { player, refs, native } = await setup(t, { audioSeek: async () => { throw new Error('unsupported') } })
  await player.getSongUrl(0, false, 42)
  assert.equal(refs.progress.value, 0)
  await player.startMusic()
  assert.equal(native(), 'A')
})

test('legacy preferences restore only validated lyric settings, never an old player or queue', async (t) => {
  const legacy = { lyricType: ['trans', 'bad', 'trans'], lyricBlur: true, songList: ['bad'], playing: true }
  globalThis.localStorage = { getItem: () => JSON.stringify(legacy) }
  t.after(() => { delete globalThis.localStorage })
  const { usePlayerStore } = await importWithStubs(new URL('../src/store/playerStore.js', import.meta.url), {
    pinia: { defineStore: (_, options) => options.state },
  })
  const state = usePlayerStore()
  assert.deepEqual(state.lyricPreferences, ['trans'])
  assert.equal(state.lyricBlur, true)
  assert.equal(state.songList, null)
  assert.equal(state.playing, false)
})

test('an earlier seek cannot replace the next drag target before mouseup', async (t) => {
  const { player, refs, api } = await setup(t)
  const gate = Promise.withResolvers()
  const targets = []
  const seek = api.audioSeek
  api.audioSeek = async (target) => {
    targets.push(target)
    if (targets.length === 1) await gate.promise
    return seek(target)
  }
  await player.addSong('A', 0, true)
  player.changeProgress(10)
  await settle()
  refs.progress.value = 66
  player.changeProgressByDragStart()
  gate.resolve()
  await settle()
  assert.equal(refs.progress.value, 66)
  player.changeProgressByDragEnd(refs.progress.value)
  await settle()
  assert.deepEqual(targets, [10, 66])
})

test('volume changes coalesce while a write is pending and the final mute wins', async (t) => {
  const gate = Promise.withResolvers()
  const native = []
  const system = []
  const { player } = await setup(t, {
    async audioSetVolume(value) {
      if (value === 0.8) await gate.promise
      native.push(value)
    },
    async setSystemMediaVolume(value) { system.push(value) },
  })
  const music = await player.addSong('A', 0, true)
  music.volume(0.7)
  music.volume(0.8)
  await settle()
  music.volume(0.5)
  await settle()
  music.volume(0)
  await settle()
  assert.deepEqual(native, [])
  gate.resolve()
  await settle()
  assert.deepEqual(native, [0.8, 0])
  assert.deepEqual(system, [0.8, 0])
})

test('switching tracks waits for an active volume write and discards stale writes', async (t) => {
  const gate = Promise.withResolvers()
  const calls = []
  const system = []
  const { player, refs } = await setup(t, {
    async audioSetVolume(value) {
      await gate.promise
      calls.push(value)
    },
    async audioStop() { calls.push('stop') },
    async setSystemMediaVolume(value) { system.push(value) },
  })
  const first = await player.addSong('A', 0, false)
  first.volume(0.8)
  await settle()
  refs.volume.value = 0.5
  first.volume(refs.volume.value)
  const next = player.addSong('B', 1, false)
  gate.resolve()
  await next
  first.volume(0.1)
  await settle()
  assert.deepEqual(calls, [0.8, 'stop'])
  assert.deepEqual(system, [0.8, 0.5])
})

test('unknown duration preserves elapsed playback time, seeks and restored positions', async (t) => {
  const seeks = []
  const { player, refs } = await setup(t, {
    async audioLoad() { return { ...status(), duration: 0 } },
    async audioPlay() { return { ...status(true), duration: 0 } },
    async audioStatus() { return { ...status(true, 12), duration: 0 } },
    async audioSeek(target) {
      seeks.push(target)
      return { ...status(false, target), duration: 0 }
    },
  })
  const music = await player.addSong('A', 0, true)
  music.clock.syncedAt -= 3000
  player.startProgress()
  await settle()
  assert.equal(refs.progress.value, 12)
  player.changeProgress(15)
  await settle()
  await player.getSongUrl(0, false, 73)
  assert.deepEqual(seeks, [15, 73])
  assert.equal(refs.progress.value, 73)
})

test('failed system media updates fall back to local covers without reviving stale artwork', async (t) => {
  const lateCover = Promise.withResolvers()
  const { player, refs, errors } = await setup(t, {
    async setSystemMediaMetadata() { throw new Error('media service unavailable') },
    async getLocalMusicImage(path) { return path === 'A' ? lateCover.promise : 'cover-B' },
  })
  await player.addSong('A', 0, true)
  await settle()
  await player.addSong('B', 1, true)
  await settle()
  assert.equal(refs.localCoverUrl.value, 'cover-B')
  lateCover.resolve('cover-A')
  await settle()
  assert.equal(refs.localCoverUrl.value, 'cover-B')
  assert.deepEqual(errors, ['media.metadata', 'media.metadata'])
})

test('pausing with a media key during a drag preserves the target until release', async (t) => {
  const { player, refs, api } = await setup(t)
  await player.addSong('A', 0, true)
  refs.progress.value = 66
  player.changeProgressByDragStart()
  await player.pauseMusic()
  player.changeProgressByDragEnd(refs.progress.value)
  await settle()
  assert.equal((await api.audioStatus()).position, 66)
  assert.equal(refs.playing.value, false)
})

test('resuming with a media key during a drag waits for release before polling', async (t) => {
  const { player, refs, api } = await setup(t)
  await player.addSong('A', 0, false)
  refs.progress.value = 42
  player.changeProgressByDragStart()
  await player.startMusic()
  assert.equal(refs.progress.value, 42)
  player.changeProgressByDragEnd(refs.progress.value)
  await settle()
  assert.equal((await api.audioStatus()).position, 42)
  assert.equal(refs.playing.value, true)
})
