import assert from 'node:assert/strict'
import test from 'node:test'
import { importWithStubs } from './helpers/import-with-stubs.mjs'

function initialCollections() {
  return {
    version: 1, nextPlaylistId: 2, favoriteTrackIds: ['a'],
    playlists: [{ id: 'playlist:1', name: '已保存', trackIds: ['b'] }],
  }
}

async function setup(t, api = {}) {
  const writes = []
  globalThis.windowApi = {
    getCollections: async () => initialCollections(),
    saveCollections: async (raw) => {
      const snapshot = JSON.parse(raw)
      writes.push(snapshot)
      return snapshot
    },
    ...api,
  }
  t.after(() => { delete globalThis.windowApi })
  const { useCollectionStore } = await importWithStubs(new URL('../src/store/collectionStore.js', import.meta.url), {
    pinia: {
      defineStore: (_, options) => () => {
        const store = { ...options.state(), ...options.actions }
        for (const [key, getter] of Object.entries(options.getters)) {
          Object.defineProperty(store, key, { get: () => getter(store) })
        }
        return store
      },
    },
  })
  return { store: useCollectionStore(), writes }
}

test('a failed playlist deletion is not persisted by a later successful edit', async (t) => {
  const { store, writes } = await setup(t)
  await store.hydrate(initialCollections())
  const save = windowApi.saveCollections
  windowApi.saveCollections = async () => { throw new Error('disk full') }
  await assert.rejects(store.deletePlaylist('playlist:1'), /disk full/)
  assert.equal(store.saveState, 'failed')
  assert.deepEqual(store.snapshot(), initialCollections())
  windowApi.saveCollections = save
  await store.createPlaylist('第二个')
  assert.deepEqual(writes[0].playlists.map((item) => item.name), ['已保存', '第二个'])
  assert.equal(store.saveState, 'saved')
})

test('an edit before bootstrap reads existing data and a late bootstrap cannot undo it', async (t) => {
  const { store, writes } = await setup(t)
  const playlist = await store.createPlaylist('新歌单')
  assert.equal(playlist.id, 'playlist:2')
  assert.deepEqual(writes[0].favoriteTrackIds, ['a'])
  assert.equal(writes[0].playlists.length, 2)
  await store.hydrate(initialCollections())
  assert.deepEqual(store.snapshot(), writes[0])
})

test('a failed initial read never writes an empty collection over existing data', async (t) => {
  const { store, writes } = await setup(t, { getCollections: async () => { throw new Error('unavailable') } })
  await assert.rejects(store.toggleFavorite('b'), /unavailable/)
  assert.equal(store.hydrated, false)
  assert.deepEqual(writes, [])
})

test('a slow write and a queued edit both finish before exit, in submission order', async (t) => {
  const gate = Promise.withResolvers()
  const { store, writes } = await setup(t)
  await store.hydrate(initialCollections())
  const save = windowApi.saveCollections
  windowApi.saveCollections = async (raw) => {
    await gate.promise
    return save(raw)
  }
  const first = store.renamePlaylist('playlist:1', '新名字')
  const second = store.addTrack('playlist:1', 'c')
  let exited = false
  const exit = store.flush().then(() => { exited = true })
  await new Promise(setImmediate)
  assert.equal(exited, false)
  assert.deepEqual(store.snapshot(), initialCollections())
  gate.resolve()
  await exit
  assert.equal(writes.length, 2)
  await first
  assert.equal(await second, true)
  assert.deepEqual(writes[1].playlists[0], { id: 'playlist:1', name: '新名字', trackIds: ['b', 'c'] })
  assert.equal(await store.addTrack('playlist:1', 'c'), false)
  assert.equal(await store.removeTrack('playlist:1', 'z'), false)
  assert.equal(writes.length, 2)
})

test('a queued favorite edit still saves after an earlier edit fails', async (t) => {
  const { store, writes } = await setup(t)
  await store.hydrate(initialCollections())
  const save = windowApi.saveCollections
  windowApi.saveCollections = async () => {
    windowApi.saveCollections = save
    throw new Error('write failed')
  }
  const first = store.toggleFavorite('a')
  const second = store.toggleFavorite('b')
  await assert.rejects(first, /write failed/)
  assert.equal(await second, true)
  assert.deepEqual(writes[0].favoriteTrackIds, ['a', 'b'])
  assert.equal(await store.toggleFavorite('b'), false)
  assert.equal(store.saveState, 'saved')
})

test('incomplete bootstrap or save responses cannot silently reset collections', async (t) => {
  const { store } = await setup(t, { saveCollections: async () => null })
  await assert.rejects(store.hydrate({ favoriteTrackIds: [] }), /数据无效/)
  assert.equal(store.hydrated, false)
  await store.hydrate(initialCollections())
  const edit = store.removeTrack('playlist:1', 'b')
  await Promise.all([
    assert.rejects(edit, /数据无效/),
    assert.rejects(store.flush(), /数据无效/),
  ])
  assert.deepEqual(store.snapshot(), initialCollections())
  assert.equal(store.saveState, 'failed')
})

test('flush also waits for an edit queued during a failed write', async (t) => {
  const gate = Promise.withResolvers()
  const { store, writes } = await setup(t)
  await store.hydrate(initialCollections())
  const save = windowApi.saveCollections
  windowApi.saveCollections = async () => {
    windowApi.saveCollections = (raw) => gate.promise.then(() => save(raw))
    throw new Error('read-only')
  }
  const failed = assert.rejects(store.deletePlaylist('playlist:1'), /read-only/)
  let exited = false
  const exit = store.flush().then(() => { exited = true })
  const edit = store.addTrack('playlist:1', 'c')
  await failed
  await new Promise(setImmediate)
  assert.equal(exited, false)
  assert.equal(store.saveState, 'saving')
  gate.resolve()
  await exit
  assert.equal(await edit, true)
  assert.deepEqual(writes[0].playlists[0].trackIds, ['b', 'c'])
})
