// The orchestrator. One conversation lives in RAM and is shared by text and voice.
//   fast path (every turn) : observe + retrieve in parallel -> build context -> reply
//   slow path (background) : rolling summary, memory writes, episode summary, reflection
import {buildContext, safetyDirective, ago, bookRules, bookPassages} from './context.mjs'
import {createObserver, calm, resources} from './observer.mjs'
import {object} from './llm.mjs'
import {DAY, transcript} from './memory.mjs'
import {STYLES, cleanPersona} from './persona.mjs'
import {current as moodNow, react, describe} from './mood.mjs'
import {plan as planReply, planLine, bubbles, timing} from './delivery.mjs'

const KEEP_RAW = 10        // recent turns always sent verbatim
const SUMMARIZE_EVERY = 6  // older turns are folded into the summary in batches of this size
const REMEMBER_EVERY = 4   // user turns between incremental memory writes
const BREAK_AFTER = 60 * 60000

const SUMMARIZE = '把对话压缩成不超过150字的摘要，保留对方提到的事实、情绪和还没说完的话题，供后续对话参考。如果有已有摘要，把新增内容合并进去。'
const EPISODE = '用一两句话（不超过80字）概括这次对话聊了什么、对方心情如何，以“对方”开头。'
// As a person: asked to look something up, not searching on every factual question.
const ASKED_TO_SEARCH = /查一下|查查|查一查|帮我查|搜一下|搜搜|帮我搜|上网看看|google|look (it )?up|search/i
const OPENER_HUMAN = '你想起这个人，主动给对方发一条消息，不超过30字，口语，像平时发微信。有“想关心的事”就问起其中最重要的一件，否则随口接上“上次聊天”的话题。不要自我介绍，不要客套。'
const OPENER = '对方刚打开页面，写一句开场白，不超过40字，像老朋友一样自然。如果有“想关心的事”，就问起其中最重要的一件；否则轻轻接上“上次聊天”的话题。不要罗列，不要说“根据记录”，不要自我介绍。'
const BACKEND = '你是一个语音聊天伴侣的后台，替它查资料和多想一步。下面是通话最近的几句，请针对对方最后的请求给出结果，由语音伴侣转述给对方。用两三句口语化的中文，只说事实和结论，不要 Markdown、链接和列表。如果对方问的是以前聊过的事，根据“记忆”回答，记忆里没有就直说不记得。'
const BACKEND_SEARCH = '需要最新信息时联网搜索，搜索词里不要出现对方的姓名、昵称或记忆中的个人信息。'
const BACKEND_OFFLINE = '你现在不能联网。需要最新信息才能回答的，就直说查不到。'
const SEARCH_LIMITED = '联网查询暂时用不了。需要最新信息才能回答的，就直说现在查不到，不要编造，可以请对方过一分钟再问。'
// Finding the page: the text model knows a well-known book far better than a vector index does, and the
// outline tells it what each chapter holds. It names the chapters; the index then finds the passages.
const LOCATE = '上面是一本书的脉络，对方正在和 AI 伴侣共读这本书。看下面最近的对话，判断对方最后一句话是不是在聊这本书里的内容。如果是：chapters 给出最相关的章回序号（阿拉伯数字，例如第四十三回就是43；最多3个，最相关的放前面，只能选脉络里列出的）；keywords 给出两到五个很可能出现在那几回原文里的词，用书里的写法（人物在书中的称呼、地名、物件、原话里的字眼）。如果不是在聊书里的内容，两项都留空。'
const locateSchema = object({chapters: {type: 'array', items: {type: 'integer'}}, keywords: {type: 'array', items: {type: 'string'}}})
const CRISIS_FALLBACK = '我在这里。刚才我没能好好回应你，但你说的话我很在意。如果你现在有危险，请先联系身边的人，或者拨打下面的电话。'
const FILTERED_FALLBACK = '这句话我没办法直接回应，可能是触发了平台的内容限制。你可以换个说法再讲讲，我还在。'
const filtered = err => err.code === 'content_filter'

const isUser = turn => turn.role === 'user'
const textSchema = key => object({[key]: {type: 'string'}})

// With a `character` the companion talks as that person (see character.mjs, mood.mjs, delivery.mjs).
export function createCompanion({store, llm, memory, library = null, character = null, random = Math.random, now = Date.now}) {
  const observe = createObserver({llm, character})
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
  const persona = () => character ? {name: character.name, style: 'direct', custom: '', voice: character.voice} : cleanPersona(store.data.persona)
  // The character's state at this moment; how they feel about this person is kept with what is remembered of them.
  const feeling = () => moodNow(store.data.mood, character.name, now(), character.days)

  // A web search can use more tokens than the deployment allows per minute. The answer then goes
  // ahead without it, and says so, rather than failing. `request(search)` builds {instructions, input}.
  async function ask(request, search, options) {
    try {
      return {...await llm.text({...request(search), search, ...options}), limited: false}
    } catch (err) {
      if (!search || err.code !== 'rate_limit_exceeded') throw err
      return {...await llm.text({...request(false), search: false, ...options}), limited: true}
    }
  }
  // The book being read, if it is still in the library: {id, title, unit, total, upTo}.
  async function reading() {
    const r = store.data.reading
    const info = library && r && await library.meta(r.book)
    if (!info) return null
    const total = info.chapters.length
    return {id: info.id, title: info.title, unit: info.unit, total, upTo: Math.min(Math.max(Math.trunc(r.upTo) || total, 1), total)}
  }
  async function locate(book, outline, turns) {
    const {chapters, keywords} = await llm.json({name: 'locate', instructions: outline + '\n\n' + LOCATE, schema: locateSchema, effort: 'none', timeout: 3500, input: transcript(turns.slice(-4))})
    return {
      chapters: [...new Set(chapters)].filter(n => Number.isInteger(n) && n >= 1 && n <= book.upTo).slice(0, 3),
      keywords: keywords.map(word => String(word).trim().slice(0, 12)).filter(Boolean).slice(0, 5)
    }
  }
  // The same, with the outline and the passages for what is being talked about. `located` tells how the
  // passages were found: by the model placing the question, or (when that failed) by the index alone.
  async function bookFor(turns, text) {
    // A person who has read a book talks about it from memory, not from an index.
    const r = character ? null : await reading().catch(() => null)
    if (!r) return null
    const outline = await library.map(r.id, r.upTo).catch(() => '')
    const place = outline && turns.some(isUser) ? await locate(r, outline, turns).catch(() => null) : null
    const passages = place && !place.chapters.length ? [] : await library.search(r.id, text, {upTo: r.upTo, limit: 6, ...(place || {})}).catch(() => [])
    return {...r, map: outline, passages, located: !!place}
  }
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

  function assemble(c, prefs, memories, channel, search = false, book = null, extra = '', inner = {}) {
    const d = store.data
    return buildContext({
      prefs, channel, memories, search, book, extra, character, ...inner, persona: persona(), enabled: d.enabled, profile: d.profile, episode: d.episodes.at(-1) || null,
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
      const {name, style} = persona()
      const instructions = character ? '你是' + name + '。' + character.profile.slice(0, 600) + '\n\n' + OPENER_HUMAN : '你是 AI 聊天伴侣“' + name + '”。' + STYLES[style].text + OPENER
      const {opener} = await llm.json({name: 'opener', instructions, schema: textSchema('opener'), effort: 'none', timeout: 8000, input: facts})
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
      if (!opener.text || c !== conv || c.turns.length) return {opener: '', name: persona().name, human: !!character, memory: status()}
      c.turns.push({role: 'assistant', content: opener.text, channel: 'text', at: now()})
      c.openerFollowups = opener.followups
      return {opener: opener.text, name: persona().name, human: !!character, memory: status()}
    },
    close: finish,

    // One text turn.
    async reply(message, prefs = {}, {signal} = {}) {
      const c = conv, t0 = now()
      const turn = {role: 'user', content: message, channel: 'text', at: t0}
      c.turns.push(turn)
      settleOpener(c)
      const [observation, memories, book] = await Promise.all([observe(c.turns, c.observation), recall(c), bookFor(c.turns, query(c))])
      note(c, observation)
      const t1 = now()
      // No web searches on what may be a crisis: the reply should stay with the person.
      const search = prefs.search !== false && observation.risk < 2 && (!character || ASKED_TO_SEARCH.test(message))
      // As a person: what was said lands on the mood, and chance and mood decide how much gets said.
      let state = null, shape = null, inner = {}
      if (character) {
        state = feeling()
        if (observation.risk < 2) {
          state = react(state, observation.feel, observation.feelIntensity, random)
          shape = planReply({state, observation, message, random})
          inner = {mood: describe(state), plan: planLine(shape)}
        }
        store.data.mood = {valence: state.valence, energy: state.energy, warmth: state.warmth, at: state.at}
        store.save()
      }
      const write = async book => {
        const context = assemble(c, prefs, memories, 'text', search, book, '', inner)
        const offline = () => {
          const {instructions, input} = assemble(c, prefs, memories, 'text', false, book, SEARCH_LIMITED, inner)
          return {instructions, input}
        }
        return {context, reply: await ask(on => on ? {instructions: context.instructions, input: context.input} : offline(), search, {signal})}
      }
      let context = assemble(c, prefs, memories, 'text', search, book, '', inner)
      let answer, blocked = false, searched = false, limited = false, withoutPassages = false, tokens = null
      try {
        let out
        try {
          out = await write(book)
        } catch (err) {
          // The platform reads the whole prompt, and a page of a novel (a battle, an execution) can be
          // what it refuses. The reply is then written from the outline alone.
          if (!filtered(err) || !book?.passages.length) throw err
          withoutPassages = true
          out = await write({...book, passages: []})
        }
        context = out.context
        answer = out.reply.text
        searched = out.reply.searched
        limited = out.reply.limited
        tokens = out.reply.tokens || null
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
      // As a person the reply arrives as separate messages, each after the time it would take to type.
      let messages = null
      if (character && shape && !blocked) {
        const list = bubbles(answer)
        if (list.length) {
          answer = list.join('\n')
          messages = timing(list, {elapsed: now() - t1, state, random})
        }
      }
      c.turns.push({role: 'assistant', content: answer, channel: 'text', at: now()})
      housekeeping(c)
      const suggestBreak = !character && !c.breakSuggested && now() - c.startedAt >= BREAK_AFTER
      if (suggestBreak) c.breakSuggested = true
      const felt = state && {valence: state.valence, energy: state.energy, warmth: state.warmth, note: state.note, feel: state.feel || '无感', plan: shape}
      return {answer, messages, safety: safetyFor(c), suggestBreak, trace: {...context.trace, mood: felt, blocked, searched, limited, withoutPassages, tokens, ms: {prepare: t1 - t0, reply: now() - t1}}}
    },

    // A voice call begins: hand the live model the same context a text turn would get.
    async voiceStart() {
      const c = conv
      c.voice = {role: '', text: '', recalledAt: 0, sent: new Set(), riskSent: 0}
      const memories = [...(c.turns.some(isUser) ? await recall(c, {limit: 4}) : []), ...memory.salient(6)]
        .filter((m, i, all) => all.findIndex(other => other.id === m.id) === i).slice(0, 8)
      for (const m of memories) c.voice.sent.add(m.id)
      const book = character ? null : await reading().catch(() => null)
      return assemble(c, {}, memories, 'voice', false, book, '', character ? {mood: describe(feeling())} : {}).instructions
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
    // The live model handed a request to its backend. The event carries no task text, so the request
    // is read off the transcript; the text model answers with memory and, if allowed, the web.
    // Resolves to a short plain-text result for the live model to say.
    async voiceDelegate({search = true} = {}) {
      const c = conv, d = store.data
      const saying = c.voice?.role === 'user' ? c.voice.text.trim() : ''
      const turns = [...c.turns.slice(-8), ...(saying ? [{role: 'user', content: saying}] : [])]
      if (!turns.some(isUser)) return '我没听清要查什么，可以再说一遍吗？'
      const memories = await memory.retrieve(saying + '\n' + query(c), {limit: 5}).catch(() => [])
      const online = search && c.observation.risk < 2
      const book = await bookFor(turns, saying + '\n' + query(c))
      // As in a text turn: what never changes is the instructions, what does comes after the conversation.
      const instructions = [BACKEND, book && bookRules(book) + (book.map ? '\n\n' + book.map : '')].filter(Boolean).join('\n\n')
      const briefing = on => [
        on ? BACKEND_SEARCH : BACKEND_OFFLINE,
        '现在是' + new Date(now()).toLocaleString('zh-CN', {dateStyle: 'full', timeStyle: 'short'}) + '。',
        d.enabled && d.profile && '关于对方：' + d.profile,
        d.enabled && memories.length && '记忆：\n' + memories.map(m => '- ' + m.text + '（' + ago(m.updatedAt, now()) + '）').join('\n'),
        book?.passages.length && bookPassages(book)
      ].filter(Boolean).join('\n\n')
      try {
        const reply = await ask(on => ({instructions, input: [{role: 'user', content: transcript(turns)}, {role: 'developer', content: briefing(on)}]}), online, {timeout: 25000})
        // Spoken, so links and markup are dropped. The live session takes at most 500 tokens per append.
        return reply.text.replace(/[（(]?\s*\[[^\]]*\]\([^)]*\)\s*[)）]?/g, '').replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300)
      } catch {
        return '这个我暂时查不到。'
      }
    },
    voiceEnd() {
      const c = conv
      if (!c.voice) return
      flushVoice(c)
      c.voice = null
      housekeeping(c)
    },

    // ---- reading a book together --------------------------------------------------------------
    async books() {
      return {books: library ? await library.list() : [], reading: await reading().catch(() => null)}
    },
    // {book, upTo}: which book, and the last chapter read (omit for the whole book). No book: stop reading.
    setReading: input => background(async () => {
      const info = library && input?.book ? await library.meta(input.book) : null
      store.data.reading = info ? {book: info.id, upTo: Math.min(Math.max(Math.trunc(input.upTo) || info.chapters.length, 1), info.chapters.length)} : null
      return store.save()
    }),

    // ---- persona --------------------------------------------------------------------------------
    persona,
    setPersona: input => background(() => {
      store.data.persona = cleanPersona(input)
      return store.save()
    }),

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
