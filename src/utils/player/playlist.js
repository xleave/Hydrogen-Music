import { noticeOpen } from '../dialog'
import { useLocalStore } from '../../store/localStore'
import pinia from '../../store/pinia'
import { playerRefs } from './state'
import { addSong, clearPlayback, getSongUrl, registerNextTrackHandler, startMusic } from './playback'
import { buildPlaylistCheckpoint } from './playlistCheckpoint.mjs'
import { queueSelection, shuffledTracks } from './playbackOrder.mjs'

const localStore = useLocalStore(pinia)
const {
  currentIndex,
  currentMusic,
  listInfo,
  lyricShow,
  playing,
  playlistWidgetShow,
  playMode,
  progress,
  shuffleIndex,
  shuffledList,
  songId,
  songList,
  volume,
  widgetState,
} = playerRefs

let pendingPlaylist = null
let playlistHydrated = false
let saveRevision = 0
let savedRevision = 0
let pendingSnapshot = null
let pendingSignature = null
let pendingStructureRevision = null
let lastSavedSignature = null
let saveLoop = null
let structureRevision = 0
let persistedStructureRevision = -1
let inFlightStructureRevision = null
let cachedStructureRevision = -1
let cachedSongCount = -1
let cachedShuffleCount = -1
let cachedSongIdsJson = '[]'
let cachedShuffledIdsJson = '[]'

function markStructureChanged() {
  structureRevision += 1
}

export function localMusicHandle(list, firstOnly = false) {
  const tracks = list.map((song) => ({
    id: song.id,
    ar: (song.common.artists?.length ? song.common.artists : ['其他']).map((name) => ({ id: 'local', name })),
    url: song.dirPath,
    name: song.common.title,
    localName: song.common.localTitle,
    album: song.common.album || '',
    type: 'local',
    sampleRate: (song.format.sampleRate || 0) / 1000,
    bitsPerSample: song.format.bitsPerSample || 0,
    bitrate: Math.round((song.format.bitrate || 0) / 1000),
  }))
  return firstOnly ? tracks[0] : tracks
}

function indexTracks(nodes, byId = new Map()) {
  for (const node of nodes || []) {
    if (node.children) indexTracks(node.children, byId)
    else if (node.id && node.common && node.format) {
      byId.set(node.id, node)
      // v3 snapshots used the absolute path as the track id.
      if (node.dirPath) byId.set(node.dirPath, node)
    }
  }
  return byId
}

function supersedePendingRestore() {
  pendingPlaylist = null
  playlistHydrated = true
}

function replaceQueue(listType, tracks, firstId) {
  supersedePendingRestore()
  listInfo.value = { id: 'local', type: listType }
  songList.value = [...tracks]
  shuffledList.value = playMode.value === 3 ? shuffledTracks(tracks, firstId) : null
  shuffleIndex.value = 0
  markStructureChanged()
}

export function addToList(listType, tracks) {
  replaceQueue(listType, tracks, songId.value)
  persistQueue()
}

export function addLocalMusicTOList(listType, localTracks, playId, playIndex) {
  const index = localTracks[playIndex]?.id === playId ? playIndex : localTracks.findIndex((track) => track.id === playId)
  if (index < 0) return
  replaceQueue(listType, localMusicHandle(localTracks), playId)
  addSong(playId, index, true)
  persistQueue()
}

export function markPlaylistCleared() {
  supersedePendingRestore()
  clearPlayback()
  playlistWidgetShow.value = false
  widgetState.value = true
  lyricShow.value = false
  listInfo.value = null
  songList.value = []
  shuffledList.value = null
  currentIndex.value = 0
  shuffleIndex.value = 0
  songId.value = null
  markStructureChanged()
  persistQueue()
}

export function setShuffledList(playAll = false) {
  shuffledList.value = shuffledTracks(songList.value, songId.value, playAll)
  shuffleIndex.value = 0
  markStructureChanged()
}

function activeIndex() { return playMode.value === 3 ? shuffleIndex.value : currentIndex.value }

function playAt(index, autoplay = true) {
  const selection = queueSelection(playMode.value, index, songList.value, shuffledList.value)
  if (!selection) return
  if (playMode.value === 3) shuffleIndex.value = selection.shuffleIndex
  addSong(selection.track.id, selection.currentIndex, autoplay)
  persistQueue()
}

// The widget always displays source order, including while shuffle is active.
export function selectTrack(id, index) {
  if (songList.value?.[index]?.id !== id) return
  if (playMode.value === 3) {
    shuffleIndex.value = shuffledList.value.findIndex((track) => track.id === id)
  }
  addSong(id, index, true)
  persistQueue()
}

export function removeTrack(index, id) {
  const tracks = songList.value
  if (!tracks?.[index] || tracks[index].id !== id) return
  if (tracks.length === 1) return markPlaylistCleared()

  const removingCurrent = index === currentIndex.value
  tracks.splice(index, 1)
  markStructureChanged()
  if (playMode.value === 3) {
    const shuffled = shuffledList.value
    const removed = shuffled.findIndex((track) => track.id === id)
    shuffled.splice(removed, 1)
    if (removed < shuffleIndex.value) shuffleIndex.value -= 1
  }
  if (removingCurrent) {
    // Continue in the existing shuffle order. In source order, deleting the
    // last song keeps the previous song selected, as in the original widget.
    const next = playMode.value === 3 ? shuffleIndex.value : Math.min(index, tracks.length - 1)
    playAt(next, playing.value)
  } else {
    if (index < currentIndex.value) currentIndex.value -= 1
    persistQueue()
  }
}

export function playLast() { playAt(activeIndex() - 1) }
export function playNext() { playAt(activeIndex() + 1) }

registerNextTrackHandler(playNext)

export function changePlayMode() {
  applyPlayMode((playMode.value + 1) % 4)
  windowApi.changeTrayMusicPlaymode(playMode.value)
}

export function applyPlayMode(mode) {
  const normalizedMode = Number.isInteger(mode) ? Math.max(0, Math.min(3, mode)) : 0
  playMode.value = normalizedMode
  currentMusic.value?.loop(normalizedMode === 2)
  if (normalizedMode === 3) setShuffledList()
  else {
    shuffledList.value = null
    shuffleIndex.value = 0
    markStructureChanged()
  }
  persistQueue()
}

export function playAll(listType, tracks) {
  if (!tracks?.length) return
  replaceQueue(listType, tracks)
  playAt(0)
}

function insertNext(tracks, cursor, nextSong) {
  const previous = tracks.findIndex((track) => track.id === nextSong.id)
  if (previous >= 0) {
    tracks.splice(previous, 1)
    if (previous < cursor.value) cursor.value -= 1
  }
  tracks.splice(cursor.value + 1, 0, nextSong)
}

export function addToNext(nextSong, autoplay) {
  if (!nextSong) return
  if (nextSong.id === songId.value) {
    if (autoplay) startMusic()
    return
  }
  if (!songList.value?.length) {
    replaceQueue('local', [nextSong], nextSong.id)
    playAt(0, autoplay)
    return
  }
  insertNext(songList.value, currentIndex, nextSong)
  if (playMode.value === 3) insertNext(shuffledList.value, shuffleIndex, nextSong)
  markStructureChanged()
  if (autoplay) return playNext()
  noticeOpen('已添加至下一首', 2)
  persistQueue()
}

export function addToNextLocal(song, autoplay) { addToNext(localMusicHandle([song], true), autoplay) }

function refreshStructureCacheIfNeeded() {
  const songs = songList.value || []
  const shuffled = shuffledList.value || []
  if (
    cachedStructureRevision === structureRevision
    && cachedSongCount === songs.length
    && cachedShuffleCount === shuffled.length
  ) return

  cachedSongIdsJson = JSON.stringify(songs.map((track) => track.id))
  cachedShuffledIdsJson = JSON.stringify(shuffled.map((track) => track.id))
  cachedStructureRevision = structureRevision
  cachedSongCount = songs.length
  cachedShuffleCount = shuffled.length
}

function compactPlaylistCheckpoint() {
  refreshStructureCacheIfNeeded()
  const includeStructure = structureRevision !== persistedStructureRevision
    && structureRevision !== inFlightStructureRevision
  return buildPlaylistCheckpoint({
    structureRevision,
    songIdsJson: cachedSongIdsJson,
    shuffledSongIdsJson: cachedShuffledIdsJson,
    currentSongId: songId.value,
    currentIndex: currentIndex.value,
    shuffleIndex: shuffleIndex.value,
    progress: progress.value,
    volume: volume.value,
    playMode: playMode.value,
  }, includeStructure)
}

async function drainPlaylistSaves() {
  try {
    while (savedRevision < saveRevision) {
      const revision = saveRevision
      const payload = pendingSnapshot
      const signature = pendingSignature
      const payloadStructureRevision = pendingStructureRevision
      inFlightStructureRevision = payloadStructureRevision
      try {
        await windowApi.saveLastPlaylist(payload)
        if (payloadStructureRevision !== null) {
          persistedStructureRevision = Math.max(persistedStructureRevision, payloadStructureRevision)
        }
        lastSavedSignature = signature
        savedRevision = revision
      } finally {
        inFlightStructureRevision = null
      }
    }
  } finally {
    saveLoop = null
  }
  if (savedRevision < saveRevision) return ensureSaveLoop()
}

function ensureSaveLoop() {
  if (!saveLoop) saveLoop = drainPlaylistSaves()
  return saveLoop
}

function persistQueue() {
  savePlaylist().catch((error) => console.error('[playlist.save]', error))
}

export function savePlaylist() {
  if (!playlistHydrated) return Promise.resolve()
  const checkpoint = compactPlaylistCheckpoint()
  if (saveLoop && checkpoint.signature === pendingSignature) return saveLoop
  if (!saveLoop && checkpoint.signature === lastSavedSignature) return Promise.resolve()
  pendingSnapshot = checkpoint.payload
  pendingSignature = checkpoint.signature
  pendingStructureRevision = checkpoint.structureRevision
  saveRevision += 1
  return ensureSaveLoop()
}

export async function loadLastSong(initialPlaylist) {
  const saved = arguments.length ? initialPlaylist : await windowApi.getLastPlaylist()
  if (playlistHydrated) return
  if (Number.isFinite(saved?.volume)) volume.value = Math.max(0, Math.min(1, saved.volume))
  if (Number.isInteger(saved?.playMode)) playMode.value = Math.max(0, Math.min(3, saved.playMode))
  if (Number.isSafeInteger(saved?.structureRevision)) structureRevision = Math.max(structureRevision, saved.structureRevision)
  if (!(saved?.songIds ?? saved?.songList)?.length) {
    songList.value = []
    playlistHydrated = true
    markStructureChanged()
    return
  }
  pendingPlaylist = saved
  restorePlaylistFromLibrary(localStore.localMusicList)
}

function restoreShuffle(ids, tracks, byId, currentId) {
  // Older checkpoints could contain the shuffle order of a different queue.
  const remaining = new Map(tracks.map((track) => [track.id, track]))
  const shuffled = []
  for (const id of ids) {
    const trackId = byId.get(id)?.id
    if (!remaining.has(trackId)) continue
    shuffled.push(remaining.get(trackId))
    remaining.delete(trackId)
  }
  if (!shuffled.length) return shuffledTracks(tracks, currentId)
  return shuffled.concat([...remaining.values()])
}

export function restorePlaylistFromLibrary(library) {
  if (!pendingPlaylist || !Array.isArray(library) || !library.length) return
  const saved = pendingPlaylist
  const byId = indexTracks(library)
  const songIds = saved.songIds || saved.songList?.map((track) => track.id) || []
  const shuffledSongIds = saved.shuffledSongIds || saved.shuffledList?.map((track) => track.id) || []
  const oldIndex = Math.max(0, Math.min(Number(saved.currentIndex) || 0, songIds.length - 1))
  const selected = byId.get(saved.currentSongId || songIds[oldIndex])
  // Older queues can contain duplicate tracks from overlapping roots. Count
  // surviving predecessors to find the next song if the selection is missing.
  const resolved = new Set()
  let predecessors = 0
  for (const [index, id] of songIds.entries()) {
    const track = byId.get(id)
    if (!track || resolved.has(track)) continue
    resolved.add(track)
    if (index < oldIndex) predecessors += 1
  }
  // An empty result can mean a removable/NAS library is temporarily absent.
  // Keep the pending snapshot until at least one saved track can be resolved,
  // or until an explicit user action supersedes it.
  if (!resolved.size) return

  supersedePendingRestore()
  const restored = localMusicHandle([...resolved])
  songList.value = restored
  markStructureChanged()
  const savedIndex = restored.findIndex((track) => track.id === selected?.id)
  currentIndex.value = savedIndex >= 0 ? savedIndex : Math.min(predecessors, restored.length - 1)
  const restoredId = restored[currentIndex.value].id
  songId.value = restoredId
  const shuffled = playMode.value === 3 ? restoreShuffle(shuffledSongIds, restored, byId, restoredId) : null
  shuffledList.value = shuffled
  shuffleIndex.value = shuffled?.findIndex((track) => track.id === restoredId) ?? 0

  const requestedResume = savedIndex >= 0 && Number.isFinite(saved.progress) ? Math.max(0, saved.progress) : 0
  // Keep the saved position available to quit/periodic saves while decoding.
  getSongUrl(currentIndex.value, false, requestedResume)
}
