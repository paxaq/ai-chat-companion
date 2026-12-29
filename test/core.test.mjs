// Unit tests for the companion core. The model is replaced by a scripted fake; nothing here touches the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createStore} from '../core/store.mjs'
import {createSimilarity} from '../core/similarity.mjs'
import {createMemory, strength, DAY} from '../core/memory.mjs'
import {createObserver, screen, calm} from '../core/observer.mjs'
import {buildContext, ago, cleanName, preferenceLine} from '../core/context.mjs'
import {createCompanion} from '../core/companion.mjs'
import {createLLM} from '../core/llm.mjs'

const T0 = Date.UTC(2026, 11, 28, 12)

// A fake model: structured calls are answered by name, replies by a function. Every call is recorded.
function fakeLLM(script = {}) {
  const calls = []
  return {
    calls,
    async text(request) {
      calls.push({name: 'reply', ...request})
      if (script.reply instanceof Error) throw script.reply
      return typeof script.reply === 'function' ? script.reply(request) : script.reply ?? '嗯，我在听。'
    },
    async json(request) {
      calls.push(request)
      const answer = script[request.name]
      if (answer instanceof Error) throw answer
      if (answer === undefined) throw new Error('unscripted ' + request.name)
      return typeof answer === 'function' ? answer(request) : answer
    },
    embed: null
  }
}
const observation = (risk = 0, tone = '平静', need = '闲聊') => ({tone, intensity: 1, need, risk})

async function setup(script = {}, {file = null} = {}) {
  let t = T0
  const clock = {now: () => t, advance: ms => { t += ms }}
  const llm = fakeLLM(script)
  const store = await createStore(file)
  const memory = createMemory({store, llm, similarity: createSimilarity(), now: clock.now})
  const companion = createCompanion({store, llm, memory, now: clock.now})
  return {clock, llm, store, memory, companion}
}
const seed = (store, text, extra = {}) => {
  const item = {id: store.id(), kind: 'fact', text, importance: 3, channel: 'text', createdAt: T0, updatedAt: T0, lastUsedAt: 0, uses: 0, ...extra}
  store.data.memories.push(item)
  return item
}

test('store: round-trips through a private file and keeps the switch on wipe', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'companion-')), 'nested', 'memory.json')
  const store = await createStore(file)
  store.data.enabled = false
  seed(store, '对方养了一只猫')
  await store.save()
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const again = await createStore(file)
  assert.equal(again.data.memories[0].text, '对方养了一只猫')
  await again.wipe()
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).memories, [])
  assert.equal(again.data.enabled, false)
})

test('store: refuses to start from a corrupt file instead of overwriting it', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'companion-')), 'memory.json')
  await writeFile(file, '{broken')
  await assert.rejects(createStore(file), /无法读取记忆文件/)
  assert.equal(await readFile(file, 'utf8'), '{broken')
})

test('similarity: finds the Chinese memory a message is about, and nothing for small talk', async () => {
  const items = ['对方养了一只叫团子的橘猫', '对方12月31日有一场产品经理面试', '对方喜欢周末去爬山', '对方的妈妈上个月做了膝盖手术'].map((text, i) => ({id: 'm' + i, text}))
  const sim = createSimilarity()
  const best = async query => {
    const scores = await sim.rank(query, items)
    const [id, score] = [...scores].sort((a, b) => b[1] - a[1])[0]
    return score >= sim.threshold ? id : null
  }
  assert.equal(await best('我的猫今天又拆家了'), 'm0')
  assert.equal(await best('面试感觉搞砸了'), 'm1')
  assert.equal(await best('周末想去爬个山'), 'm2')
  assert.equal(await best('我妈恢复得还行'), 'm3')
  assert.equal(await best('哈哈哈哈'), null)
  assert.equal(await best('今天天气不错'), null)
})

test('similarity: with embeddings, vectors are cached per text and reused', async () => {
  const batches = []
  const embed = async texts => { batches.push(texts.length); return texts.map(text => text.includes('猫') ? [1, 0] : [0, 1]) }
  const sim = createSimilarity({embed})
  const items = [{id: 'a', text: '对方养猫'}, {id: 'b', text: '对方爬山'}]
  const first = await sim.rank('我的猫', items)
  assert.equal(first.get('a'), 1)
  assert.equal(first.get('b'), 0)
  await sim.rank('我的猫', items)
  assert.deepEqual(batches, [3, 1])
  items[1].text = '对方养了猫'
  assert.equal((await sim.rank('我的猫', items)).get('b'), 1)
})

test('memory: retrieval prefers relevant memories, marks them used, honours exclude and the switch', async () => {
  const {store, memory} = await setup()
  const cat = seed(store, '对方养了一只叫团子的橘猫')
  seed(store, '对方喜欢周末去爬山')
  const hits = await memory.retrieve('我的猫今天又拆家了')
  assert.deepEqual(hits.map(h => h.id), [cat.id])
  assert.equal(cat.uses, 1)
  assert.equal(cat.lastUsedAt, T0)
  assert.deepEqual(await memory.retrieve('我的猫今天又拆家了', {exclude: new Set([cat.id])}), [])
  store.data.enabled = false
  assert.deepEqual(await memory.retrieve('我的猫今天又拆家了'), [])
})

test('memory: the write path adds new facts, merges changed ones and skips known ones', async () => {
  const {store, memory, llm} = await setup({
    extraction: {
      memories: [
        {kind: 'preference', text: '对方现在不喜欢爬山了，改成游泳', importance: 3},
        {kind: 'fact', text: '对方养了一只叫团子的橘猫', importance: 9},
        {kind: 'event', text: '对方下周要搬家到杭州', importance: 4}
      ],
      followups: [{text: '对方下周搬家，问问顺不顺利', days: 7}, {text: '', days: 1}]
    },
    consolidation: request => {
      const items = JSON.parse(request.input)
      return {decisions: items.map(item => item.text.includes('爬山')
        ? {index: item.index, action: 'update', target: item.similar[0].id, text: '对方以前喜欢爬山，现在改成游泳'}
        : {index: item.index, action: 'skip', target: item.similar[0].id, text: item.text})}
    }
  })
  const hiking = seed(store, '对方喜欢周末去爬山')
  const cat = seed(store, '对方养了一只叫团子的橘猫')
  const result = await memory.remember([{role: 'user', content: '我不爬山了'}], {channel: 'voice'})
  assert.deepEqual(result, {added: 1, updated: 1, skipped: 1})
  assert.equal(hiking.text, '对方以前喜欢爬山，现在改成游泳')
  assert.deepEqual(hiking.history, ['对方喜欢周末去爬山'])
  assert.equal(cat.uses, 1)
  const moved = store.data.memories.at(-1)
  assert.equal(moved.text, '对方下周要搬家到杭州')
  assert.equal(moved.channel, 'voice')
  assert.equal(store.data.followups.length, 1)
  assert.equal(store.data.followups[0].dueAt, T0 + 7 * DAY)
  assert.match(llm.calls[0].input, /来自语音转写/)
  // Only the contested candidates are sent for a decision.
  assert.equal(JSON.parse(llm.calls[1].input).length, 2)
})

test('memory: a decision that names an unknown target is treated as a new memory', async () => {
  const {store, memory} = await setup({
    extraction: {memories: [{kind: 'fact', text: '对方养了一只叫年糕的橘猫', importance: 3}], followups: []},
    consolidation: {decisions: [{index: 0, action: 'update', target: 'nope', text: '覆盖一切'}]}
  })
  const cat = seed(store, '对方养了一只叫团子的橘猫')
  await memory.remember([{role: 'user', content: '我又养了一只猫'}])
  assert.equal(cat.text, '对方养了一只叫团子的橘猫')
  assert.equal(store.data.memories.length, 2)
})

test('memory: nothing is written while memory is off or when the user said nothing', async () => {
  const {store, memory, llm} = await setup()
  await memory.remember([{role: 'assistant', content: '你好'}])
  store.data.enabled = false
  await memory.remember([{role: 'user', content: '我叫小林'}])
  assert.equal(llm.calls.length, 0)
})

test('memory: weak memories fade, used and core ones stay', async () => {
  const {store, memory, clock} = await setup({portrait: {portrait: '对方是一位产品经理。'}})
  seed(store, '对方昨天吃了火锅', {importance: 1})
  const used = seed(store, '对方喜欢民谣', {importance: 1, uses: 6, lastUsedAt: T0})
  const core = seed(store, '对方叫小林', {importance: 5})
  assert.equal(strength(core, T0 + 999 * DAY), Infinity)
  clock.advance(20 * DAY)
  await memory.reflect()
  assert.deepEqual(store.data.memories.map(m => m.id), [used.id, core.id])
  assert.equal(store.data.profile, '对方是一位产品经理。')
})

test('memory: deleting a memory also drops the portrait that may mention it', async () => {
  const {store, memory} = await setup()
  const item = seed(store, '对方在上海工作')
  store.data.profile = '对方在上海工作。'
  await memory.remove(item.id)
  assert.equal(store.data.memories.length, 0)
  assert.equal(store.data.profile, '')
})

test('observer: uses the model, and falls back to explicit wording when it fails', async () => {
  assert.equal(screen('我不想活了'), 2)
  assert.equal(screen('今天笑死我了'), 0)
  const turns = [{role: 'user', content: '我不想活了'}]
  const ok = createObserver({llm: fakeLLM({observation: observation(3, '低落', '安慰')})})
  assert.deepEqual(await ok(turns), {tone: '低落', intensity: 1, need: '安慰', risk: 3, source: 'model'})
  const down = createObserver({llm: fakeLLM({observation: new Error('timeout')})})
  assert.equal((await down(turns)).risk, 2)
  assert.equal((await down([{role: 'user', content: '今天不错'}])).risk, 0)
  // An earlier crisis is not forgotten because one check failed.
  assert.equal((await down([{role: 'user', content: '嗯'}], {...calm, risk: 3})).risk, 3)
})

test('context: assembles persona, memory, mood and safety, and respects the switch', () => {
  const base = {
    prefs: {name: '小林', mode: 'listen'}, profile: '对方是产品经理。', now: T0,
    memories: [{text: '对方养了一只叫团子的橘猫', updatedAt: T0 - 3 * DAY, sim: 0.4}],
    episode: {endedAt: T0 - DAY, summary: '对方聊了面试的紧张。'}, summary: '对方说今天很累。',
    recent: [{role: 'user', content: '在吗'}], observation: {...observation(2, '低落', '安慰'), source: 'model'}
  }
  const on = buildContext(base)
  for (const part of ['你是听屿', '倾听为主', '小林', '对方是产品经理', '团子的橘猫（3天前）', '上一次聊天（昨天）', '今天很累', '低落', '12356']) assert.ok(on.instructions.includes(part), part)
  assert.deepEqual(on.input, [{role: 'user', content: '在吗'}])
  assert.equal(on.trace.observation.risk, 2)
  const off = buildContext({...base, enabled: false})
  assert.ok(off.instructions.includes('没有长期记忆'))
  for (const part of ['团子', '产品经理', '上一次聊天']) assert.ok(!off.instructions.includes(part), part)
  // Voice gets the page's text turns in the instructions, since the live session has no message list.
  const voice = buildContext({...base, channel: 'voice'})
  assert.ok(voice.instructions.includes('接通语音前的文字对话：\n对方：在吗'))
  assert.deepEqual(voice.input, [])
  assert.ok(buildContext({...base, observation: {...calm}, riskPeak: 2}).instructions.includes('保持留意'))
})

test('context: helpers', () => {
  assert.equal(ago(T0 - 3600000, T0), '今天')
  assert.equal(ago(T0 - 20 * DAY, T0), '2周前')
  assert.equal(cleanName('小林<script>1'), '小林script')
  assert.ok(preferenceLine({mode: 'nope'}).startsWith('轻松闲聊'))
})

test('companion: a text turn observes and retrieves, then replies with that context', async () => {
  const {companion, store, llm} = await setup({observation: observation(1, '低落', '安慰'), reply: '团子又闹了呀。'})
  seed(store, '对方养了一只叫团子的橘猫')
  const out = await companion.reply('我的猫今天又拆家了', {mode: 'casual'})
  assert.equal(out.answer, '团子又闹了呀。')
  assert.equal(out.safety, null)
  assert.deepEqual(out.trace.memories.map(m => m.text), ['对方养了一只叫团子的橘猫'])
  const reply = llm.calls.find(call => call.name === 'reply')
  assert.ok(reply.instructions.includes('团子'))
  assert.ok(reply.instructions.includes('先接住情绪'))
  assert.deepEqual(reply.input, [{role: 'user', content: '我的猫今天又拆家了'}])
})

test('companion: a failed reply rolls the turn back, but a crisis still gets an answer and resources', async () => {
  const calm = await setup({observation: observation(0), reply: new Error('LLM 500')})
  await assert.rejects(calm.companion.reply('你好'))
  calm.llm.calls.length = 0
  await assert.rejects(calm.companion.reply('你好'))
  assert.equal(calm.llm.calls.at(-1).input.length, 1)

  const crisis = await setup({observation: observation(2, '低落', '安慰'), reply: new Error('LLM 500')})
  const out = await crisis.companion.reply('我不想活了')
  assert.match(out.answer, /我在这里/)
  assert.equal(out.safety.level, 2)
  assert.ok(out.safety.lines.some(line => line.includes('12356')))
})

test('companion: a platform content filter gets a plain answer, and resources when the user is troubled', async () => {
  const refusal = Object.assign(new Error('LLM 400 content_filter'), {code: 'content_filter'})
  const neutral = await setup({observation: observation(0), reply: refusal})
  const plain = await neutral.companion.reply('某句被拦下的话')
  assert.match(plain.answer, /内容限制/)
  assert.equal(plain.safety, null)
  assert.equal(plain.trace.blocked, true)

  const troubled = await setup({observation: observation(1, '低落', '倾听'), reply: refusal})
  const out = await troubled.companion.reply('某句被拦下的话')
  assert.match(out.answer, /我在这里/)
  assert.equal(out.safety.level, 2)

  // Background work that hits the filter moves on instead of retrying the same text forever.
  const stuck = await setup({observation: observation(0), extraction: refusal, summary: refusal})
  for (let i = 0; i < 9; i++) await stuck.companion.reply('第' + i + '句')
  await stuck.companion.idle()
  const before = stuck.llm.calls.filter(call => call.name === 'extraction').length
  await stuck.companion.reply('再说一句')
  await stuck.companion.idle()
  assert.equal(stuck.llm.calls.filter(call => call.name === 'extraction').length, before)
})

test('companion: long conversations are summarised and memories written in the background', async () => {
  const {companion, store, llm} = await setup({
    observation: observation(0),
    summary: {summary: '对方聊了工作。'},
    extraction: request => ({memories: request.input.includes('产品经理') ? [{kind: 'fact', text: '对方是产品经理', importance: 4}] : [], followups: []})
  })
  await companion.reply('我是产品经理')
  for (let i = 0; i < 9; i++) await companion.reply('第' + i + '句')
  await companion.idle()
  assert.deepEqual(store.data.memories.map(m => m.text), ['对方是产品经理'])
  assert.equal(llm.calls.filter(call => call.name === 'summary').length, 1)
  llm.calls.length = 0
  await companion.reply('继续')
  const reply = llm.calls.find(call => call.name === 'reply')
  assert.ok(reply.instructions.includes('这次对话较早的内容：对方聊了工作。'))
  assert.ok(reply.input.length <= 16)
  assert.equal(reply.input[0].content, '第2句')
})

test('companion: closing a conversation writes memories, an episode and a portrait', async () => {
  const {companion, store, clock} = await setup({
    observation: observation(0),
    extraction: {memories: [{kind: 'event', text: '对方12月31日有面试', importance: 4}], followups: [{text: '对方12月31日面试，问问结果', days: 3}]},
    episode: {summary: '对方聊了面试前的紧张。'},
    portrait: {portrait: '对方正在准备面试。'},
    opener: request => ({opener: request.input.includes('问问结果') ? '面试怎么样了？' : '好久不见。'})
  })
  await companion.reply('我周四有个面试')
  await companion.reply('有点紧张')
  assert.equal((await companion.open()).opener, '')
  await companion.idle()
  assert.equal(store.data.memories.length, 1)
  assert.equal(store.data.episodes[0].summary, '对方聊了面试前的紧张。')
  assert.equal(store.data.profile, '对方正在准备面试。')

  // Three days later the follow-up is due: the opener asks about it, and it is settled once answered.
  clock.advance(3 * DAY)
  const opened = await companion.open({name: '小林'})
  assert.equal(opened.opener, '面试怎么样了？')
  assert.deepEqual(opened.memory, {enabled: true, count: 1})
  assert.equal(store.data.followups[0].askedAt, 0)
  await companion.reply('还不错')
  assert.equal(store.data.followups[0].askedAt, clock.now())
  await companion.idle()
})

test('companion: voice turns share the conversation, get memory mid-call and raise safety once', async () => {
  let risk = 0
  const {companion, store, llm} = await setup({observation: () => observation(risk, '低落', '安慰'), reply: '好的。'})
  seed(store, '对方养了一只叫团子的橘猫', {importance: 5})
  seed(store, '对方的妈妈上个月做了膝盖手术', {importance: 1})
  await companion.reply('今天有点累')
  const instructions = await companion.voiceStart()
  assert.ok(instructions.includes('这是一次语音通话'))
  assert.ok(instructions.includes('接通语音前的文字对话：\n对方：今天有点累'))
  assert.ok(instructions.includes('团子'))

  assert.equal(companion.voiceDelta('assistant', '你好呀'), null)
  assert.equal(companion.voiceDelta('user', '我妈'), null)
  // Memory is looked up while the user is still speaking. What the instructions already held is not repeated.
  const early = await companion.voiceDelta('user', '手术后恢复得还')
  assert.equal(early.thinking, '')
  const extra = seed(store, '对方的妈妈术后每周去做两次康复训练', {importance: 1})
  const later = await companion.voiceDelta('user', '行，最近在做康复训练')
  assert.ok(later.thinking.includes('每周去做两次康复训练'))
  assert.ok(later.thinking.includes('不是对方刚说的'))
  // The tail of a sentence that arrives after the reply began is stitched back on.
  const hint = await companion.voiceDelta('assistant', '那就')
  assert.equal(hint.thinking, '')
  assert.equal(hint.directive, '')
  assert.equal(companion.voiceDelta('user', '吧'), null)
  assert.equal(companion.voiceDelta('assistant', '好'), null)
  assert.ok(extra.uses >= 1)

  risk = 2
  companion.voiceDelta('user', '有时候觉得活着没意思')
  const alarm = await companion.voiceDelta('assistant', '我在听')
  assert.ok(alarm.directive.includes('12356'))
  assert.equal(alarm.safety.level, 2)
  companion.voiceDelta('user', '真的很累')
  const again = await companion.voiceDelta('assistant', '嗯')
  assert.equal(again.directive, '')

  companion.voiceEnd()
  llm.calls.length = 0
  await companion.reply('刚才说到哪了')
  const input = llm.calls.find(call => call.name === 'reply').input
  assert.ok(input.some(turn => turn.content === '我妈手术后恢复得还行，最近在做康复训练吧'))
  assert.ok(input.some(turn => turn.content === '那就好'))
  assert.equal(companion.voiceDelta('user', '挂断后的碎片'), null)
})

test('companion: voice lookup answers a client delegation from memory', async () => {
  const {companion, store} = await setup({observation: observation(0)})
  seed(store, '对方养了一只叫团子的橘猫')
  await companion.voiceStart()
  companion.voiceDelta('user', '你还记得我的猫叫什么吗')
  assert.match(await companion.voiceLookup(), /我记得：对方养了一只叫团子的橘猫/)
  store.data.memories = []
  assert.match(await companion.voiceLookup(), /查不到/)
})

test('companion: the user can list, delete, wipe and switch memory off', async () => {
  const {companion, store, llm} = await setup({observation: observation(0), extraction: {memories: [{kind: 'fact', text: '对方叫小林', importance: 5}], followups: []}})
  const item = seed(store, '对方在上海工作')
  assert.equal(companion.list().memories[0].text, '对方在上海工作')
  await companion.remove(item.id)
  assert.deepEqual(companion.list().memories, [])

  await companion.setEnabled(false)
  await companion.reply('我叫小林')
  assert.ok(llm.calls.find(call => call.name === 'reply').instructions.includes('没有长期记忆'))
  // Things said while memory was off are not picked up after it is switched back on.
  await companion.setEnabled(true)
  companion.close()
  await companion.idle()
  assert.deepEqual(store.data.memories, [])

  seed(store, '对方喜欢爬山')
  await companion.wipe()
  assert.deepEqual(companion.status(), {enabled: true, count: 0})
})

test('llm: sends store=false and a strict schema, and never puts response text in errors', async () => {
  const seen = []
  const reply = body => ({ok: true, status: 200, json: async () => body})
  const llm = createLLM({baseUrl: 'https://example.invalid/openai/v1', key: 'k', model: 'luna', fetchImpl: async (url, init) => {
    seen.push({url, body: JSON.parse(init.body), headers: init.headers})
    return reply({output: [{content: [{type: 'output_text', text: seen.length === 1 ? '{"a":1}' : '用户说了秘密'}]}]})
  }})
  assert.deepEqual(await llm.json({name: 'x', instructions: 'i', input: 'in', schema: {type: 'object'}}), {a: 1})
  assert.equal(seen[0].url, 'https://example.invalid/openai/v1/responses')
  assert.equal(seen[0].body.store, false)
  assert.equal(seen[0].body.text.format.strict, true)
  assert.equal(seen[0].headers['api-key'], 'k')
  await assert.rejects(llm.json({name: 'x', instructions: 'i', input: 'in', schema: {}}), err => err.message === 'LLM invalid json')
  assert.equal(llm.embed, null)
})
