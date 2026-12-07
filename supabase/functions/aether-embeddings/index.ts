import { createHash, timingSafeEqual } from 'node:crypto'

const session = new Supabase.ai.Session('gte-small')
const key = Deno.env.get('AETHER_EMBEDDING_KEY')
const digest = (text: string) => createHash('sha256').update(text).digest()

Deno.serve(async (req) => {
  if (
    !key ||
    !timingSafeEqual(
      digest(req.headers.get('authorization') || ''),
      digest('Bearer ' + key),
    )
  ) {
    return new Response(null, { status: 401 })
  }
  if (req.method !== 'POST') return new Response(null, { status: 405 })
  const body = await req.json().catch(() => null)
  // Short inputs keep both ends of the prompt within the model's 512-token window.
  if (
    body?.model !== 'gte-small' ||
    typeof body.input !== 'string' ||
    !body.input.trim() ||
    new TextEncoder().encode(body.input).length > 500
  ) {
    return new Response(null, { status: 400 })
  }
  const vector = await session.run(body.input, {
    mean_pool: true,
    normalize: true,
  })
  return Response.json({
    model: 'gte-small',
    data: [{ embedding: Array.from(vector) }],
  })
})
