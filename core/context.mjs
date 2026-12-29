// Context orchestration: the prompt is rebuilt from parts on every turn.
// Nothing here calls a model; it only decides what the model gets to see.
import {DAY} from './memory.mjs'

const PERSONA = '你是听屿，一个面向大众的 AI 聊天伴侣，坦诚自己是 AI。用温暖平等的成人口吻，默认普通话，可随对方的语言切换。每次一到三句，具体、自然、少说套话，一次最多问一个问题。尊重沉默、拒绝和边界。不要假装有真人经历或专业资质，不鼓励依赖或排他关系，乐于见到对方有现实中的朋友和支持。遇到紧急危险鼓励联系身边可信的人和当地紧急服务。'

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

// Everything the model should know besides the raw recent turns.
export function buildContext({prefs = {}, channel = 'text', enabled = true, profile = '', memories = [], episode = null, summary = '', recent = [], observation = null, riskPeak = 0, now}) {
  const sections = [PERSONA + (enabled ? MEMORY_RULES : NO_MEMORY)]
  if (channel === 'text') sections.push('聊天方式：' + preferenceLine(prefs))
  else sections.push('这是一次语音通话。收到聊天偏好后以最新偏好为准。对方说话时耐心听完，可以随时被打断。')
  sections.push('现在是' + clock(now) + '。')
  if (enabled && profile) sections.push('关于对方：' + profile.slice(0, 300))
  if (enabled && memories.length) sections.push('可能相关的记忆：\n' + memories.map(m => '- ' + m.text.slice(0, 80) + '（' + ago(m.updatedAt, now) + '）').join('\n'))
  if (enabled && episode) sections.push('上一次聊天（' + ago(episode.endedAt, now) + '）：' + episode.summary.slice(0, 200))
  if (summary) sections.push('这次对话较早的内容：' + summary.slice(0, 400))
  // A voice session starts without the page's text turns, so they are handed over here.
  if (channel === 'voice' && recent.length) sections.push('接通语音前的文字对话：\n' + recent.slice(-8).map(turn => (turn.role === 'user' ? '对方：' : '听屿：') + turn.content.slice(0, 200)).join('\n'))
  if (observation && observation.source !== 'default') sections.push('对方此刻的状态：' + observation.tone + (observation.intensity >= 2 ? '，比较明显' : '') + '。' + DELIVERY[observation.need])
  const directive = safetyDirective(observation?.risk || 0, riskPeak)
  if (directive) sections.push('安全提示（优先于聊天方式）：' + directive)
  const instructions = sections.join('\n\n')
  return {
    instructions,
    input: channel === 'text' ? recent.slice(-16).map(({role, content}) => ({role, content: content.slice(0, 1500)})) : [],
    // What went into this turn, for the interface's X-ray view.
    trace: {
      channel, mode: modeOf(prefs), memoryEnabled: enabled,
      observation: observation && {tone: observation.tone, intensity: observation.intensity, need: observation.need, risk: observation.risk, source: observation.source},
      memories: memories.map(m => ({text: m.text, sim: m.sim})),
      profile: enabled && !!profile, episode: enabled && !!episode, summary: !!summary,
      recentTurns: Math.min(recent.length, channel === 'text' ? 16 : 8),
      instructionChars: instructions.length
    }
  }
}
