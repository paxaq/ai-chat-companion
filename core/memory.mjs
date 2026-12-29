// Long-term memory.
//   write path : remember() = extract candidates from a transcript, then consolidate them against what is known
//   read path  : retrieve() = relevance, importance and recency
//   upkeep     : reflect()  = forget weak memories, then rewrite the short portrait of the user
import {object} from './llm.mjs'

export const DAY = 86400000
const KINDS = ['fact', 'preference', 'event', 'feeling']
const MAX_MEMORIES = 300
const MAX_OPEN_FOLLOWUPS = 20
const MAX_EPISODES = 20

const EXTRACT = `你在为 AI 聊天伴侣“听屿”整理长期记忆。阅读对话，只根据“对方”亲口说的内容，提取以后聊天时值得记得的信息。
memories：关于对方的稳定事实、偏好、重要的人和事、近期经历、反复出现的情绪主题。每条一句话，不超过40字，以“对方”开头，写清具体内容；相对时间换算成具体日期。
kind：fact（身份、背景、关系）、preference（喜好、习惯、边界）、event（发生过或将要发生的事）、feeling（持续的情绪或困扰）。
importance：1到5。5 是核心身份或对方明确要求记住的事，3 是有助于聊天的背景，1 是琐碎细节。
followups：对方提到的、之后值得主动关心的未完成的事，例如几天后的面试、正在等的结果。text 写成一句话，days 是从今天起几天后适合问起（0到30）。
不要记录：听屿说的话、寒暄、一次性的闲聊、推测出来的结论；密码、证件号、银行卡号、详细住址、电话等敏感标识；对方明确说不要记的内容。
语音转写可能有错字，拿不准的宁可不记。没有值得记的就返回空数组。`

const CONSOLIDATE = `你在维护一份关于“对方”的长期记忆。下面每个条目是一条新信息 text，以及与它相近的已有记忆 similar。逐条决定：
add：新信息与已有记忆说的不是同一件事，作为新记忆保存。
update：新信息补充、更新或推翻了某条已有记忆。target 填那条记忆的 id，text 写合并后的完整一句话（不超过40字，以“对方”开头；情况变了要体现变化，例如“以前…现在…”）。
skip：已有记忆已经包含这条信息。target 填那条记忆的 id。
add 时 target 留空字符串，text 原样返回。`

const PORTRAIT = `根据下面这些关于“对方”的记忆，写一段不超过120字的画像，供 AI 聊天伴侣在聊天前快速了解对方。只写记忆里有的内容，先写最重要、最稳定的信息，用平实的陈述句，以“对方”开头。`

const extractionSchema = object({
  memories: {type: 'array', items: object({kind: {type: 'string', enum: KINDS}, text: {type: 'string'}, importance: {type: 'integer'}})},
  followups: {type: 'array', items: object({text: {type: 'string'}, days: {type: 'integer'}})}
})
const consolidationSchema = object({
  decisions: {type: 'array', items: object({index: {type: 'integer'}, action: {type: 'string', enum: ['add', 'update', 'skip']}, target: {type: 'string'}, text: {type: 'string'}})}
})

const clamp = (n, low, high) => Math.min(high, Math.max(low, Math.round(Number(n)) || low))
const clean = (text, max = 80) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max)
export const transcript = turns => turns.map(turn => (turn.role === 'user' ? '对方：' : '听屿：') + turn.content).join('\n')

// How firmly a memory is held: importance, fading with disuse, slower the more it has been used.
export function strength(memory, now) {
  if (memory.importance >= 5) return Infinity
  const idleDays = (now - (memory.lastUsedAt || memory.updatedAt)) / DAY
  const halfLife = 14 * memory.importance * (1 + Math.log1p(memory.uses))
  return memory.importance * 0.5 ** (idleDays / halfLife)
}

export function createMemory({store, llm, similarity, now = Date.now}) {
  const data = () => store.data

  async function retrieve(query, {limit = 5, exclude = null} = {}) {
    const {memories, enabled} = data()
    if (!enabled || !memories.length || !query.trim()) return []
    const scores = await similarity.rank(query, memories)
    const t = now()
    const hits = memories
      .map(memory => {
        const sim = scores.get(memory.id) || 0
        const recency = Math.exp(-(t - (memory.lastUsedAt || memory.updatedAt)) / (30 * DAY))
        return {memory, sim, score: sim * 0.7 + memory.importance / 5 * 0.15 + recency * 0.15}
      })
      .filter(hit => hit.sim >= similarity.threshold && !exclude?.has(hit.memory.id))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
    // Being recalled keeps a memory alive.
    for (const {memory} of hits) { memory.uses++; memory.lastUsedAt = t }
    if (hits.length) store.save()
    return hits.map(({memory, sim}) => ({id: memory.id, kind: memory.kind, text: memory.text, updatedAt: memory.updatedAt, sim: Math.round(sim * 100) / 100}))
  }

  // Memories worth having in mind before anything has been said.
  function salient(limit = 6) {
    const {memories, enabled} = data()
    if (!enabled) return []
    const t = now()
    return [...memories].sort((a, b) => strength(b, t) - strength(a, t) || b.updatedAt - a.updatedAt).slice(0, limit)
      .map(memory => ({id: memory.id, kind: memory.kind, text: memory.text, updatedAt: memory.updatedAt}))
  }

  function add(candidate, channel, t) {
    data().memories.push({id: store.id(), kind: candidate.kind, text: candidate.text, importance: candidate.importance, channel, createdAt: t, updatedAt: t, lastUsedAt: 0, uses: 0})
  }

  async function consolidate(candidates, channel) {
    const {memories} = data()
    const t = now()
    const result = {added: 0, updated: 0, skipped: 0}
    const contested = []
    for (const candidate of candidates) {
      const scores = memories.length ? await similarity.rank(candidate.text, memories) : new Map()
      const similar = memories.filter(memory => scores.get(memory.id) >= similarity.sameTopic)
        .sort((a, b) => scores.get(b.id) - scores.get(a.id)).slice(0, 3)
      if (similar.length) contested.push({candidate, similar})
      else { add(candidate, channel, t); result.added++ }
    }
    if (!contested.length) return result
    const {decisions} = await llm.json({
      name: 'consolidation', instructions: CONSOLIDATE, schema: consolidationSchema,
      input: JSON.stringify(contested.map(({candidate, similar}, index) => ({index, text: candidate.text, similar: similar.map(({id, text}) => ({id, text}))})))
    })
    contested.forEach(({candidate, similar}, index) => {
      const decision = decisions.find(d => d.index === index)
      const target = similar.find(memory => memory.id === decision?.target)
      if (!target || decision.action === 'add') { add(candidate, channel, t); result.added++ }
      else if (decision.action === 'update' && clean(decision.text)) {
        // Keep a short trail of what the memory used to say.
        target.history = [...(target.history || []), target.text].slice(-3)
        target.text = clean(decision.text)
        target.importance = Math.max(target.importance, candidate.importance)
        target.updatedAt = t
        result.updated++
      } else { target.uses++; target.lastUsedAt = t; result.skipped++ }
    })
    return result
  }

  async function addFollowups(found, t) {
    const {followups} = data()
    for (const item of found) {
      const text = clean(item.text)
      if (!text) continue
      const open = followups.filter(f => !f.askedAt)
      if (open.length >= MAX_OPEN_FOLLOWUPS) break
      const scores = open.length ? await similarity.rank(text, open) : new Map()
      if (open.some(f => scores.get(f.id) >= similarity.sameTopic)) continue
      followups.push({id: store.id(), text, createdAt: t, dueAt: t + clamp(item.days, 0, 30) * DAY, askedAt: 0})
    }
  }

  // The write path. `turns` is a slice of the conversation not yet processed.
  async function remember(turns, {channel = 'text', context = []} = {}) {
    if (!data().enabled || !turns.some(turn => turn.role === 'user')) return {added: 0, updated: 0, skipped: 0}
    const t = now()
    const found = await llm.json({
      name: 'extraction', instructions: EXTRACT, schema: extractionSchema,
      input: '今天是 ' + new Date(t).toLocaleDateString('zh-CN', {dateStyle: 'full'}) + (channel === 'voice' ? '。以下内容来自语音转写。' : '。') +
        (context.length ? '\n\n【此前的对话，仅供理解，不要从中提取】\n' + transcript(context) : '') +
        '\n\n【需要整理的对话】\n' + transcript(turns)
    })
    // The switch may have been turned off while the model was working.
    if (!data().enabled) return {added: 0, updated: 0, skipped: 0}
    const candidates = found.memories
      .map(m => ({kind: KINDS.includes(m.kind) ? m.kind : 'fact', text: clean(m.text), importance: clamp(m.importance, 1, 5)}))
      .filter(m => m.text).slice(0, 8)
    const result = await consolidate(candidates, channel)
    await addFollowups(found.followups, t)
    await store.save()
    return result
  }

  function forget() {
    const t = now()
    const keep = new Set(data().memories.filter(memory => strength(memory, t) >= 0.5)
      .sort((a, b) => strength(b, t) - strength(a, t)).slice(0, MAX_MEMORIES))
    const dropped = data().memories.length - keep.size
    data().memories = data().memories.filter(memory => keep.has(memory))
    data().followups = data().followups.filter(f => t - (f.askedAt || f.dueAt) < 30 * DAY)
    return dropped
  }

  // Slow upkeep, run between conversations.
  async function reflect() {
    const d = data()
    if (!d.enabled) return
    const dropped = forget()
    const latest = Math.max(0, ...d.memories.map(memory => memory.updatedAt))
    if (!dropped && d.reflectedAt && latest <= d.reflectedAt) return
    d.profile = d.memories.length
      ? clean((await llm.json({name: 'portrait', instructions: PORTRAIT, schema: object({portrait: {type: 'string'}}), input: d.memories.map(m => '- ' + m.text).join('\n')})).portrait, 200)
      : ''
    d.reflectedAt = now()
    await store.save()
  }

  function addEpisode(episode) {
    if (!data().enabled) return
    data().episodes = [...data().episodes, {id: store.id(), ...episode}].slice(-MAX_EPISODES)
    return store.save()
  }

  function remove(id) {
    const d = data()
    d.memories = d.memories.filter(memory => memory.id !== id)
    d.followups = d.followups.filter(f => f.id !== id)
    d.episodes = d.episodes.filter(episode => episode.id !== id)
    // The portrait may still mention what was just deleted; drop it until the next reflect().
    d.profile = ''
    d.reflectedAt = 0
    return store.save()
  }

  return {retrieve, salient, remember, reflect, forget, addEpisode, remove}
}
