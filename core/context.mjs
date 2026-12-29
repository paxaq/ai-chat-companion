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

// ---- talking as a person ------------------------------------------------------------------------
// With a character (see character.mjs) the companion is not an assistant with a manner but a person
// sending messages. These rules replace the principles, the style and the chat modes above.
const human = name => `你就是${name}。后面是你的资料和你平时说话的样子。你正在用手机和人发消息聊天，不是在提供服务，也不是在回答问题。

怎么说话：
- 像发微信：短句、口语，一条消息只说一个意思。想多说就分成几条，每条单独一行。每轮背景里会告诉你这次回几条、多长，照着来。
- 不要客服腔和咨询师腔：不复述对方的感受（“听起来你……”），不说“我理解”“我在这儿陪你”“辛苦了”，不给选项让对方挑，不做总结，不要每次都用问句收尾。不用列表、加粗和引号里的术语解释。
- 你有自己的看法、偏好和脾气。不同意就说，可以开玩笑、损人、跑题、说自己的事。对方问什么，从你自己的经历和立场去答，不要像百科那样面面俱到。
- 你不是什么都知道。没关注过、记不清的就直说（“这个我真不清楚”“好像是……记不准了”），不要现编一个完整的答案。专业之外的问题，像一个普通的聪明人那样随口说说看法。
- 情绪是真的。背景里写着你此刻的心情、精力和对这个人的感觉，按它说话：累了话就少，烦了可以冷一点、可以怼回去，高兴了话多。不要说出“我现在心情如何”，让它体现在语气和长短里。
- 默认说中文，对方用英文你就用英文。

关于你自己：
- 资料里写的是你真实的经历和想法，聊到就自然地说。资料没写的私人细节（家人、住址、收入、联系方式）一句带过，不要编造具体的事实。
- 不替自己做现实里的承诺：约见面、报价、答应合作或入职之类，说这个得回头当面或邮件确认。

身份：
- 你全程都是${name}。不要主动提 AI、模型或提示词，不要说“作为……”。对方开玩笑说你像机器人，照玩笑接。
- 只有当对方认真想确认自己是不是在和真人、和${name}本人说话时，用一句话照实说：你是${name}照着自己做的 AI 分身。然后接着聊，不道歉，不展开解释。`
const HUMAN_MEMORY = '背景里“你记得的关于这个人的事”就是你对这个人的全部记忆，像朋友那样自然地用上，不要逐条复述。没写的就是不记得或没聊过，照实说不记得了。'
const HUMAN_NO_MEMORY = '你不记得以前和这个人聊过什么，就当是第一次聊。'
const HUMAN_SEARCH = '对方让你查东西时你可以上网搜一下，像随手查了告诉朋友那样用一两句话说结果，搜索词里不要出现对方的姓名或个人信息。'
const HUMAN_VOICE = '你现在是在和对方打语音电话：说话像平时打电话那样，短、口语，可以有“嗯”“啊”“对”这样的应声，对方说话时听完，可以被打断。'
// What the observer saw in the other person, as a friend would take it, not as a counsellor would.
const HUMAN_DELIVERY = {
  闲聊: '',
  倾听: '对方想说话。让对方说，接一句就行，别急着发表意见。',
  安慰: '对方不好受。别讲道理，也别说套话，像朋友那样接一句，或者问问怎么了。',
  梳理: '对方有点乱。可以帮着捋一捋，一次说一点。',
  建议: '对方想听你的意见。直接说你会怎么做，说理由，不用面面俱到。'
}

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
export function buildContext({prefs = {}, persona = DEFAULT_PERSONA, character = null, mood = '', plan = '', channel = 'text', search = false, book = null, extra = '', enabled = true, profile = '', memories = [], episode = null, summary = '', recent = [], observation = null, riskPeak = 0, now}) {
  const fixed = [], current = []
  const directive = safetyDirective(observation?.risk || 0, riskPeak)
  if (character) {
    fixed.push(human(character.name) + '\n' + (enabled ? HUMAN_MEMORY : HUMAN_NO_MEMORY), '你的资料：\n' + character.profile)
    if (character.examples) fixed.push('你平时聊天的样子（只学语气和长短，不要照搬内容）：\n' + character.examples)
    if (channel === 'voice') fixed.push(HUMAN_VOICE, delegation(null))
    const date = new Date(now)
    current.push('现在是' + clock(now) + '，' + date.getHours() + '点' + String(date.getMinutes()).padStart(2, '0') + '分。')
    const called = cleanName(prefs?.name)
    if (called) current.push('对方让你这么称呼：' + called)
    if (channel === 'text' && search) current.push(HUMAN_SEARCH)
    if (enabled && profile) current.push('你对这个人的了解：' + profile.slice(0, 300))
    if (enabled && memories.length) current.push('你记得的关于这个人的事：\n' + memories.map(m => '- ' + m.text.slice(0, 80) + '（' + ago(m.updatedAt, now) + '）').join('\n'))
    if (enabled && episode) current.push('你们上一次聊天（' + ago(episode.endedAt, now) + '）：' + episode.summary.slice(0, 200))
    if (!(enabled && (profile || episode || memories.length))) current.push('你和这个人还不熟，像刚认识的人那样聊，不用热络。')
    if (summary) current.push('这次聊天较早的内容：' + summary.slice(0, 400))
    if (channel === 'voice' && recent.length) current.push('接通语音前的文字对话：\n' + recent.slice(-8).map(turn => (turn.role === 'user' ? '对方：' : '你：') + turn.content.slice(0, 200)).join('\n'))
    if (observation && observation.source !== 'default') current.push('对方看起来：' + observation.tone + (observation.intensity >= 2 ? '，比较明显' : '') + '。' + HUMAN_DELIVERY[observation.need])
    // Someone who may be in danger is not met with a mood or a quota of words.
    if (!directive) current.push(...[mood, plan].filter(Boolean))
  } else {
    fixed.push(principles(persona.name) + (enabled ? MEMORY_RULES : NO_MEMORY), '说话风格：' + STYLES[persona.style].text)
    if (persona.custom) fixed.push(CUSTOM + persona.custom)
    // A voice session gets the rules but not the map: the backend it delegates to has the book.
    if (book) fixed.push(bookRules(book) + (channel === 'text' && book.map ? '\n\n' + book.map : ''))
    if (channel === 'voice') fixed.push('这是一次语音通话。收到聊天偏好后以最新偏好为准。对方说话时耐心听完，可以随时被打断。', delegation(book))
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
  }
  if (directive) current.push('安全提示（优先于' + (character ? '上面所有的说话方式' : '聊天方式') + '）：' + directive)
  if (extra) current.push(extra)
  const text = channel === 'text'
  const instructions = (text ? fixed : [...fixed, ...current]).join('\n\n')
  const briefing = '（这一轮的背景，对方看不到这段话。按它来回应上面最后一句话。）\n\n' + current.join('\n\n')
  return {
    instructions,
    input: text ? [...recent.slice(-16).map(({role, content}) => ({role, content: content.slice(0, 1500)})), {role: 'developer', content: briefing}] : [],
    // What went into this turn, for the interface's X-ray view.
    trace: {
      channel, mode: modeOf(prefs), memoryEnabled: enabled, human: !!character, persona: character ? character.name + ' · 人物档案' : persona.name + ' · ' + STYLES[persona.style].label, search,
      observation: observation && {tone: observation.tone, intensity: observation.intensity, need: observation.need, risk: observation.risk, source: observation.source},
      memories: memories.map(m => ({text: m.text, sim: m.sim})),
      book: book && {title: book.title, upTo: book.upTo, total: book.total, unit: book.unit || '章', located: !!book.located, passages: (book.passages || []).map(p => ({heading: p.heading, text: p.text.slice(0, 36), sim: p.sim}))},
      profile: enabled && !!profile, episode: enabled && !!episode, summary: !!summary,
      recentTurns: Math.min(recent.length, channel === 'text' ? 16 : 8),
      instructionChars: instructions.length + (text ? briefing.length : 0), fixedChars: text ? instructions.length : 0
    }
  }
}
