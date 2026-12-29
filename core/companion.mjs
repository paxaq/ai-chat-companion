// The orchestrator. One conversation lives in RAM and is shared by text and voice.
//   fast path (every turn) : observe + retrieve in parallel -> build context -> reply
//   slow path (background) : rolling summary, memory writes, episode summary, reflection
import {buildContext, safetyDirective, ago} from './context.mjs'
import {createObserver, calm, resources} from './observer.mjs'
import {object} from './llm.mjs'
import {DAY, transcript} from './memory.mjs'

const KEEP_RAW = 10        // recent turns always sent verbatim
const SUMMARIZE_EVERY = 6  // older turns are folded into the summary in batches of this size
const REMEMBER_EVERY = 4   // user turns between incremental memory writes
const BREAK_AFTER = 60 * 60000

const SUMMARIZE = '把对话压缩成不超过150字的摘要，保留对方提到的事实、情绪和还没说完的话题，供后续对话参考。如果有已有摘要，把新增内容合并进去。'
const EPISODE = '用一两句话（不超过80字）概括这次对话聊了什么、对方心情如何，以“对方”开头。'
const OPENER = '你是 AI 聊天伴侣“听屿”。对方刚打开页面，写一句开场白，不超过40字，像老朋友一样自然。如果有“想关心的事”，就问起其中最重要的一件；否则轻轻接上“上次聊天”的话题。不要罗列，不要说“根据记录”，不要自我介绍。'
const CRISIS_FALLBACK = '我在这里。刚才我没能好好回应你，但你说的话我很在意。如果你现在有危险，请先联系身边的人，或者拨打下面的电话。'
const FILTERED_FALLBACK = '这句话我没办法直接回应，可能是触发了平台的内容限制。你可以换个说法再讲讲，我还在。'
const filtered = err => err.code === 'content_filter'

const isUser = turn => turn.role === 'user'
const textSchema = key => object({[key]: {type: 'string'}})

export function createCompanion({store, llm, memory, now = Date.now}) {
  const observe = createObserver({llm})
  let conv = fresh()
  let jobs = Promise.resolve()

  // Background work runs one job at a time, so writes to the store never interleave.
  function background(job) {
    jobs = jobs.then(job).catch(err => console.warn('background', err.message))
    return jobs
  }

  function fresh() {
    return {startedAt: now(), turns: [], summary: '', summarizedUpTo: 0, rememberedUpTo: 0, observation: calm, riskPeak: 0, openerFollowups: [], breakSuggested: false, voice: null}
  }

  const status = () => ({enabled: store.data.enabled, count: store.data.memories.length})
  const safetyFor = c => c.observation.risk >= 2 ? {level: c.observation.risk, ...resources} : null
  const query = c => c.turns.filter(isUser).slice(-2).map(turn => turn.content).join('\n').slice(-400)
  const recall = (c, options) => memory.retrieve(query(c), options).catch(() => [])

  function note(c, observation) {
    c.observation = observation
    c.riskPeak = Math.max(c.riskPeak, observation.risk)
  }

  // A follow-up counts as asked once the user has answered the opener that raised it.
  function settleOpener(c) {
    if (!c.openerFollowups.length) return
    for (const f of store.data.followups) if (c.openerFollowups.includes(f.id)) f.askedAt = now()
    c.openerFollowups = []
    store.save()
  }

  function assemble(c, prefs, memories, channel) {
    const d = store.data
    return buildContext({
      prefs, channel, memories, enabled: d.enabled, profile: d.profile, episode: d.episodes.at(-1) || null,
      summary: c.summary, recent: c.turns.slice(c.summarizedUpTo), observation: c.observation, riskPeak: c.riskPeak, now: now()
    })
  }

  // ---- slow path -------------------------------------------------------------------------------

  async function summarize(c) {
    const end = c.turns.length - KEEP_RAW
    if (end <= c.summarizedUpTo) return
    try {
      const {summary} = await llm.json({
        name: 'summary', instructions: SUMMARIZE, schema: textSchema('summary'),
        input: (c.summary ? '已有摘要：' + c.summary + '\n\n' : '') + '新增对话：\n' + transcript(c.turns.slice(c.summarizedUpTo, end))
      })
      c.summary = summary.trim().slice(0, 400)
    } catch (err) {
      // What the platform refuses to read cannot be summarised; retrying would fail the same way.
      if (!filtered(err)) throw err
    }
    c.summarizedUpTo = end
  }

  async function rememberNew(c) {
    const start = c.rememberedUpTo, end = c.turns.length
    const unseen = c.turns.slice(start, end)
    if (!unseen.some(isUser)) return
    try {
      await memory.remember(unseen, {
        channel: unseen.some(turn => turn.channel === 'voice') ? 'voice' : 'text',
        context: c.turns.slice(Math.max(0, start - 4), start)
      })
    } catch (err) {
      if (!filtered(err)) throw err
    }
    c.rememberedUpTo = end
  }

  function housekeeping(c) {
    if (c.turns.length - c.summarizedUpTo >= KEEP_RAW + SUMMARIZE_EVERY) background(() => summarize(c))
    if (c.turns.slice(c.rememberedUpTo).filter(isUser).length >= REMEMBER_EVERY) background(() => rememberNew(c))
  }

  // Runs once a conversation is over: last memory write, an episode summary, then reflection.
  async function finalize(c) {
    if (!store.data.enabled) return
    const step = job => job().catch(err => console.warn('finalize', err.message))
    await step(() => rememberNew(c))
    if (c.turns.filter(isUser).length >= 2) await step(async () => {
      const {summary} = await llm.json({name: 'episode', instructions: EPISODE, schema: textSchema('summary'), input: (c.summary ? '较早的内容：' + c.summary + '\n\n' : '') + transcript(c.turns.slice(c.summarizedUpTo))})
      await memory.addEpisode({startedAt: c.startedAt, endedAt: c.turns.at(-1).at, summary: summary.trim().slice(0, 160)})
    })
    await step(() => memory.reflect())
  }

  function finish() {
    const previous = conv
    conv = fresh()
    flushVoice(previous)
    if (previous.turns.some(isUser)) background(() => finalize(previous))
  }

  // ---- proactivity -----------------------------------------------------------------------------

  async function makeOpener(prefs) {
    const d = store.data
    const none = {text: '', followups: []}
    if (!d.enabled) return none
    const t = now()
    const due = d.followups.filter(f => !f.askedAt && f.dueAt <= t + DAY / 2).slice(0, 2)
    const last = d.episodes.at(-1)
    if (!due.length && !(last && t - last.endedAt >= DAY)) return none
    const facts = [
      '现在是' + new Date(t).toLocaleString('zh-CN', {dateStyle: 'full', timeStyle: 'short'}),
      prefs?.name && '对方昵称：' + prefs.name,
      d.profile && '关于对方：' + d.profile,
      due.length && '想关心的事：\n' + due.map(f => '- ' + f.text + '（' + ago(f.createdAt, t) + '提到）').join('\n'),
      last && '上次聊天（' + ago(last.endedAt, t) + '）：' + last.summary
    ].filter(Boolean).join('\n')
    try {
      const {opener} = await llm.json({name: 'opener', instructions: OPENER, schema: textSchema('opener'), effort: 'none', timeout: 8000, input: facts})
      return {text: opener.trim().slice(0, 80), followups: due.map(f => f.id)}
    } catch {
      return none
    }
  }

  // ---- voice -----------------------------------------------------------------------------------

  const wordy = text => /[\p{L}\p{N}]{2}/u.test(text)

  // Speech is full duplex, so transcripts interleave: the last syllable of a question often arrives
  // after the answer has begun. Such scraps are stitched back onto the turn they belong to.
  function flushVoice(c) {
    const v = c.voice
    const content = v?.text.trim().slice(0, 1500)
    if (!content) return null
    v.text = ''
    v.recalledAt = 0
    const last = c.turns.at(-1), before = c.turns.at(-2)
    const sameSpeaker = turn => turn?.channel === 'voice' && turn.role === v.role
    const home = sameSpeaker(last) ? last : !wordy(content) && sameSpeaker(before) ? before : null
    if (home) {
      home.content = (home.content + content).slice(0, 1500)
      return null
    }
    const turn = {role: v.role, content, channel: 'voice', at: now()}
    c.turns.push(turn)
    return turn
  }

  // Memories the live model has not been given yet, as silent context.
  async function voiceRecall(c, said) {
    const v = c.voice
    const memories = await memory.retrieve(said, {limit: 3, exclude: v.sent}).catch(() => [])
    if (!memories.length || c.voice !== v) return ''
    for (const m of memories) v.sent.add(m.id)
    return '你记得的关于对方的事（以前聊过的，不是对方刚说的），自然地用上，不要逐条复述：\n' + memories.map(m => '- ' + m.text + '（' + ago(m.updatedAt, now()) + '）').join('\n')
  }

  async function voiceUserTurn(c, turn) {
    settleOpener(c)
    if (!wordy(turn.content)) return null
    const v = c.voice
    const [observation, thinking] = await Promise.all([observe(c.turns, c.observation), voiceRecall(c, query(c))])
    note(c, observation)
    const out = {thinking, directive: '', safety: null}
    if (observation.risk >= 2 && observation.risk > v.riskSent) {
      v.riskSent = observation.risk
      out.directive = '安全提示（优先于聊天偏好）：' + safetyDirective(observation.risk)
      out.safety = safetyFor(c)
    }
    housekeeping(c)
    return out
  }

  return {
    status,
    idle: () => jobs,

    // A page load or "new conversation": close the old conversation, maybe greet with something worth asking about.
    async open(prefs = {}) {
      finish()
      const c = conv
      const opener = await makeOpener(prefs)
      // The user may have started talking, or left, while the opener was being written.
      if (!opener.text || c !== conv || c.turns.length) return {opener: '', memory: status()}
      c.turns.push({role: 'assistant', content: opener.text, channel: 'text', at: now()})
      c.openerFollowups = opener.followups
      return {opener: opener.text, memory: status()}
    },
    close: finish,

    // One text turn.
    async reply(message, prefs = {}, {signal} = {}) {
      const c = conv, t0 = now()
      const turn = {role: 'user', content: message, channel: 'text', at: t0}
      c.turns.push(turn)
      settleOpener(c)
      const [observation, memories] = await Promise.all([observe(c.turns, c.observation), recall(c)])
      note(c, observation)
      const t1 = now()
      const context = assemble(c, prefs, memories, 'text')
      let answer, blocked = false
      try {
        answer = await llm.text({instructions: context.instructions, input: context.input, signal})
      } catch (err) {
        blocked = filtered(err)
        if (signal?.aborted || !(blocked || observation.risk >= 2)) {
          if (c.turns.at(-1) === turn) c.turns.pop()
          throw err
        }
        // Someone in distress must not be met with a bare error. A filtered message from a troubled
        // user is treated as a possible crisis, since the filter does not say what it objected to.
        if (blocked && observation.risk === 1) note(c, {...observation, risk: 2})
        answer = c.observation.risk >= 2 ? CRISIS_FALLBACK : FILTERED_FALLBACK
      }
      c.turns.push({role: 'assistant', content: answer, channel: 'text', at: now()})
      housekeeping(c)
      const suggestBreak = !c.breakSuggested && now() - c.startedAt >= BREAK_AFTER
      if (suggestBreak) c.breakSuggested = true
      return {answer, safety: safetyFor(c), suggestBreak, trace: {...context.trace, blocked, ms: {prepare: t1 - t0, reply: now() - t1}}}
    },

    // A voice call begins: hand the live model the same context a text turn would get.
    async voiceStart() {
      const c = conv
      c.voice = {role: '', text: '', recalledAt: 0, sent: new Set(), riskSent: 0}
      const memories = [...(c.turns.some(isUser) ? await recall(c, {limit: 4}) : []), ...memory.salient(6)]
        .filter((m, i, all) => all.findIndex(other => other.id === m.id) === i).slice(0, 8)
      for (const m of memories) c.voice.sent.add(m.id)
      return assemble(c, {}, memories, 'voice').instructions
    },
    // Transcript fragments arrive per role. Returns null, or a promise of {thinking, directive, safety}
    // to pass on to the live session.
    //   while the user is still speaking : memory is looked up every few characters, so that it lands
    //                                      before the model starts to answer
    //   once the assistant starts speaking: the finished user turn goes to the observer
    voiceDelta(role, delta) {
      const c = conv, v = c.voice
      if (!v || !delta) return null
      const done = v.role !== role ? flushVoice(c) : null
      v.role = role
      v.text += delta
      if (done?.role === 'user') return voiceUserTurn(c, done)
      if (role !== 'user' || v.text.length - v.recalledAt < 6) return null
      v.recalledAt = v.text.length
      return voiceRecall(c, v.text).then(thinking => ({thinking, directive: '', safety: null}))
    },
    // The live model asked its client for help: answer with what memory has on the current topic.
    async voiceLookup() {
      const c = conv
      const said = (c.voice?.role === 'user' ? c.voice.text : '') + '\n' + query(c)
      const memories = await memory.retrieve(said, {limit: 5}).catch(() => [])
      return memories.length
        ? '我记得：' + memories.map(m => m.text + '（' + ago(m.updatedAt, now()) + '）').join('；')
        : '这个我查不到，也不记得相关的内容。'
    },
    voiceEnd() {
      const c = conv
      if (!c.voice) return
      flushVoice(c)
      c.voice = null
      housekeeping(c)
    },

    // ---- the user's view of memory -------------------------------------------------------------
    list() {
      const d = store.data
      return {
        enabled: d.enabled, profile: d.profile,
        memories: [...d.memories].sort((a, b) => b.updatedAt - a.updatedAt).map(({id, kind, text, importance, updatedAt}) => ({id, kind, text, importance, updatedAt})),
        followups: d.followups.filter(f => !f.askedAt).map(({id, text, dueAt}) => ({id, text, dueAt})),
        episodes: [...d.episodes].reverse().map(({id, summary, endedAt}) => ({id, summary, endedAt}))
      }
    },
    // These wait for any write in flight, so a deletion cannot be undone by a job that started earlier.
    remove: id => background(() => memory.remove(id)),
    wipe: () => background(async () => {
      await store.wipe()
      conv.rememberedUpTo = conv.turns.length
    }),
    setEnabled: enabled => background(() => {
      store.data.enabled = !!enabled
      if (enabled) conv.rememberedUpTo = conv.turns.length
      return store.save()
    })
  }
}
