// A character: a person the companion talks as, instead of an assistant with a manner.
// It lives in a JSON file outside the repository, because it describes a real or invented person in detail:
//   name     : what they are called
//   voice    : output voice for calls
//   profile  : who they are, in the first person (life so far, work, views, how they talk)
//   examples : sample exchanges in their voice. These shape how replies sound more than any description
//   days     : things that may be going on for them on a given day; one is picked per day
import {readFile} from 'node:fs/promises'
import {VOICES} from './persona.mjs'

const text = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : ''

export function cleanCharacter(input) {
  const name = text(input?.name, 20).replace(/[^\p{L}\p{N} ·-]/gu, '')
  const profile = text(input?.profile, 8000)
  if (!name || !profile) return null
  return {
    name, profile,
    voice: VOICES.includes(input?.voice) ? input.voice : 'cedar',
    examples: text(input?.examples, 6000),
    days: (Array.isArray(input?.days) ? input.days : []).map(day => text(day, 80)).filter(Boolean).slice(0, 40)
  }
}

// null when there is no file: the companion then stays the assistant-like one with a settable persona.
export async function loadCharacter(file) {
  try {
    return cleanCharacter(JSON.parse(await readFile(file, 'utf8')))
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw new Error('无法读取人物档案 ' + file + '：' + err.message)
  }
}
