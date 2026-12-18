import assert from 'node:assert/strict'
import test from 'node:test'
import { importWithStubs } from './helpers/import-with-stubs.mjs'

const library = ['a', 'b', 'c', 'd'].map((id) => ({
  id, dirPath: '/' + id, common: { title: id }, format: {},
}))
const ids = (tracks) => tracks.map((track) => track.id)

async function setup(t, delayedLoad) {
  const state = {
    songList: null, songId: null, currentIndex: 0, shuffledList: null, shuffleIndex: 0,
    playing: false, currentMusic: null, progress: 0, volume: 0.3, playMode: 0,
    listInfo: null, playlistWidgetShow: false, lyricShow: false, widgetState: true,
  }
  const playerRefs = Object.fromEntries(Object.keys(state).map((key) => [key, {
    get value() { return state[key] },
    set value(value) { state[key] = value },
  }]))
  const writes = []
  const loads = []
  const seeks = []
  const music = { duration: () => 180, seek: (value) => seeks.push(value), state: () => 'loaded', loop() {} }
  globalThis.windowApi = {
    saveLastPlaylist: async (value) => writes.push(JSON.parse(value)),
    audioSetVolume: async () => {},
    setSystemMediaVolume: async () => {},
  }
  t.after(() => { delete globalThis.windowApi })
  const queue = await importWithStubs(new URL('../src/utils/player/playlist.js', import.meta.url), {
    '../dialog': { noticeOpen() {} },
    '../../store/localStore': { useLocalStore: () => ({ localMusicList: library }) },
    '../../store/pinia': { default: {} },
    './state': { playerRefs },
    './playback': {
      registerNextTrackHandler() {},
      getSongUrl(index, autoplay, resumeAt) {
        if (delayedLoad) return delayedLoad.promise
        state.currentMusic = music
        state.progress = resumeAt
        if (resumeAt) music.seek(resumeAt)
        return Promise.resolve(music)
      },
      startMusic() { state.playing = true },
      addSong(id, index, autoplay) {
        assert.equal(state.songList[index].id, id)
        loads.push(id)
        Object.assign(state, { songId: id, currentIndex: index, playing: autoplay, progress: 0, currentMusic: {} })
      },
      clearPlayback() { Object.assign(state, { playing: false, progress: 0, currentMusic: null }) },
    },
  })
  return { queue, state, writes, loads, seeks, music }
}

test('deleting a non-current song writes a new structure even when the playback scalars stay unchanged', async (t) => {
  const { queue, state, writes, loads } = await setup(t)
  queue.addLocalMusicTOList('local', library, 'b', 1)
  await queue.savePlaylist()
  const initial = writes.at(-1)
  queue.removeTrack(3, 'd')
  await queue.savePlaylist()
  assert.deepEqual(writes.at(-1).songIds, ['a', 'b', 'c'])
  assert.ok(writes.at(-1).structureRevision > initial.structureRevision)
  queue.removeTrack(0, 'a')
  await queue.savePlaylist()
  assert.deepEqual(writes.at(-1).songIds, ['b', 'c'])
  assert.equal(state.currentIndex, 0)
  assert.deepEqual(loads, ['b'])
  state.progress = 3
  await queue.savePlaylist()
  assert.equal(writes.at(-1).songIds, undefined)
})

test('deleting the selected song preserves pause, wraps back at the tail and clears the last track', async (t) => {
  const { queue, state, writes } = await setup(t)
  await queue.loadLastSong({ songIds: ['a', 'b', 'c'], currentSongId: 'b' })
  queue.removeTrack(1, 'b')
  assert.equal(state.songId, 'c')
  assert.equal(state.playing, false)
  queue.removeTrack(1, 'c')
  assert.equal(state.songId, 'a')
  queue.removeTrack(0, 'a')
  await queue.savePlaylist()
  assert.equal(state.currentMusic, null)
  assert.equal(writes.at(-1).currentSongId, null)
  assert.deepEqual(writes.at(-1).songIds, [])
})

test('shuffle follows manual selection, moving a predecessor to next, and deleting the current song', async (t) => {
  const { queue, state, writes } = await setup(t)
  await queue.loadLastSong({
    songIds: ['a', 'b', 'c', 'd'], shuffledSongIds: ['b', 'd', 'a', 'c'], currentSongId: 'b', playMode: 3,
  })
  queue.selectTrack('a', 0)
  assert.equal(state.shuffleIndex, 2)
  queue.addToNextLocal(library[1], false)
  assert.deepEqual(ids(state.shuffledList), ['d', 'a', 'b', 'c'])
  assert.equal(state.shuffleIndex, 1)
  queue.playNext()
  assert.equal(state.songId, 'b')
  queue.removeTrack(1, 'b')
  assert.equal(state.songId, 'c')
  assert.equal(state.playing, true)
  queue.removeTrack(2, 'd')
  await queue.savePlaylist()
  assert.deepEqual(writes.at(-1).shuffledSongIds, ['a', 'c'])
  assert.equal(state.shuffleIndex, 1)
  queue.playNext()
  assert.equal(state.songId, 'a')
})

test('starting from an empty queue loads once and replacing a shuffled queue saves the new order immediately', async (t) => {
  const { queue, state, writes, loads } = await setup(t)
  await queue.loadLastSong({ songIds: [], playMode: 3 })
  state.volume = 0.6
  await queue.savePlaylist()
  assert.equal(writes.at(-1).volume, 0.6)
  queue.addToNextLocal(library[3], true)
  await queue.savePlaylist()
  assert.deepEqual(loads, ['d'])
  queue.addLocalMusicTOList('local', library.slice(0, 3), 'c', 2)
  await queue.savePlaylist()
  const saved = writes.at(-1)
  assert.equal(saved.currentSongId, 'c')
  assert.equal(saved.shuffledSongIds[0], 'c')
  assert.deepEqual([...saved.shuffledSongIds].sort(), ['a', 'b', 'c'])
})

test('restore resolves legacy paths before filtering, repairs stale shuffle IDs and realigns the cursor', async (t) => {
  const { queue, state, seeks } = await setup(t)
  await queue.loadLastSong({
    songIds: ['missing', '/a', '/b', '/c', 'a'], currentIndex: 2, progress: 32, playMode: 3,
    shuffledSongIds: ['missing', '/c', '/b', '/b', '/d'], shuffleIndex: 2,
  })
  assert.equal(state.songId, 'b')
  assert.equal(state.currentIndex, 1)
  assert.deepEqual(ids(state.songList), ['a', 'b', 'c'])
  assert.deepEqual(ids(state.shuffledList), ['c', 'b', 'a'])
  assert.equal(state.shuffleIndex, 1)
  assert.deepEqual(seeks, [32])
  queue.playNext()
  assert.equal(state.songId, 'a')
})

test('a missing current song never transfers its saved position to the next surviving track', async (t) => {
  const { queue, state, seeks } = await setup(t)
  await queue.loadLastSong({
    songIds: ['missing', 'a', 'gone', 'c', 'd'], currentSongId: 'gone', currentIndex: 2, progress: 32,
  })
  assert.equal(state.songId, 'c')
  assert.equal(state.progress, 0)
  assert.deepEqual(seeks, [])
})

test('an unavailable library preserves the snapshot until a track is found or the user starts a new queue', async (t) => {
  const { queue, state, writes } = await setup(t)
  await queue.loadLastSong({ songIds: ['/external'], currentIndex: 0, progress: 12 })
  await queue.savePlaylist()
  assert.deepEqual(writes, [])
  const external = [{ id: 'external', dirPath: '/external', common: {}, format: {} }]
  queue.addToNextLocal(library[1], true)
  queue.restorePlaylistFromLibrary(external)
  assert.equal(state.songId, 'b')
  await queue.savePlaylist()
  assert.deepEqual(writes.at(-1).songIds, ['b'])
})

test('a cancelled or superseded restore cannot seek or reset a newer track', async (t) => {
  for (const cancelled of [false, true]) {
    const load = Promise.withResolvers()
    const { queue, state, music, seeks } = await setup(t, load)
    await queue.loadLastSong({ songIds: ['a', 'b'], currentSongId: 'a', progress: 42 })
    queue.playNext()
    state.progress = 5
    load.resolve(cancelled ? null : music)
    await load.promise
    assert.equal(state.progress, 5)
    assert.deepEqual(seeks, [])
  }
})
