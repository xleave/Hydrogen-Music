import assert from 'node:assert/strict'
import test from 'node:test'
import { importWithStubs } from './helpers/import-with-stubs.mjs'

async function setup(t, readLyrics) {
  const refs = {
    lyricShow: { value: true },
    widgetState: { value: false },
    playerChangeSong: { value: false },
  }
  const store = {
    clearLyrics() { this.lines = null },
    applyParsedLyrics(parsed) { this.lines = parsed.lines },
  }
  globalThis.windowApi = { getLocalMusicLyric: readLyrics }
  t.after(() => { delete globalThis.windowApi })
  const lyrics = await importWithStubs(new URL('../src/utils/player/lyrics.js', import.meta.url), {
    './state': { playerRefs: refs, playerStore: store },
  })
  lyrics.prepareLyricsForTrackChange()
  return { refs, store, ...lyrics }
}

test('a failed lyric read finishes the cover and title transition and reports the error', async (t) => {
  const { loadLocalLyrics, refs, store } = await setup(t, async () => { throw new Error('unreadable') })
  await assert.rejects(loadLocalLyrics('song', 1, () => 1), /unreadable/)
  assert.equal(store.lines, null)
  assert.equal(refs.playerChangeSong.value, false)
  assert.equal(refs.lyricShow.value, true)
})

test('an obsolete read cannot reveal a new song and switching to the widget clears its fade', async (t) => {
  const { loadLocalLyrics, refs, store } = await setup(t, async (file) => '[00:03]' + file)
  assert.equal(await loadLocalLyrics('old', 1, () => 2), false)
  assert.equal(store.lines, null)
  assert.equal(refs.playerChangeSong.value, true)
  assert.equal(refs.lyricShow.value, false)

  refs.widgetState.value = true
  await loadLocalLyrics('new', 2, () => 2)
  assert.equal(store.lines[0].lyric, 'new')
  assert.equal(refs.playerChangeSong.value, false)
  assert.equal(refs.lyricShow.value, false)
})
