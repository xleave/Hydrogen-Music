import assert from 'node:assert/strict'
import test from 'node:test'
import { importWithStubs } from './helpers/import-with-stubs.mjs'

const source = (path) => new URL('../src/' + path, import.meta.url)
const noop = () => {}
const ref = (value) => ({ value })
const settings = (...localFolder) => ({
  music: { lyricSize: 26, tlyricSize: 14, rlyricSize: 12, lyricInterlude: 8 },
  local: { localFolder }, shortcuts: [], other: { quitApp: 'quit', customFont: 'Test' },
})

test('Settings loads on a normal mount, skips writes during hydration and saves edits', async (t) => {
  let failSave = true
  const saves = []
  let mounted, leave, watchSettings
  globalThis.windowApi = {
    getSettings: async () => settings('/music', '/old'),
    listSystemFonts: async () => [],
    registerShortcuts: async () => {},
  }
  t.after(() => { delete globalThis.windowApi })
  await importWithStubs(source('views/Settings.vue'), {
    vue: {
      computed: noop, ref, onBeforeUnmount: noop, onMounted: (fn) => { mounted = fn },
      onActivated: noop, // Settings is not wrapped by KeepAlive.
      watch: (inputs, fn) => { if (Array.isArray(inputs) && inputs.length > 2) watchSettings = { inputs, fn } },
      nextTick: async () => watchSettings.fn(),
    },
    'vue-router': { onBeforeRouteLeave: (fn) => { leave = fn }, useRouter: noop },
    '../utils/dialog': { dialogOpen: noop, noticeOpen: noop },
    '../utils/initApp': {
      flushSettings: async () => { if (failSave) throw new Error('disk full') }, resetSettingsPersistence: noop, settingsSaveState: ref('saved'),
      scheduleSettingsSave: (payload) => saves.push(payload),
      initSettings: () => saves.push('applied'),
    },
    '../store/playerStore': { usePlayerStore: noop },
    '../utils/setFont': { insertCustomFontStyle: noop },
    '../components/Selector.vue': { default: {} },
    '../components/settings/SettingButton.vue': { default: {} },
    '../components/settings/SettingToggle.vue': { default: {} },
  })
  assert.equal(typeof mounted, 'function')
  await mounted()
  assert.deepEqual(saves, [])
  const folders = watchSettings.inputs.find((input) => input.value?.includes?.('/old'))
  folders.value.pop()
  watchSettings.fn()
  t.mock.method(console, 'error', noop)
  assert.equal(await leave(), false)
  assert.equal(saves.length, 1)
  failSave = false
  await leave()
  assert.deepEqual(saves[0].local.localFolder, ['/music'])
  assert.equal(saves[0].music.lyricSize, 26)
  assert.equal(saves[1], 'applied')
})

async function library(t, invoke) {
  globalThis.window = { addEventListener: noop, removeEventListener: noop }
  t.after(() => { delete globalThis.windowApi; delete globalThis.window })
  const { installWindowApi } = await importWithStubs(source('platform/windowApi.js'), {
    '@tauri-apps/api/core': { invoke },
    '@tauri-apps/api/window': { getCurrentWindow: () => ({}) },
    '@tauri-apps/api/event': { listen: async () => noop },
  })
  installWindowApi()
  globalThis.windowApi = window.windowApi
  const { useLocalStore } = await importWithStubs(source('store/localStore.js'), {
    vue: { markRaw: (value) => value },
    pinia: { defineStore: (_, options) => () => ({ ...options.state(), ...options.actions }) },
    '@tauri-apps/api/core': { convertFileSrc: noop },
  })
  const store = useLocalStore()
  const restores = []
  const shared = {
    '../store/pinia': { default: {} },
    '../store/localStore': { useLocalStore: () => store },
  }
  const scan = await importWithStubs(source('utils/locaMusic.js'), {
    ...shared,
    '../store/libraryStore': { useLibraryStore: () => ({ clearExpandedFolders: noop }) },
    pinia: { storeToRefs: () => ({ isRefreshLocalFile: ref(false) }) },
    './dialog': { noticeOpen: noop },
    './player': { restorePlaylistFromLibrary: (tracks) => restores.push(tracks) },
  })
  const init = await importWithStubs(source('utils/initApp.js'), {
    ...shared,
    vue: { ref },
    pinia: { storeToRefs: (store) => store },
    './locaMusic': scan, './player/playlist': { loadLastSong: noop },
    '../store/playerStore': { usePlayerStore: () => ({
      lyricSize: ref(), tlyricSize: ref(), rlyricSize: ref(), lyricInterludeTime: ref(),
    }) },
    '../store/collectionStore': { useCollectionStore: noop },
    './setFont': { insertCustomFontStyle: noop },
  })
  return { store, restores, ...init, ...scan }
}

const song = { id: 'a', common: { artists: ['Alice', 'Alice', 'Bob'], album: 'Album' } }
const subfolder = { id: '/music/sub', children: [song] }
const snapshot = {
  complete: true, revision: 'r1', dirTree: [], count: 1,
  locaFilesMetadata: [{ id: '/music', children: [subfolder] }, subfolder],
}

test('a late cache read cannot reinstate removed roots or start a new scan', async (t) => {
  const cached = Promise.withResolvers()
  let scans = 0
  const { store, restores, initSettings } = await library(t, async (command) => {
    if (command === 'get_cached_library') return cached.promise
    if (command === 'scan_local_music') {
      scans++
      return snapshot
    }
  })
  const loading = initSettings(settings('/music'))
  await initSettings(settings())
  cached.resolve(snapshot)
  await loading
  assert.equal(scans, 0)
  assert.equal(store.localMusicList, null)
  assert.deepEqual(restores, [])
})

test('reapplying the same roots still accepts a pending refresh of the cached library', async (t) => {
  const live = Promise.withResolvers()
  const { store, initSettings } = await library(t, async (command) => {
    if (command === 'get_cached_library') return snapshot
    if (command === 'scan_local_music') return live.promise
  })
  await initSettings(settings('/music'))
  await initSettings(settings('/music'))
  assert.deepEqual(store.resolveTrackIds(['a']), [song])
  live.resolve({ ...snapshot, revision: 'r2', locaFilesMetadata: [] })
  await new Promise(setImmediate)
  assert.equal(store.libraryRevision, 'r2')
  assert.deepEqual(store.resolveTrackIds(['a']), [])
})

test('clearing all roots invalidates both outstanding scans and raw lookup indexes', async (t) => {
  const live = Promise.withResolvers()
  const { store, restores, initSettings } = await library(t, async (command) => {
    if (command === 'get_cached_library') return snapshot
    if (command === 'scan_local_music') return live.promise
  })
  await initSettings(settings('/music'))
  assert.deepEqual(store.resolveTrackIds(['a']), [song])
  assert.equal(store.updateLocalMusicDetail('localFiles', { type: 'local', id: '/music' }), true)
  await initSettings(settings())
  assert.equal(store.getFolderSongs([], '/music'), false)
  live.resolve(snapshot)
  await new Promise(setImmediate)
  assert.deepEqual(store.resolveTrackIds(['a']), [])
  assert.equal(store.getFolderSongs([], '/music'), false)
  assert.equal(store.currentSelectedInfo, null)
  assert.equal(restores.length, 1)
})

test('overlapping roots and repeated artist tags do not duplicate classified tracks', async (t) => {
  const { store, scanMusic } = await library(t, async () => snapshot)
  await scanMusic({ type: 'local' })
  assert.deepEqual(store.localMusicClassify.albums.map((album) => album.trackIds), [['a']])
  assert.deepEqual(store.localMusicClassify.artists.map((artist) => artist.trackIds), [['a'], ['a']])
})

test('partial scans retry restoration even if the next complete scan has the same revision', async (t) => {
  const revisions = []
  const { store, restores, scanMusic } = await library(t, async (_, { knownRevision }) => {
    revisions.push(knownRevision)
    return { ...snapshot, complete: revisions.length > 1 }
  })
  await scanMusic({ type: 'local' })
  assert.equal(restores.length, 0)
  await scanMusic({ type: 'local' })
  assert.deepEqual(revisions, [null, null])
  assert.equal(restores.length, 1)
  assert.equal(store.libraryRevision, 'r1')
})

test('returning to a removed folder, album or artist opens the library instead of trapping Settings', async () => {
  let valid = false
  const { default: router } = await importWithStubs(source('router/router.js'), {
    'vue-router': {
      createRouter: ({ routes }) => ({ routes, beforeEach: noop, afterEach: noop }),
      createWebHashHistory: noop,
    },
    '../store/pinia': { default: {} },
    '../store/localStore': { useLocalStore: () => ({ updateLocalMusicDetail: () => valid }) },
    '../store/libraryStore': { useLibraryStore: noop },
    '../views/Settings.vue': { default: {} },
    '../views/MyMusic.vue': { default: {} },
    '../components/CollectionDetail.vue': { default: {} },
    '../components/LocalMusicDetail.vue': { default: {} },
  })
  const routes = router.routes.find((route) => route.name === 'mymusic').children
  for (const name of ['localFiles', 'localAlbum', 'localArtist']) {
    const { beforeEnter } = routes.find((route) => route.name === name)
    const to = { name, query: { id: 'folder', type: 'local' }, params: { id: 'item' } }
    valid = false
    assert.equal(beforeEnter(to).name, 'mymusic')
    valid = true
    assert.equal(beforeEnter(to), undefined)
  }
})
