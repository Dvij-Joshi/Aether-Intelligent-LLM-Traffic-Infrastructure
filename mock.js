import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

// Offline fixture for exercising vector storage. Production uses a trained embedding endpoint.
function embed(text) {
  const vector = Array(128).fill(0)
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || ['']) {
    const index = createHash('sha256').update(word).digest()[0] % vector.length
    vector[index]++
  }
  return vector
}
createServer(async (req, res) => {
  if (
    req.method !== 'POST' ||
    !['/v1/chat/completions', '/v1/embeddings'].includes(req.url)
  )
    return res.writeHead(404).end()
  const controller = new AbortController()
  res.on('close', () => controller.abort())
  try {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 262144) return res.writeHead(413).end()
      chunks.push(chunk)
    }
    const body = JSON.parse(Buffer.concat(chunks))
    if (req.url === '/v1/embeddings')
      return res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ embedding: embed(body.input) }] }))
    const delay = (ms) => sleep(Number(ms), null, { signal: controller.signal })
    if (process.env.MOCK_HANG === '1') return
    if (process.env.MOCK_DELAY_MS) await delay(process.env.MOCK_DELAY_MS)
    if (process.env.MOCK_FAIL === '1') return res.writeHead(503).end()
    if (process.env.MOCK_GARBAGE === '1') return res.writeHead(200).end('{')
    const base = {
      id: 'chatcmpl-' + randomUUID(),
      created: Math.floor(Date.now() / 1000),
      model: body.model,
    }
    const usage = { prompt_tokens: 6, completion_tokens: 6, total_tokens: 12 }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (choices, usage) =>
        res.write(
          'data: ' +
            JSON.stringify({
              ...base,
              object: 'chat.completion.chunk',
              choices,
              usage,
            }) +
            '\n\n',
        )
      for (const content of ['Aether mock ', 'provider is online.']) {
        event([{ index: 0, delta: { content }, finish_reason: null }])
        await delay(process.env.MOCK_CHUNK_MS || 10)
      }
      event([{ index: 0, delta: {}, finish_reason: 'stop' }])
      event([], usage)
      return res.end('data: [DONE]\n\n')
    }
    return res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'Aether mock provider is online.',
              },
              finish_reason: 'stop',
            },
          ],
          usage,
        }),
      )
  } catch {
    if (!res.destroyed) res.writeHead(400).end()
  }
}).listen(
  Number(process.argv[2] || process.env.MOCK_PORT || 4010),
  '127.0.0.1',
  function () {
    console.log('Mock provider ready on ' + this.address().port)
  },
)
