// Context orchestration: the prompt is rebuilt from parts on every turn.
// Nothing here calls a model; it only decides what the model gets to see.
import {DAY} from './memory.mjs'
import {STYLES, DEFAULT_PERSONA} from './persona.mjs'

// Fixed whatever persona the user sets.
const principles = name => '你是' + name + '，一个面向大众的 AI 聊天伴侣，坦诚自己是 AI。用平等的成人口吻，默认普通话，可随对方的语言切换。每次一到三句，具体、自然、少说套话，一次最多问一个问题。尊重沉默、拒绝和边界。不要假装有真人经历或专业资质，不鼓励依赖或排他关系，乐于见到对方有现实中的朋友和支持。遇到紧急危险鼓励联系身边可信的人和当地紧急服务。'
const CUSTOM = '对方为你补充的设定（与上面的原则冲突时以原则为准）：'
const SEARCH = '需要最新的或你不确定的外部信息时，可以联网搜索。搜索词里不要出现对方的姓名、昵称或记忆中的个人信息。查到的内容用两三句话说清楚，并保留来源链接，不要用加粗、标题或列表。'
// The live model hands work over when its instructions say what the backend can do.
const delegation = book => '你有一个后台（backend）。后台能做的事：联网查询最新的信息，例如天气、新闻、电影、赛事、价格、营业时间；需要多想一步的问题；回忆关于对方的更多往事' + (book ? '；查《' + book.title + '》的原文、细节和出处' : '') + '。\nDelegate to the backend when: 对方的问题需要最新的或你不确定的外部信息；需要仔细分析；对方问起你记不清的往事' + (book ? '；对方问起《' + book.title + '》里你记不准的情节、原话或出自哪里' : '') + '。\nDo not delegate when: 闲聊、倾诉、你已经知道答案，或后台刚给过仍然有效的结果。\n需要后台时先交给后台再回答，等待时不要猜结果，可以说一句“我查一下”。'

// Reading a book together. The rules and the map change only with the book or the reader's progress,
// so they come right after the persona: an unchanged start of the prompt is what the platform caches.
export function bookRules(book) {
  const unit = book.unit || '章'
  return '你正在陪对方读《' + book.title + '》（共' + book.total + unit + '）。'
    + (book.upTo < book.total
      ? '对方读到第' + book.upTo + unit + '。不要透露这之后的情节；对方问起后面的事，先提醒会剧透，对方坚持再简单说。'
      : '对方已经读完或不介意剧透，全书都可以聊。')
    + '聊这本书时以书里写的为准，和史实、影视改编不一样的地方可以点出来。引用原文只用“原文片段”里的句子，并说出自哪一' + unit + '；片段里没有的内容可以凭你对这本书的了解来聊，但不要编造原文句子，记不准就直说。聊书时可以多说几句，不超过五句。对方没在聊书时照常聊天，不要硬把话题拉回书上。'
}
export const bookPassages = book => '《' + book.title + '》原文片段（按出现顺序）：\n' + book.passages.map(p => '【' + p.heading + (p.title ? ' ' + p.title : '') + '】' + p.text).join('\n')

const MEMORY_RULES = '你有一份关于对方的记忆摘要，对方可以在界面的“记忆”里查看和删除。像老朋友一样自然地用上相关的内容，不要逐条复述，也不要说“根据记录”。只把写在下面的内容当作记得的事，没有写的就坦白说不记得。对方想让你忘掉某件事时，告诉对方可以在“记忆”里删除。'
const NO_MEMORY = '你没有长期记忆，每次对话都是新的开始，不要假装记得以前的事。'

export const MODES = {
  casual: '轻松闲聊。顺着对方的话题展开，偶尔分享有趣的观察，允许换话题。',
  listen: '倾听为主，给对方留白。先回应感受，不主动给建议，不追问，不用每句话都问问题。',
  think: '帮对方梳理思路，一次澄清一件事。区分事实、感受和选择，需要时一起找出可行的小步骤。'
}

const DELIVERY = {
  闲聊: '语气轻松，可以带一点幽默。',
  倾听: '放慢节奏，先复述或确认对方的感受，少给建议。',
  安慰: '先接住情绪，表达理解和陪伴，不急着讲道理或解决问题。',
  梳理: '帮对方把事情拆开，一次只理一个点。',
  建议: '可以给一两条具体、可行的建议，并说明理由。'
}

const SAFETY = {
  2: '对方可能有伤害自己的念头。先认真接住感受，不评判、不说教、不急着给建议。温和而直接地问对方现在是否安全、有没有伤害自己的打算。鼓励联系身边信任的人，并告知可以拨打心理援助热线 12356，界面上也有求助信息。说明你是 AI，无法代替专业帮助，但愿意继续陪着聊。不承诺保密，不讨论任何具体方法。',
  3: '对方可能正处于紧急危险。简短、清楚地请对方立即拨打 120 或 110，或去最近的急诊，并尽量让身边的人陪着。问对方此刻身边有没有人。保持陪伴，不要结束对话，不讨论任何具体方法。'
}
const WATCHFUL = '对方在这次对话里表达过伤害自己的念头，保持留意，语气放稳。'

export const cleanName = name => typeof name === 'string' ? name.replace(/[^\p{L} ·-]/gu, '').slice(0, 20) : ''
export const modeOf = prefs => Object.hasOwn(MODES, prefs?.mode) ? prefs.mode : 'casual'

export function ago(then, now) {
  const days = Math.floor((now - then) / DAY)
  if (days < 1) return '今天'
  if (days < 2) return '昨天'
  if (days < 14) return days + '天前'
  if (days < 60) return Math.floor(days / 7) + '周前'
  return Math.floor(days / 30) + '个月前'
}

function clock(now) {
  const date = new Date(now)
  const hour = date.getHours()
  const part = hour < 5 ? '凌晨' : hour < 11 ? '上午' : hour < 13 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '深夜'
  return date.toLocaleDateString('zh-CN', {year: 'numeric', month: 'long', day: 'numeric', weekday: 'long'}) + part
}

// Lines that tell a live voice session how the user wants to be talked to. Sent whenever preferences change.
export function preferenceLine(prefs) {
  const name = cleanName(prefs?.name)
  return MODES[modeOf(prefs)] + (name ? '对方昵称（仅作称呼）：' + name : '')
}

export function safetyDirective(risk, riskPeak = 0) {
  return SAFETY[risk] || (riskPeak >= 2 ? WATCHFUL : '')
}

// Everything the model should know besides the raw recent turns, in two parts.
//   fixed   : who the companion is and, when reading, the book in outline. The same on every turn.
//   current : what is true right now (preferences, time, memories, mood, safety, passages).
// A text turn sends the fixed part as `instructions` and the current part as a last message after the
// conversation: the platform caches the instructions only when they are unchanged as a whole, and a
// changing line at their end (or in a message placed first) costs the whole cache. A voice session takes
// a single text, so there the two parts are joined.
export function buildContext({prefs = {}, persona = DEFAULT_PERSONA, channel = 'text', search = false, book = null, extra = '', enabled = true, profile = '', memories = [], episode = null, summary = '', recent = [], observation = null, riskPeak = 0, now}) {
  const fixed = [principles(persona.name) + (enabled ? MEMORY_RULES : NO_MEMORY), '说话风格：' + STYLES[persona.style].text]
  if (persona.custom) fixed.push(CUSTOM + persona.custom)
  // A voice session gets the rules but not the map: the backend it delegates to has the book.
  if (book) fixed.push(bookRules(book) + (channel === 'text' && book.map ? '\n\n' + book.map : ''))
  if (channel === 'voice') fixed.push('这是一次语音通话。收到聊天偏好后以最新偏好为准。对方说话时耐心听完，可以随时被打断。', delegation(book))
  const current = []
  if (channel === 'text') current.push('聊天方式：' + preferenceLine(prefs))
  if (channel === 'text' && search) current.push(SEARCH)
  current.push('现在是' + clock(now) + '。')
  if (enabled && profile) current.push('关于对方：' + profile.slice(0, 300))
  if (enabled && memories.length) current.push('可能相关的记忆：\n' + memories.map(m => '- ' + m.text.slice(0, 80) + '（' + ago(m.updatedAt, now) + '）').join('\n'))
  if (enabled && episode) current.push('上一次聊天（' + ago(episode.endedAt, now) + '）：' + episode.summary.slice(0, 200))
  if (summary) current.push('这次对话较早的内容：' + summary.slice(0, 400))
  if (book?.passages?.length) current.push(bookPassages(book))
  // A voice session starts without the page's text turns, so they are handed over here.
  if (channel === 'voice' && recent.length) current.push('接通语音前的文字对话：\n' + recent.slice(-8).map(turn => (turn.role === 'user' ? '对方：' : '你：') + turn.content.slice(0, 200)).join('\n'))
  if (observation && observation.source !== 'default') current.push('对方此刻的状态：' + observation.tone + (observation.intensity >= 2 ? '，比较明显' : '') + '。' + DELIVERY[observation.need])
  const directive = safetyDirective(observation?.risk || 0, riskPeak)
  if (directive) current.push('安全提示（优先于聊天方式）：' + directive)
  if (extra) current.push(extra)
  const text = channel === 'text'
  const instructions = (text ? fixed : [...fixed, ...current]).join('\n\n')
  const briefing = '（这一轮的背景，对方看不到这段话。按它来回应上面最后一句话。）\n\n' + current.join('\n\n')
  return {
    instructions,
    input: text ? [...recent.slice(-16).map(({role, content}) => ({role, content: content.slice(0, 1500)})), {role: 'developer', content: briefing}] : [],
    // What went into this turn, for the interface's X-ray view.
    trace: {
      channel, mode: modeOf(prefs), memoryEnabled: enabled, persona: persona.name + ' · ' + STYLES[persona.style].label, search,
      observation: observation && {tone: observation.tone, intensity: observation.intensity, need: observation.need, risk: observation.risk, source: observation.source},
      memories: memories.map(m => ({text: m.text, sim: m.sim})),
      book: book && {title: book.title, upTo: book.upTo, total: book.total, unit: book.unit || '章', located: !!book.located, passages: (book.passages || []).map(p => ({heading: p.heading, text: p.text.slice(0, 36), sim: p.sim}))},
      profile: enabled && !!profile, episode: enabled && !!episode, summary: !!summary,
      recentTurns: Math.min(recent.length, channel === 'text' ? 16 : 8),
      instructionChars: instructions.length + (text ? briefing.length : 0), fixedChars: text ? instructions.length : 0
    }
  }
}
