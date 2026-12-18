import { defineStore } from 'pinia'
import {
  FAVORITES_ID,
  addTrack,
  createPlaylist,
  deletePlaylist,
  emptyCollections,
  hasTrack,
  normalizeCollections,
  removeTrack,
  renamePlaylist,
  toggleFavorite,
  trackIdsFor,
} from '../utils/collectionModel.mjs'

const pendingWrites = new WeakMap()

// Build each edit from the last acknowledged snapshot. A failed edit must never
// become part of a later write, even when both were requested in the same tick.
function enqueueEdit(store, edit) {
  const key = store.$state ?? store
  const previous = pendingWrites.get(key) ?? Promise.resolve()
  const run = async () => {
    if (!store.hydrated) await store.hydrate()
    const { collections, result } = edit()
    if (collections) {
      const saved = await windowApi.saveCollections(JSON.stringify(collections))
      store.applyCollections(saved)
    }
    return result
  }
  const task = previous.then(run, run)
  pendingWrites.set(key, task)
  store.saveState = 'saving'

  const finish = (status) => {
    if (pendingWrites.get(key) !== task) return
    pendingWrites.delete(key)
    store.saveState = status
  }
  task.then(() => finish('saved'), () => finish('failed'))
  return task
}

export const useCollectionStore = defineStore('collectionStore', {
  state: () => ({
    ...emptyCollections(),
    hydrated: false,
    saveState: 'saved',
  }),
  getters: {
    favoriteCount: (state) => state.favoriteTrackIds.length,
    isFavorite: (state) => (trackId) => state.favoriteTrackIds.includes(trackId),
    playlistById: (state) => (playlistId) => state.playlists.find((item) => item.id === playlistId) || null,
    trackIdsByPlaylist: (state) => (playlistId) => trackIdsFor(state, playlistId),
  },
  actions: {
    applyCollections(value) {
      if (!Array.isArray(value?.favoriteTrackIds) || !Array.isArray(value?.playlists)) {
        throw new Error('收藏和歌单数据无效')
      }
      const normalized = normalizeCollections(value)
      this.version = normalized.version
      this.nextPlaylistId = normalized.nextPlaylistId
      this.favoriteTrackIds = normalized.favoriteTrackIds
      this.playlists = normalized.playlists
    },
    snapshot() {
      return normalizeCollections(this)
    },
    async hydrate(initialCollections) {
      if (this.hydrated) return
      const value = arguments.length ? initialCollections : await windowApi.getCollections()
      if (this.hydrated) return
      this.applyCollections(value)
      this.hydrated = true
    },
    async flush() {
      const key = this.$state ?? this
      while (pendingWrites.has(key)) {
        try {
          await pendingWrites.get(key)
        } catch (error) {
          if (!pendingWrites.has(key)) throw error
        }
      }
    },
    toggleFavorite(trackId) {
      return enqueueEdit(this, () => {
        const collections = toggleFavorite(this, trackId)
        return { collections, result: collections.favoriteTrackIds.includes(trackId) }
      })
    },
    createPlaylist(name) {
      return enqueueEdit(this, () => {
        const { collections, playlist } = createPlaylist(this, name)
        return { collections, result: playlist }
      })
    },
    renamePlaylist(playlistId, name) {
      return enqueueEdit(this, () => ({ collections: renamePlaylist(this, playlistId, name) }))
    },
    deletePlaylist(playlistId) {
      return enqueueEdit(this, () => ({ collections: deletePlaylist(this, playlistId) }))
    },
    addTrack(playlistId, trackId) {
      return enqueueEdit(this, () => {
        if (hasTrack(this, playlistId, trackId)) return { result: false }
        return { collections: addTrack(this, playlistId, trackId), result: true }
      })
    },
    removeTrack(playlistId, trackId) {
      return enqueueEdit(this, () => {
        if (!hasTrack(this, playlistId, trackId)) return { result: false }
        return { collections: removeTrack(this, playlistId, trackId), result: true }
      })
    },
    isReservedPlaylist(playlistId) {
      return playlistId === FAVORITES_ID
    },
  },
})
