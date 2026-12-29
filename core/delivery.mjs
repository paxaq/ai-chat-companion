// How a reply is delivered when the companion talks as a person: a few short messages, typed one after
// another, instead of one composed paragraph. The shape is drawn here, by chance and by state, because a
// model left to choose writes the same tidy length every time.
import {sour} from './mood.mjs'

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const ASKS = /怎么|为什么|为啥|如何|讲讲|说说|解释|区别|建议|怎样|how|why|explain/i

// {count, chars}: how many messages this turn, and how long each may be.
export function plan({state, observation, message = '', random = Math.random}) {
  const roll = random()
  let count = roll < .45 ? 1 : roll < .83 ? 2 : roll < .97 ? 3 : 4
  let chars = [14, 22, 30][Math.floor(random() * 3)]
  // A real question, or someone who wrote a lot, gets more than a one-liner.
  if (ASKS.test(message) || message.length > 120 || ['梳理', '建议'].includes(observation?.need)) { count = clamp(count + 1, 2, 3); chars = 40 }
  else if (state.energy > .7 && state.valence > .3 && random() < .5) count = Math.min(count + 1, 3)
  if (state.energy < .25) { count = Math.min(count, 2); chars = Math.min(chars, 18) }
  if (sour(state)) { count = 1; chars = 14 }
  return {count, chars}
}
export const planLine = ({count, chars}) => '这一轮回' + count + '条消息，每条单独一行，每条不超过' + chars + '个字。' + (count === 1 ? '就一句，别展开。' : '')

// The model's text as separate messages: one per line, without markup, without the full stop nobody types.
export function bubbles(text, max = 5) {
  const lines = text.split(/\n+/).map(line => line.replace(/\*\*|^[\s>#]*(?:[-•*]\s+|\d+[、)]\s*|\d+\.\s+)?/g, '').replace(/[（(]?\s*\[([^\]]*)\]\([^)]*\)\s*[)）]?/g, '').trim().replace(/。$/, '')).filter(Boolean)
  return lines.length > max ? [...lines.slice(0, max - 1), lines.slice(max - 1).join(' ')] : lines
}

// When each message appears, in milliseconds after the one before. `elapsed` is how long the model took,
// which already counts as thinking time for the first one.
export function timing(list, {elapsed = 0, state = null, random = Math.random} = {}) {
  const slow = state && state.energy < .25 ? 1.4 : 1
  return list.map((text, i) => {
    const typing = [...text].length * 75 * (.8 + random() * .4) * slow
    return {text, delay: Math.round(i ? clamp(500 + typing, 700, 4000) : clamp(400 + typing - elapsed, 300, 2500))}
  })
}
