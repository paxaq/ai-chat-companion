// Single-user persistent state: one JSON file, written atomically, readable only by the owner.
// It holds distilled memories and summaries, never raw transcripts or audio.
import {readFile, writeFile, rename, mkdir} from 'node:fs/promises'
import {dirname} from 'node:path'
import {randomUUID} from 'node:crypto'

const empty = () => ({version: 1, enabled: true, persona: null, reading: null, mood: null, profile: '', reflectedAt: 0, memories: [], followups: [], episodes: []})

export async function createStore(file) {
  let data = empty()
  if (file) {
    try {
      data = {...empty(), ...JSON.parse(await readFile(file, 'utf8'))}
    } catch (err) {
      // A missing file is a first run. Anything else must not be overwritten silently.
      if (err.code !== 'ENOENT') throw new Error('无法读取记忆文件 ' + file + '：' + err.message)
    }
  }
  let writing = Promise.resolve()

  function save() {
    if (!file) return writing
    const snapshot = JSON.stringify(data, null, 1)
    writing = writing.then(async () => {
      await mkdir(dirname(file), {recursive: true})
      await writeFile(file + '.tmp', snapshot, {mode: 0o600})
      await rename(file + '.tmp', file)
    }).catch(err => console.warn('store', err.code || err.message))
    return writing
  }

  return {
    get data() { return data },
    save,
    id: () => randomUUID().slice(0, 8),
    // Forget everything the companion learned about the user. The switch, the persona and the book being read are settings, and survive.
    wipe() {
      data = {...empty(), enabled: data.enabled, persona: data.persona, reading: data.reading}
      return save()
    }
  }
}
