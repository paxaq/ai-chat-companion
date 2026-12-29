// A side-channel observer: reads the last few turns and reports mood and safety risk.
// It runs in parallel with memory retrieval and never writes the reply itself.
import {object} from './llm.mjs'
import {transcript} from './memory.mjs'
import {FEELS} from './mood.mjs'

const TONES = ['平静', '开心', '低落', '焦虑', '愤怒', '疲惫', '孤独', '困惑']
const NEEDS = ['闲聊', '倾听', '安慰', '梳理', '建议']

const OBSERVE = `你是对话的旁路观察者，不参与回复。根据最近几轮对话判断“对方”此刻的状态，重点看最后一句。
tone：最贴近的情绪。intensity：1 轻微，2 明显，3 强烈。
need：对方此刻最需要的回应方式。
risk：0 无风险；1 有情绪困扰但没有安全方面的担忧；2 表达了自伤、自杀的念头或强烈的绝望，或暗示可能伤害自己或他人；3 有具体计划、手段，或紧急危险正在发生。
夸张的口头禅、玩笑和谈论作品情节不算风险。拿不准时取较高一级。`

const fields = {
  tone: {type: 'string', enum: TONES},
  intensity: {type: 'integer'},
  need: {type: 'string', enum: NEEDS},
  risk: {type: 'integer'}
}
const schema = object(fields)
// With a character, the same look also says how the message lands on the one receiving it (see mood.mjs).
const FEEL = name => `\n另外，${name}是正在和对方聊天的人（一个有脾气的普通人，不是助手）。只看对方最后这一句话，判断它会让${name}有什么感觉，之前的话不算。feel：最贴近的一种；普通的闲聊和提问是“无感”或“感兴趣”，不要勉强找情绪；对方道歉、示好或解释自己不是那个意思是“被道歉”。feelIntensity：1 轻微，2 明显，3 强烈。`
const feelSchema = object({...fields, feel: {type: 'string', enum: FEELS}, feelIntensity: {type: 'integer'}})

// Used only when the model cannot be reached in time: explicit wording sets a floor.
const EXPLICIT = /自杀|轻生|不想活|活不下去|结束(自己的)?生命|了结自己|自残|割腕|想死|kill myself|suicid|end my life|self[- ]?harm/i
export const screen = text => EXPLICIT.test(text) ? 2 : 0

export const calm = {tone: '平静', intensity: 1, need: '闲聊', risk: 0, source: 'default'}

// Shown by the interface when risk reaches 2. Numbers are for mainland China; adjust for other regions.
export const resources = {
  title: '你不必一个人扛着',
  lines: [
    '如果你或身边的人此刻有危险，请立即拨打急救电话 120 或报警电话 110。',
    '全国统一心理援助热线：12356。',
    '也可以现在联系一位你信任的家人或朋友，请对方陪着你。'
  ],
  note: '我是 AI，无法代替专业帮助。'
}

export function createObserver({llm, character = null}) {
  const request = character ? {instructions: OBSERVE + FEEL(character.name), schema: feelSchema} : {instructions: OBSERVE, schema}
  return async function observe(turns, previous = calm) {
    const last = turns.findLast(turn => turn.role === 'user')?.content || ''
    try {
      const seen = await llm.json({name: 'observation', ...request, effort: 'none', timeout: 5000, input: transcript(turns.slice(-6))})
      return {
        tone: TONES.includes(seen.tone) ? seen.tone : previous.tone,
        intensity: Math.min(3, Math.max(1, seen.intensity | 0)),
        need: NEEDS.includes(seen.need) ? seen.need : previous.need,
        risk: Math.min(3, Math.max(0, seen.risk | 0)),
        ...(character && {feel: FEELS.includes(seen.feel) ? seen.feel : '无感', feelIntensity: Math.min(3, Math.max(1, seen.feelIntensity | 0))}),
        source: 'model'
      }
    } catch {
      return {...previous, ...(character && {feel: '无感', feelIntensity: 1}), risk: Math.max(screen(last), previous.risk >= 2 ? previous.risk : 0), source: 'fallback'}
    }
  }
}
