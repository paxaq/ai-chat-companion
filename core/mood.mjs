// A character's inner state. Nothing here calls a model.
//   valence : how they feel, -1 (foul) to 1 (great)
//   energy  : how awake and talkative, 0 to 1
//   warmth  : how they feel about the person they are talking to, -1 to 1
// Three things move it:
//   the day     : each date has its own baseline and something going on, the same for everyone they talk to
//   the moment  : what was just said to them lands as a feeling (see FEELS) and pushes the state
//   time        : a reaction fades back to the day's baseline; how they feel about a person fades slowly
const HOUR = 3600000

// What a message can do to the one who receives it. The observer picks one; each moves [valence, energy, warmth].
const EFFECT = {
  无感: [0, 0, 0],
  被逗乐: [.18, .04, .08],
  被夸: [.15, .02, .1],
  被关心: [.12, 0, .15],
  被道歉: [.12, 0, .22],
  有共鸣: [.12, .03, .12],
  感兴趣: [.06, .04, .05],
  无聊: [-.06, -.08, -.04],
  被敷衍: [-.1, -.05, -.1],
  被冒犯: [-.25, .05, -.25],
  被质疑: [-.12, .05, -.08],
  尴尬: [-.08, -.03, 0],
  担心对方: [-.05, 0, .1]
}
export const FEELS = Object.keys(EFFECT)

const DAYS = ['昨晚睡得不错', '昨晚没睡好', '今天事情多，有点赶', '今天比较闲', '上午一直在开会', '手上的活儿今天挺顺', '被一件小事卡了半天', '刚运动完', '咖啡喝多了', '今天没什么特别的']

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const round = value => Math.round(value * 100) / 100

// A repeatable random source from a string, so that a date gives the same day to every conversation.
function seeded(key) {
  let h = 2166136261
  for (const ch of key) h = Math.imul(h ^ ch.codePointAt(0), 16777619)
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507)
    h = Math.imul(h ^ (h >>> 13), 3266489909)
    return ((h ^= h >>> 16) >>> 0) / 4294967296
  }
}

// How awake a person is through the day.
const awake = hour => [.3, .3, .3, .3, .3, .35, .6, .85, .9, 1, 1, 1, .85, .85, .95, .95, .95, .95, .9, .9, .9, .85, .7, .5][hour]

// The day's baseline: most days are ordinary, some are good or bad for no reason the other person can see.
export function today(name, now, days = []) {
  const date = new Date(now)
  const random = seeded(name + date.getFullYear() + '-' + date.getMonth() + '-' + date.getDate())
  const list = days.length ? days : DAYS
  return {valence: round((random() + random() + random()) / 3 * 1.1 - .45), energy: round(.55 + random() * .35), note: list[Math.floor(random() * list.length)]}
}

// The state right now: what was saved, faded toward today's baseline by the time that has passed.
export function current(saved, name, now, days) {
  const base = today(name, now, days)
  const rested = base.energy * awake(new Date(now).getHours())
  if (!saved) return {valence: base.valence, energy: round(rested), warmth: 0, at: now, note: base.note}
  const hours = Math.max(0, now - saved.at) / HOUR
  const keep = half => .5 ** (hours / half)
  return {
    valence: round(base.valence + (saved.valence - base.valence) * keep(.7)),
    energy: round(rested + (saved.energy - rested) * keep(1)),
    warmth: round(saved.warmth * keep(72)),
    at: now, note: base.note
  }
}

// What was just said lands. The same words do not hit equally hard every time.
export function react(state, feel, intensity = 1, random = Math.random) {
  const [valence, energy, warmth] = EFFECT[feel] || EFFECT.无感
  intensity = clamp(Number(intensity) || 1, 1, 3)
  const force = intensity * (.6 + random() * .4), drift = () => (random() - .5) * .06
  // The further from the middle, the less a push in the same direction adds: moods do not pile up without end.
  const push = (value, by, middle = 0) => value + by * ((value - middle) * by > 0 ? 1 - Math.min(1, Math.abs(value - middle) / (1 - Math.abs(middle))) : 1)
  return {
    ...state,
    valence: round(clamp(push(state.valence, valence * force) + drift(), -1, 1)),
    energy: round(clamp(push(state.energy, energy * force, .5) + drift(), 0, 1)),
    warmth: round(clamp(push(state.warmth, warmth * force), -1, 1)),
    feel: feel in EFFECT ? feel : '无感', intensity
  }
}

const level = (value, steps) => steps.find(([floor]) => value >= floor)[1]
export const sour = state => state.valence < -.45 || state.warmth < -.45

// The state in words, for the model. It is told to show it, never to announce it.
export function describe(state) {
  const mood = level(state.valence, [[.45, '心情很好'], [.15, '心情不错'], [-.15, '心情平平'], [-.45, '有点烦，不太痛快'], [-2, '心情很差']])
  const energy = level(state.energy, [[.65, '精神挺好'], [.4, '状态正常'], [.2, '有点累'], [-1, '很困，快撑不住了']])
  const toward = level(state.warmth, [[.4, '和这个人聊得很投缘'], [.1, '对这个人印象不错'], [-.15, ''], [-.45, '对这个人有点不耐烦'], [-2, '被这个人惹到了，不太想搭理']])
  const lines = ['你此刻的状态（不要说出来，让它体现在语气、长短和愿不愿意多聊上）：' + [mood, energy, toward].filter(Boolean).join('，') + '。今天：' + state.note + '。']
  if (state.feel && state.feel !== '无感') lines.push('对方刚才那句话让你觉得：' + state.feel + (state.intensity >= 2 ? '（明显）' : '') + '。')
  if (sour(state)) lines.push('你现在不想装客气：回得短、冷一点，可以直接说不爽或怼回去。对方道歉或认真说话了，再慢慢缓过来，不用马上热络。')
  else if (state.energy < .2) lines.push('你很困：话尽量少，可以直说自己困了、想睡了。')
  return lines.join('\n')
}
