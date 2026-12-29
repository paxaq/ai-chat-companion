// Relevance between a query and stored memories.
// Default: local lexical matching (CJK character bigrams, Latin words, IDF-weighted cosine), no network.
// With an embedding function: cosine over vectors cached on each memory.

// Single characters that carry no topic on their own.
const FILLER = new Set('的了是在我你他她它们也都就和与及而不没有很吗呢吧啊着过这那一个上下来去说要会能可以对方又还把被让给到得地为想好多少什么怎样今天最近')

// Common two-character words that say when or how, not what. Every memory starts with 对方.
const FILLER_WORDS = new Set(['对方', '最近', '今天', '昨天', '明天', '现在', '刚才', '时候', '觉得', '感觉', '有点', '一下', '可以', '没有', '什么', '怎么', '因为', '所以', '但是', '还是', '就是', '自己', '知道', '真的', '一直', '已经'])

// Weighted tokens: Latin words and CJK bigrams count fully, single CJK characters count half
// (so that one-character words such as 猫 or 妈 can still match).
export function tokens(text) {
  const lower = text.toLowerCase()
  const out = new Map()
  const add = (token, weight) => out.set(token, (out.get(token) || 0) + weight)
  for (const word of lower.match(/[a-z0-9]+/g) || []) add(word, 1)
  for (const run of lower.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) || []) {
    for (let i = 0; i < run.length; i++) {
      if (!FILLER.has(run[i])) add(run[i], 0.5)
      if (i < run.length - 1 && !FILLER_WORDS.has(run.slice(i, i + 2))) add(run.slice(i, i + 2), 1)
    }
  }
  return out
}

function lexicalScores(query, items) {
  const docs = items.map(item => tokens(item.text))
  const df = new Map()
  for (const doc of docs) for (const token of doc.keys()) df.set(token, (df.get(token) || 0) + 1)
  const idf = token => Math.log(1 + docs.length / df.get(token))
  const norm = doc => Math.sqrt([...doc].reduce((sum, [token, n]) => sum + (n * idf(token)) ** 2, 0))
  // Query tokens no memory contains are dropped, so a long message is not penalised for its length.
  const q = new Map([...tokens(query)].filter(([token]) => df.has(token)))
  const qNorm = norm(q)
  const scores = new Map()
  items.forEach((item, i) => {
    let dot = 0
    for (const [token, n] of q) dot += n * (docs[i].get(token) || 0) * idf(token) ** 2
    scores.set(item.id, dot && dot / (qNorm * norm(docs[i])))
  })
  return scores
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] ** 2; nb += b[i] ** 2 }
  return dot / Math.sqrt(na * nb)
}

export function createSimilarity({embed = null} = {}) {
  // threshold: worth showing the model. sameTopic: close enough to be about the same thing.
  if (!embed) return {kind: 'lexical', threshold: 0.12, sameTopic: 0.3, rank: async (query, items) => lexicalScores(query, items)}
  return {
    kind: 'embedding',
    threshold: 0.35,
    sameTopic: 0.6,
    // Vectors are cached on the item, keyed by the text they were made from.
    async rank(query, items) {
      const stale = items.filter(item => item.vectorOf !== item.text)
      const vectors = await embed([query, ...stale.map(item => item.text)])
      stale.forEach((item, i) => { item.vector = vectors[i + 1]; item.vectorOf = item.text })
      return new Map(items.map(item => [item.id, cosine(vectors[0], item.vector)]))
    }
  }
}
