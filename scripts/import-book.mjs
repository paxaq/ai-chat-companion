// Import a plain-text book for reading together:  npm run import-book -- <file.txt> [title]
// Reads the whole book once with the text model (a summary per chapter) and the embedding model (a vector per passage).
import {readFile} from 'node:fs/promises'
import {basename, extname} from 'node:path'
import {createLLM} from '../core/llm.mjs'
import {importBook, parseBook} from '../core/book.mjs'
try { process.loadEnvFile(process.env.HOME + '/.config/personal-lab/.env') } catch {}
const e = process.env
const [file, name] = process.argv.slice(2)
if (!file) { console.error('用法：npm run import-book -- <文本文件> [书名]'); process.exit(1) }
const bytes = await readFile(file)
// Chinese plain text is usually UTF-8, and otherwise GB18030.
let text
try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes) } catch { text = new TextDecoder('gb18030').decode(bytes) }
const title = (name || basename(file, extname(file))).trim().slice(0, 40)
const chapters = parseBook(text)
console.log('《' + title + '》：' + chapters.length + ' 章，约 ' + Math.round(chapters.reduce((n, c) => n + c.text.length, 0) / 1000) / 10 + ' 万字')
const llm = createLLM({baseUrl: e.AZURE_OPENAI_BASE_URL || '', key: e.AZURE_OPENAI_API_KEY || '', model: e.AZURE_OPENAI_LUNA_DEPLOYMENT, embeddingModel: e.AZURE_OPENAI_EMBEDDING_DEPLOYMENT})
if (!llm.embed) console.log('没有配置向量模型（AZURE_OPENAI_EMBEDDING_DEPLOYMENT），只建立关键词索引。')
const stages = {summary: '概括各章', index: '建立索引'}
let shown = ''
const result = await importBook({
  title, text, llm, dir: e.COMPANION_BOOKS || e.HOME + '/.config/ai-chat-companion/books',
  onProgress({stage, done, total}) {
    const line = stages[stage] + ' ' + done + '/' + total
    if (done === total || done % 10 === 0) { if (line !== shown) console.log(shown = line) }
  }
})
console.log('完成：' + result.chapters + ' 章，' + result.passages + ' 个片段' + (result.unsummarised ? '，其中 ' + result.unsummarised + ' 章没能概括（只保留标题）' : '') + '。在页面的“共读”里选择这本书。')
