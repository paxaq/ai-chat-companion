// Thin client for the Azure OpenAI Responses and embeddings APIs.
// Errors carry only a status and code (for example content_filter), never request or response text.
export const DIMENSIONS = 512

export function createLLM({baseUrl, key, model, embeddingModel = '', fetchImpl = fetch}) {
  const url = path => baseUrl.replace(/\/?$/, '/') + path
  const headers = {'api-key': key, 'Content-Type': 'application/json'}

  async function post(path, body, {signal, timeout}) {
    const signals = [AbortSignal.timeout(timeout)]
    if (signal) signals.push(signal)
    const res = await fetchImpl(url(path), {method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.any(signals)})
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error('LLM ' + res.status + ' ' + (json.error?.code || '')), {code: json.error?.code || ''})
    return json
  }

  async function respond(body, options) {
    const json = await post('responses', {model, store: false, ...body}, options)
    const text = json.output?.flatMap(item => item.content || []).find(part => part.type === 'output_text')?.text
    if (!text) throw new Error('LLM empty')
    // tokens: how much was sent, and how much of it the platform served from its prompt cache.
    return {text, searched: json.output.some(item => item.type === 'web_search_call'), tokens: {input: json.usage?.input_tokens || 0, cached: json.usage?.input_tokens_details?.cached_tokens || 0}}
  }

  return {
    // The conversational reply: {text, searched}. With `search`, the model may look things up on the web.
    text({instructions, input, search = false, signal, timeout = 40000}) {
      return respond({instructions, input, ...(search ? {tools: [{type: 'web_search'}]} : {})}, {signal, timeout})
    },
    // A structured side task (observer, extraction, summaries).
    async json({instructions, input, schema, name, effort = 'low', timeout = 20000}) {
      const {text} = await respond({
        instructions, input, reasoning: {effort},
        text: {format: {type: 'json_schema', name, strict: true, schema}}
      }, {timeout})
      try { return JSON.parse(text) } catch { throw new Error('LLM invalid json') }
    },
    // Optional: only when an embedding deployment is configured. Vectors are shortened and rounded,
    // since they are kept on disk next to the text they stand for.
    embed: embeddingModel ? async (texts, {timeout = 15000} = {}) => {
      const json = await post('embeddings', {model: embeddingModel, input: texts, dimensions: DIMENSIONS}, {timeout})
      return json.data.map(row => row.embedding.map(x => Math.round(x * 1e5) / 1e5))
    } : null
  }
}

// JSON-schema helper: strict mode needs every key required and no extras.
export function object(properties) {
  return {type: 'object', properties, required: Object.keys(properties), additionalProperties: false}
}
