// Reading a book together. A book is imported once (split, summarised, indexed) and then serves two things:
//   the map      : every chapter in a line or two, plus who appears. Stable, so it sits at the front of
//                  the prompt where the platform can cache it.
//   the passages : pieces of the original text found for the current message, by keywords and by vectors.
// Both stop at the chapter the reader has reached, so nothing later is given away.
import {readFile, writeFile, readdir, mkdir, rm} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {tokens} from './similarity.mjs'
import {object, DIMENSIONS} from './llm.mjs'

const HEADING = /^[\s\u3000]*(第[零〇○Ｏ一二三四五六七八九十百千两\d０-９]+([回章卷节篇]))[\s\u3000:：·.]*(.{0,60})$/
const CHUNK = 420          // characters per passage
const SECTION = 6000       // characters per part, for a text without chapter headings
const CHAPTER_INPUT = 14000
const CHAPTER = '你在为一本书做导读。读下面这一章，写出：summary，用不超过80字概括这一章发生的事，写清谁做了什么、结果如何，不评价；people，这一章里有戏份的人物，最多8个，用最通行的称呼（例如“刘备”而不是“玄德”）。只根据给出的文字。'
const chapterSchema = object({summary: {type: 'string'}, people: {type: 'array', items: {type: 'string'}}})

// ---- import -------------------------------------------------------------------------------------

// Split a plain-text book into chapters. Front matter and a table of contents are dropped.
export function parseBook(raw) {
  let text = raw.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '')
  const start = text.match(/\*\*\* ?START OF[^\n]*\n/), end = text.search(/\*\*\* ?END OF|^End of (the )?Project Gutenberg/mi)
  if (end > 0) text = text.slice(0, end)
  if (start) text = text.slice(start.index + start[0].length)
  const chapters = []
  let current = null
  for (const line of text.split('\n')) {
    const m = line.length < 80 && line.match(HEADING)
    if (m) {
      current = {heading: m[1], unit: m[2], title: m[3].trim().replace(/\s+/g, ' '), lines: []}
      chapters.push(current)
    } else if (current) current.lines.push(line)
  }
  // A heading followed by almost nothing is an entry in a table of contents.
  const real = chapters.map(c => ({...c, text: c.lines.join('\n').trim()})).filter(c => c.text.length >= 200)
  if (real.length >= 2) return real.map(({heading, unit, title, text}, i) => ({n: i + 1, heading, unit, title, text}))
  const body = text.trim(), parts = []
  for (let i = 0; i < body.length; i += SECTION) parts.push(body.slice(i, i + SECTION))
  return parts.map((part, i) => ({n: i + 1, heading: '第' + (i + 1) + '部分', unit: '部分', title: '', text: part}))
}

// Passages of about CHUNK characters that end on sentence boundaries; neighbours share one sentence.
export function chunk(text, size = CHUNK) {
  // Plain-text books are often wrapped at a fixed width, mid-sentence. Lines are joined again:
  // with a space between Latin words, with nothing between Chinese characters.
  const clean = text.replace(/([\x21-\x7e])[ \t]*\n[ \t]*(?=[\x21-\x7e])/g, '$1 ').replace(/[\s\u3000]*\n[\s\u3000]*/g, '').replace(/\u3000+/g, '').replace(/[ \t]{2,}/g, ' ')
  const sentences = []
  for (const s of clean.match(/[^。！？；]+[。！？；]*[”’」』）]*/g) || []) {
    for (let i = 0; i < s.length; i += size) sentences.push(s.slice(i, i + size))
  }
  const out = []
  let piece = []
  const length = () => piece.reduce((sum, s) => sum + s.length, 0)
  for (const s of sentences) {
    if (piece.length && length() + s.length > size) {
      out.push(piece.join(''))
      const last = piece.at(-1)
      piece = last.length <= size / 4 ? [last] : []
    }
    piece.push(s)
  }
  if (piece.length && (out.length === 0 || length() > size / 4)) out.push(piece.join(''))
  else if (piece.length) out[out.length - 1] += piece.slice(1).join('')
  return out
}

async function pool(items, size, work) {
  let next = 0
  await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => {
    while (next < items.length) { const i = next++; await work(items[i], i) }
  }))
}

// Model calls during an import are retried; a rate limit is waited out.
async function retry(job, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try { return await job() } catch (err) {
      if (err.code === 'content_filter' || attempt >= 3) throw err
      await wait(err.code === 'rate_limit_exceeded' ? 20000 : 1500 * (attempt + 1))
    }
  }
}

export const bookId = title => 'b' + createHash('sha1').update(title).digest('hex').slice(0, 10)
const label = chapter => chapter.heading + (chapter.title ? ' ' + chapter.title : '')
// A chapter as one searchable line. Summaries are in plain modern wording and use the common names, so
// they match a question where the original text (classical prose, courtesy names) does not.
const digest = (title, chapter) => '《' + title + '》' + label(chapter) + (chapter.summary ? '：' + chapter.summary : '') + (chapter.people.length ? '（人物：' + chapter.people.join('、') + '）' : '')

async function embedAll(embed, texts, {wait, onBatch = () => {}} = {}) {
  const vectors = new Float32Array(texts.length * DIMENSIONS)
  const batches = []
  for (let i = 0; i < texts.length; i += 48) batches.push(i)
  await pool(batches, 3, async from => {
    const batch = texts.slice(from, from + 48)
    const rows = await retry(() => embed(batch, {timeout: 60000}), wait)
    rows.forEach((row, i) => vectors.set(row, (from + i) * DIMENSIONS))
    onBatch(batch.length)
  })
  return vectors
}

// Reads the whole book once: a summary per chapter, then a vector per passage. Returns what was written.
export async function importBook({title, text, llm, dir, onProgress = () => {}, wait}) {
  const parsed = parseBook(text)
  if (!parsed.length) throw new Error('这个文件里没有可读的正文')
  const chapters = parsed.map(({n, heading, title, text}) => ({n, heading, title, summary: '', people: [], chars: text.length}))
  let done = 0, unsummarised = 0
  await pool(parsed, 4, async (chapter, i) => {
    try {
      const out = await retry(() => llm.json({
        name: 'chapter', instructions: CHAPTER, schema: chapterSchema, timeout: 90000,
        input: '《' + title + '》' + label(chapter) + '\n\n' + chapter.text.slice(0, CHAPTER_INPUT)
      }), wait)
      chapters[i].summary = out.summary.replace(/\s+/g, ' ').trim().slice(0, 120)
      chapters[i].people = [...new Set(out.people.map(name => name.replace(/[^\p{L}·]/gu, '').slice(0, 8)).filter(Boolean))].slice(0, 8)
    } catch {
      // The chapter stays in the map by its heading alone (the platform may refuse to read some chapters).
      unsummarised++
    }
    onProgress({stage: 'summary', done: ++done, total: parsed.length})
  })
  const chunks = parsed.flatMap(chapter => chunk(chapter.text).map(t => ({c: chapter.n, t})))
  let vectors = null, outline = null
  if (llm.embed) {
    let embedded = 0
    vectors = await embedAll(llm.embed, chunks.map(piece => '《' + title + '》' + label(parsed[piece.c - 1]) + '\n' + piece.t), {
      wait, onBatch: n => onProgress({stage: 'index', done: embedded += n, total: chunks.length})
    })
    outline = await embedAll(llm.embed, chapters.map(chapter => digest(title, chapter)), {wait})
  }
  const id = bookId(title), folder = join(dir, id)
  const meta = {version: 1, id, title, unit: parsed[0].unit, importedAt: Date.now(), chars: parsed.reduce((sum, c) => sum + c.text.length, 0), passages: chunks.length, dims: vectors ? DIMENSIONS : 0, chapters}
  await mkdir(folder, {recursive: true, mode: 0o700})
  await writeFile(join(folder, 'chunks.json'), JSON.stringify(chunks), {mode: 0o600})
  for (const [file, data] of [['vectors.bin', vectors], ['chapters.bin', outline]]) {
    if (data) await writeFile(join(folder, file), Buffer.from(data.buffer), {mode: 0o600})
    else await rm(join(folder, file), {force: true})
  }
  // Written last: a book without book.json is not listed, so a half-finished import never shows up.
  await writeFile(join(folder, 'book.json'), JSON.stringify(meta), {mode: 0o600})
  return {id, title, chapters: chapters.length, passages: chunks.length, unsummarised, indexed: !!vectors}
}

// ---- reading ------------------------------------------------------------------------------------

const K1 = 1.4, B = 0.75   // BM25
const FLOOR = 0.48         // below this, nothing in the book is about what was said
const KEYWORD_SLACK = 0.1  // a passage found by its words may be this much further away
const CANDIDATES = 12

function lexicalIndex(chunks) {
  const docs = chunks.map(piece => tokens(piece.t))
  const df = new Map()
  for (const doc of docs) for (const token of doc.keys()) df.set(token, (df.get(token) || 0) + 1)
  const lengths = docs.map(doc => { let n = 0; for (const w of doc.values()) n += w; return n })
  const average = lengths.reduce((a, b) => a + b, 0) / (lengths.length || 1)
  return {docs, df, lengths, average}
}

export function createLibrary({dir, embed = null}) {
  const loaded = new Map()
  const safe = id => typeof id === 'string' && /^b[0-9a-f]{10}$/.test(id)
  const readJson = async file => JSON.parse(await readFile(file, 'utf8'))

  async function meta(id) {
    if (!safe(id)) return null
    return readJson(join(dir, id, 'book.json')).catch(() => null)
  }

  async function load(id) {
    const info = await meta(id)
    if (!info) return null
    const cached = loaded.get(id)
    if (cached?.meta.importedAt === info.importedAt) return cached
    const chunks = await readJson(join(dir, id, 'chunks.json'))
    let vectors = null, outline = null
    if (info.dims) {
      const floats = async file => { const raw = await readFile(join(dir, id, file)); return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4) }
      vectors = await floats('vectors.bin')
      outline = await floats('chapters.bin').catch(() => null)
      // A book imported before chapters were searchable gets its chapter vectors on first use.
      if (!outline && embed) {
        outline = await embedAll(embed, info.chapters.map(chapter => digest(info.title, chapter))).catch(() => null)
        if (outline) await writeFile(join(dir, id, 'chapters.bin'), Buffer.from(outline.buffer), {mode: 0o600}).catch(() => {})
      }
    }
    const book = {meta: info, chunks, vectors, outline, index: lexicalIndex(chunks)}
    loaded.set(id, book)
    return book
  }

  function byKeywords(book, query, keep) {
    const {docs, df, lengths, average} = book.index
    // Only words of two characters or more decide: single characters match almost any page of a long book.
    const q = [...tokens(query)].filter(([token, weight]) => weight >= 1 && df.has(token))
    if (!q.length) return []
    const scored = []
    book.chunks.forEach((piece, i) => {
      if (!keep(i)) return
      let score = 0
      for (const [token] of q) {
        const tf = docs[i].get(token)
        if (tf) score += Math.log(1 + (docs.length - df.get(token) + 0.5) / (df.get(token) + 0.5)) * tf * (K1 + 1) / (tf + K1 * (1 - B + B * lengths[i] / average))
      }
      if (score) scored.push([i, score])
    })
    return scored.sort((a, b) => b[1] - a[1]).slice(0, CANDIDATES)
  }

  // How close the query is to each passage and to each chapter, or null without vectors (or when the
  // embedding call fails).
  async function closeness(book, query) {
    if (!book.vectors || !embed) return null
    const q = (await embed([query]).catch(() => null))?.[0]
    if (!q) return null
    const dims = book.meta.dims
    const dot = (vectors, i) => {
      let sum = 0
      for (let k = 0, at = i * dims; k < dims; k++) sum += q[k] * vectors[at + k]
      return sum
    }
    const chapters = book.outline ? book.meta.chapters.map((_, i) => dot(book.outline, i)) : null
    return {
      chapters,
      passage: i => dot(book.vectors, i),
      // A passage is as relevant as its own wording and the chapter it sits in, in equal parts.
      relevance: i => chapters ? (dot(book.vectors, i) + chapters[book.chunks[i].c - 1]) / 2 : dot(book.vectors, i)
    }
  }

  return {
    async list() {
      const names = await readdir(dir).catch(() => [])
      const books = (await Promise.all(names.filter(safe).map(meta))).filter(Boolean)
      return books.sort((a, b) => a.importedAt - b.importedAt).map(({id, title, unit, chapters, chars}) => ({id, title, unit, chapters: chapters.length, chars}))
    },
    meta,

    // The book in outline, up to the chapter the reader has reached.
    async map(id, upTo) {
      const info = await meta(id)
      if (!info) return ''
      const read = info.chapters.filter(c => c.n <= upTo)
      const seen = new Map()
      for (const c of read) for (const name of c.people) {
        const entry = seen.get(name) || {first: c.heading, count: 0}
        entry.count++
        seen.set(name, entry)
      }
      const people = [...seen].filter(([, p]) => p.count >= 2).sort((a, b) => b[1].count - a[1].count).slice(0, 40)
      return ['全书脉络' + (upTo < info.chapters.length ? '（到对方读到的地方为止）' : '') + '：',
        ...read.map(c => label(c) + (c.summary ? '：' + c.summary : '')),
        people.length ? '\n常出场的人物（首次出场）：' + people.map(([name, p]) => name + '（' + p.first + '）').join('、') : ''
      ].filter(Boolean).join('\n')
    },

    // Passages for a message: a ranking by keywords and one by vectors, merged by reciprocal rank.
    // `chapters` (with `keywords` in the book's own wording) says where to look, when something that
    // knows the book has already placed the question; the search then stays inside those chapters.
    // Without it the whole book is searched, and only what is clearly about the message is returned.
    async search(id, query, {upTo = Infinity, limit = 4, chapters = null, keywords = []} = {}) {
      const book = await load(id)
      if (!book || !query.trim()) return []
      const placed = chapters && new Set(chapters.filter(n => n <= upTo))
      const within = placed ? i => placed.has(book.chunks[i].c) : i => book.chunks[i].c <= upTo
      const text = placed ? [query, ...keywords].join(' ') : query
      const near = await closeness(book, text)
      let words = byKeywords(book, text, within), meaning = []
      if (near) {
        const score = new Map()
        book.chunks.forEach((_, i) => { if (within(i)) score.set(i, placed ? near.passage(i) : near.relevance(i)) })
        meaning = [...score].filter(([, r]) => placed || r >= FLOOR).sort((a, b) => b[1] - a[1]).slice(0, CANDIDATES)
        if (!placed) {
          // Nothing in the book is about this message.
          if (!meaning.length) return []
          // A name mentioned in passing matches hundreds of passages of a long book. A keyword hit counts
          // only if the passage is also roughly about the same thing.
          words = words.filter(([i]) => score.get(i) >= FLOOR - KEYWORD_SLACK)
        }
      }
      const fused = new Map()
      for (const ranking of [words, meaning]) ranking.forEach(([i], rank) => fused.set(i, (fused.get(i) || 0) + 1 / (60 + rank)))
      return [...fused].sort((a, b) => b[1] - a[1]).slice(0, limit).sort((a, b) => a[0] - b[0]).map(([i]) => {
        const chapter = book.meta.chapters[book.chunks[i].c - 1]
        return {chapter: chapter.n, heading: chapter.heading, title: chapter.title, text: book.chunks[i].t, sim: near ? Math.round((placed ? near.passage(i) : near.relevance(i)) * 100) / 100 : null}
      })
    },

    async remove(id) {
      if (!safe(id)) return
      loaded.delete(id)
      await rm(join(dir, id), {recursive: true, force: true})
    }
  }
}
