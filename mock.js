import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
  try {
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (Buffer.byteLength(raw) > 262144) { res.writeHead(413).end(); return }
    }
    const { model } = JSON.parse(raw)
    if (process.env.MOCK_DELAY_MS) await sleep(Number(process.env.MOCK_DELAY_MS))
    if (process.env.MOCK_FAIL === '1') { res.writeHead(503).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'chatcmpl-' + randomUUID(), object: 'chat.completion', created: Math.floor(Date.now()/1000), model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Aether mock provider is online.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 6, completion_tokens: 6, total_tokens: 12 }
    }))
  } catch { res.writeHead(400).end() }
}).listen(Number(process.env.MOCK_PORT || 4010), '127.0.0.1', function () { console.log('Mock provider ready on ' + this.address().port) })
