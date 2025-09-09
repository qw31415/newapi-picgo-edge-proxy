// Edge-compatible proxy for NewAPI downstream → PicGo uploader → upstream model
// Platforms: Cloudflare Workers, Vercel Edge, Deno Deploy, Render (edge/runtime with Fetch API)

type EnvLike = {
  PICGO_API?: string
  PICGO_KEY?: string
  UPSTREAM_BASE_URL?: string
  UPSTREAM_API_KEY?: string
  INSERT_MARKDOWN?: string
  MIN_B64_BYTES?: string
  TIMEOUT_MS?: string
  MODEL_SUFFIX_TRIGGER?: string
}

// Helper: safely read env
function getEnv(request: Request): EnvLike {
  // CF Workers / Deno / Vercel Edge expose env differently. We try best-effort.
  const g: any = (globalThis as any)
  const fromRuntime = (g?.ENV || g?.env || {}) as Record<string, string>
  const fromProcess = (typeof process !== 'undefined' && (process as any)?.env) || {}
  // @ts-ignore - Some platforms attach env to request
  const fromReq = (request as any)?.env || {}
  return {
    PICGO_API: fromReq.PICGO_API || fromRuntime.PICGO_API || fromProcess.PICGO_API,
    PICGO_KEY: fromReq.PICGO_KEY || fromRuntime.PICGO_KEY || fromProcess.PICGO_KEY,
    UPSTREAM_BASE_URL: fromReq.UPSTREAM_BASE_URL || fromRuntime.UPSTREAM_BASE_URL || fromProcess.UPSTREAM_BASE_URL,
    UPSTREAM_API_KEY: fromReq.UPSTREAM_API_KEY || fromRuntime.UPSTREAM_API_KEY || fromProcess.UPSTREAM_API_KEY,
    INSERT_MARKDOWN: fromReq.INSERT_MARKDOWN || fromRuntime.INSERT_MARKDOWN || fromProcess.INSERT_MARKDOWN,
    MIN_B64_BYTES: fromReq.MIN_B64_BYTES || fromRuntime.MIN_B64_BYTES || fromProcess.MIN_B64_BYTES,
    TIMEOUT_MS: fromReq.TIMEOUT_MS || fromRuntime.TIMEOUT_MS || fromProcess.TIMEOUT_MS,
    MODEL_SUFFIX_TRIGGER: fromReq.MODEL_SUFFIX_TRIGGER || fromRuntime.MODEL_SUFFIX_TRIGGER || fromProcess.MODEL_SUFFIX_TRIGGER,
  }
}

function jsonResponse(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

// Parse data URL → mime + Uint8Array
function parseDataUrl(dataUrl: string): { mime: string; data: Uint8Array } | null {
  if (!dataUrl.startsWith('data:')) return null
  const firstComma = dataUrl.indexOf(',')
  if (firstComma === -1) return null
  const meta = dataUrl.substring(5, firstComma) // e.g., image/png;base64
  const dataPart = dataUrl.substring(firstComma + 1)
  const parts = meta.split(';')
  const mime = parts[0] || 'application/octet-stream'
  const isBase64 = parts.includes('base64')
  try {
    let bytes: Uint8Array
    if (isBase64) {
      const binString = atob(dataPart)
      const len = binString.length
      const out = new Uint8Array(len)
      for (let i = 0; i < len; i++) out[i] = binString.charCodeAt(i)
      bytes = out
    } else {
      // Percent-encoded data
      const decoded = decodeURIComponent(dataPart)
      const enc = new TextEncoder()
      bytes = enc.encode(decoded)
    }
    return { mime, data: bytes }
  } catch {
    return null
  }
}

function extFromMime(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'image/heic': 'heic',
  }
  return map[mime] || 'bin'
}

async function uploadToPicGo(env: EnvLike, dataUrl: string, signal?: AbortSignal): Promise<string> {
  const api = env.PICGO_API
  const key = env.PICGO_KEY
  if (!api || !key) throw new Error('PICGO_API and PICGO_KEY are required')
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) throw new Error('Invalid data URL')

  const { mime, data } = parsed
  const fd = new FormData()
  fd.append('key', key)
  fd.append('format', 'json')
  const filename = `upload.${extFromMime(mime)}`
  fd.append('source', new Blob([data], { type: mime }), filename)

  const headers: Record<string, string> = { 'X-API-Key': key }
  const res = await fetch(api, { method: 'POST', body: fd, headers, signal })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`PicGo upload failed: ${res.status} ${text}`)
  }
  const j = await res.json().catch(() => ({}))
  const url = j?.image?.url || j?.image?.display_url || j?.data?.url || j?.data?.image?.url || j?.url
  if (!url || typeof url !== 'string') {
    throw new Error('PicGo response missing image URL')
  }
  return url
}

function isDataImageUrl(u: any): u is string {
  return typeof u === 'string' && u.startsWith('data:image/')
}

function decodeBase64Len(dataUrl: string): number {
  const parsed = parseDataUrl(dataUrl)
  return parsed ? parsed.data.length : 0
}

type ChatMessage = {
  role: string
  content: any
}

// Request-side rewriting (optional). For this spec, we avoid altering upstream payload
// unless explicitly desired. We'll keep it available but gated by a flag.
async function rewritePayload(env: EnvLike, body: any, ctrl: AbortController): Promise<any> {
  if (!body || typeof body !== 'object') return body
  const insertMarkdown = (env.INSERT_MARKDOWN || 'true').toLowerCase() === 'true'
  const minBytes = Math.max(0, parseInt(env.MIN_B64_BYTES || '1280', 10) || 0)

  const uploadDataUrl = async (dataUrl: string): Promise<string> => {
    if (minBytes > 0 && decodeBase64Len(dataUrl) < minBytes) return dataUrl // skip tiny
    return uploadToPicGo(env, dataUrl, ctrl.signal)
  }

  const toMarkdown = (url: string, alt = 'image') => `![${alt}](${url})`

  // 1) messages[].content can be a string
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages as ChatMessage[]) {
      if (!msg) continue
      // String content: replace any data URLs in text
      if (typeof msg.content === 'string') {
        const re = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g
        const matches = msg.content.match(re)
        if (matches && matches.length) {
          let newText = msg.content
          for (const m of matches) {
            try {
              const url = await uploadDataUrl(m)
              newText = newText.replace(m, toMarkdown(url))
            } catch {
              // leave original if upload fails
            }
          }
          msg.content = newText
        }
      }
      // Array content-parts: OpenAI style
      else if (Array.isArray(msg.content)) {
        const outParts: any[] = []
        for (const part of msg.content) {
          if (part && typeof part === 'object') {
            // type: image_url { url }
            if (part.type === 'image_url' && part.image_url && isDataImageUrl(part.image_url.url)) {
              try {
                const url = await uploadDataUrl(part.image_url.url)
                // rewrite to http url
                outParts.push({ ...part, image_url: { ...part.image_url, url } })
                if (insertMarkdown) outParts.push({ type: 'text', text: toMarkdown(url) })
                continue
              } catch {
                // fallthrough, keep original
              }
            }
            // type: input_image { b64 | image_url }
            if (part.type === 'input_image') {
              // OpenAI Responses API style
              if (part.b64 && typeof part.b64 === 'string') {
                const dataUrl = `data:image/png;base64,${part.b64}`
                try {
                  const url = await uploadDataUrl(dataUrl)
                  const newPart = { type: 'input_image', image_url: url }
                  outParts.push(newPart)
                  if (insertMarkdown) outParts.push({ type: 'text', text: toMarkdown(url) })
                  continue
                } catch {
                  // keep original
                }
              }
              if (part.image_url && isDataImageUrl(part.image_url)) {
                try {
                  const url = await uploadDataUrl(part.image_url)
                  outParts.push({ type: 'input_image', image_url: url })
                  if (insertMarkdown) outParts.push({ type: 'text', text: toMarkdown(url) })
                  continue
                } catch {}
              }
            }
            // otherwise keep as-is
            outParts.push(part)
          } else {
            outParts.push(part)
          }
        }
        msg.content = outParts
      }
    }
  }

  // 2) Responses API may carry input array with multimodal parts
  if (Array.isArray(body?.input)) {
    const outInput: any[] = []
    for (const item of body.input) {
      if (item && typeof item === 'object' && Array.isArray(item.content)) {
        const msg = { role: item.role || 'user', content: item.content }
        const rewritten = await rewritePayload(env, { messages: [msg] }, ctrl)
        outInput.push({ ...item, content: rewritten.messages[0].content })
      } else {
        outInput.push(item)
      }
    }
    body.input = outInput
  }

  return body
}

async function proxyFetch(request: Request, env: EnvLike, bodyOverride?: any): Promise<Response> {
  const url = new URL(request.url)
  const upstreamBase = (env.UPSTREAM_BASE_URL || '').replace(/\/$/, '')
  if (!upstreamBase) return jsonResponse({ error: 'UPSTREAM_BASE_URL is required' }, 500)

  const upstreamUrl = `${upstreamBase}${url.pathname}${url.search}`
  const headers = new Headers(request.headers)
  // set or forward Authorization
  if (env.UPSTREAM_API_KEY) headers.set('authorization', `Bearer ${env.UPSTREAM_API_KEY}`)
  // remove hop-by-hop
  headers.delete('host')
  headers.delete('content-length')

  const init: RequestInit = {
    method: request.method,
    headers,
    body: undefined,
    redirect: 'manual',
  }
  if (bodyOverride !== undefined) {
    const enc = JSON.stringify(bodyOverride)
    init.body = enc
    headers.set('content-type', 'application/json')
  } else if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body
  }
  return fetch(upstreamUrl, init)
}

export default {
  async fetch(request: Request): Promise<Response> {
    const env = getEnv(request)
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/healthz') {
      return jsonResponse({ ok: true })
    }

    // Only handle OpenAI-compatible endpoints. Others pass-through.
    const isOpenAIEndpoint = request.method === 'POST' && (
      url.pathname === '/v1/chat/completions' || url.pathname === '/v1/responses' || url.pathname === '/v1/images/generations'
    )

    if (!isOpenAIEndpoint) {
      return proxyFetch(request, env)
    }

    let body: any
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400)
    }

    // Trigger condition: model name ends with suffix (default "-img")
    const suffix = (env.MODEL_SUFFIX_TRIGGER || '-img').toLowerCase()
    const modelStr = (typeof body?.model === 'string' ? body.model : '').toLowerCase()
    const triggerByModel = modelStr.endsWith(suffix)

    // We do NOT alter the upstream request payload by default to avoid obstruction.
    // If you want pre-upload on request, set INSERT_MARKDOWN_REQUEST=true (not exposed by default).
    const abortCtrl = new AbortController()
    const timeoutMs = Math.max(0, parseInt(env.TIMEOUT_MS || '30000', 10) || 30000)
    const timeout = setTimeout(() => abortCtrl.abort('timeout'), timeoutMs)
    try {
      // Upstream request: pass-through unchanged
      const upstreamRes = await proxyFetch(new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(body),
        redirect: 'manual',
      }), env)

      // If not triggered by model suffix, fully passthrough response
      if (!triggerByModel) return upstreamRes

      // Handle response transformation for images/base64
      const contentType = upstreamRes.headers.get('content-type') || ''
      const isSSE = contentType.includes('text/event-stream')
      if (isSSE) {
        // Transform SSE stream: replace data:image base64 with placeholders; when upload completes, emit extra deltas with MD links.
        const { readable, writable } = new TransformStream()
        const writer = writable.getWriter()

        let imgIndex = 0
        const pending: Array<Promise<void>> = []
        const placeholderToUrl = new Map<string, string>()
        const encoder = new TextEncoder()
        const decoder = new TextDecoder()

        const upstreamReader = (upstreamRes.body as ReadableStream<Uint8Array>).getReader()

        const processChunk = async (chunk: Uint8Array) => {
          const text = decoder.decode(chunk, { stream: true })
          // Split by lines to find data: events. Keep simple regex replace per line.
          const lines = text.split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            if (!line.startsWith('data: ')) {
              await writer.write(encoder.encode(line + '\n'))
              continue
            }
            const payload = line.slice(6)
            if (payload === '[DONE]') {
              // Before DONE, flush any completed uploads as extra deltas
              await Promise.allSettled(pending)
              for (const [ph, url] of placeholderToUrl.entries()) {
                const delta = { id: 'img-md', object: 'chat.completion.chunk', choices: [{ delta: { content: ` ${ph} -> ![image](${url})` }, index: 0, finish_reason: null }] }
                await writer.write(encoder.encode(`data: ${JSON.stringify(delta)}\n\n`))
              }
              await writer.write(encoder.encode('data: [DONE]\n\n'))
              continue
            }
            let obj: any
            try { obj = JSON.parse(payload) } catch {
              // Not JSON (could be keepalive), just passthrough
              await writer.write(encoder.encode(line + '\n'))
              continue
            }
            const re = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g
            const handleText = async (s: string) => {
              return s.replace(re, (m) => {
                const ph = `[[IMG#${++imgIndex}]]`
                const p = (async () => {
                  try {
                    const url = await uploadToPicGo(env, m, abortCtrl.signal)
                    placeholderToUrl.set(ph, url)
                  } catch {
                    // ignore failures
                  }
                })()
                pending.push(p)
                return ph
              })
            }
            // Walk delta content for replacements
            const choices = obj?.choices
            if (Array.isArray(choices)) {
              for (const c of choices) {
                const d = c?.delta
                if (d && typeof d.content === 'string') {
                  d.content = await handleText(d.content)
                }
              }
            }
            await writer.write(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
          }
        }

        ;(async () => {
          try {
            while (true) {
              const { value, done } = await upstreamReader.read()
              if (done) break
              if (value) await processChunk(value)
            }
          } catch (_) {
            // ignore
          } finally {
            try { await writer.close() } catch {}
          }
        })()

        const headers = new Headers(upstreamRes.headers)
        // Keep SSE headers
        return new Response(readable, { status: upstreamRes.status, headers })
      }

      // Non-stream JSON: rewrite synchronously
      const clone = upstreamRes.clone()
      let json: any
      try { json = await clone.json() } catch {
        return upstreamRes // not JSON, passthrough
      }
      // Replace any data URLs in message content and generic b64_json blobs
      const re = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g
      // Upload and replace in place for typical shapes
      const uploadAndReplace = async (s: string) => {
        const matches = s.match(re)
        let out = s
        if (matches) {
          for (const m of matches) {
            try {
              const url = await uploadToPicGo(env, m, abortCtrl.signal)
              out = out.replace(m, `![image](${url})`)
            } catch {}
          }
        }
        return out
      }
      // Traverse generic JSON for b64_json fields
      const traverse = async (node: any): Promise<any> => {
        if (typeof node === 'string') return uploadAndReplace(node)
        if (Array.isArray(node)) {
          const out: any[] = []
          for (const v of node) out.push(await traverse(v))
          return out
        }
        if (node && typeof node === 'object') {
          // images/generations style: { b64_json: "..." }
          if (typeof node.b64_json === 'string' && node.b64_json.length > 0) {
            try {
              const dataUrl = `data:image/png;base64,${node.b64_json}`
              const url = await uploadToPicGo(env, dataUrl, abortCtrl.signal)
              // Preserve original, but add url + md for clients that prefer URL/markdown
              node.url = url
              node.md = `![image](${url})`
            } catch {}
          }
          // Deep traverse other keys
          const out: Record<string, any> = {}
          for (const [k, v] of Object.entries(node)) out[k] = await traverse(v)
          return out
        }
        return node
      }
      const processContentObj = async (obj: any) => {
        if (typeof obj === 'string') return uploadAndReplace(obj)
        if (Array.isArray(obj)) {
          const out: any[] = []
          for (const p of obj) {
            if (p && p.type === 'text' && typeof p.text === 'string') {
              out.push({ ...p, text: await uploadAndReplace(p.text) })
            } else if (p && p.type === 'image_url' && p.image_url && isDataImageUrl(p.image_url.url)) {
              try { const url = await uploadToPicGo(env, p.image_url.url, abortCtrl.signal); out.push({ ...p, image_url: { ...p.image_url, url } }) } catch { out.push(p) }
            } else { out.push(p) }
          }
          return out
        }
        return obj
      }

      if (Array.isArray(json?.choices)) {
        for (const ch of json.choices) {
          const msg = ch?.message
          if (msg && msg.content !== undefined) {
            msg.content = await processContentObj(msg.content)
          }
        }
      }
      json = await traverse(json)
      const headers = new Headers(upstreamRes.headers)
      headers.set('content-type', 'application/json; charset=utf-8')
      return new Response(JSON.stringify(json), { status: upstreamRes.status, headers })
    } finally {
      clearTimeout(timeout)
    }
  },
}
