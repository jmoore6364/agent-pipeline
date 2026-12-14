// Talks to the local server. Every call carries the token the server put in the page.

const headers = () => ({ 'x-pipeline-token': window.PIPELINE_TOKEN, 'Content-Type': 'application/json' })

async function answer(res) {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`)
  return data
}

export const get = (path, params) =>
  fetch(`/api/${path}${params ? `?${new URLSearchParams(params)}` : ''}`, { headers: headers() }).then(answer)

export const post = (path, body) =>
  fetch(`/api/${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(body || {}) }).then(answer)

/**
 * The live event stream. It is read with fetch, not EventSource, because
 * EventSource cannot send the token header. Reconnects by itself.
 * Returns a function that closes it.
 */
export function listen(onEvent, onLink) {
  let closed = false
  let controller

  const connect = async () => {
    while (!closed) {
      controller = new AbortController()
      try {
        const res = await fetch('/api/events', { headers: headers(), signal: controller.signal })
        // A restarted server has a new token, so this page's one is refused: load the page again.
        if (res.status === 403) {
          location.reload()
          return
        }
        if (!res.ok) throw new Error(String(res.status))
        onLink(true)
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += value
          const frames = buffer.split('\n\n')
          buffer = frames.pop()
          for (const frame of frames) {
            const event = frame.match(/^event: (.*)$/m)?.[1]
            const data = frame.match(/^data: (.*)$/m)?.[1]
            if (event && data) onEvent(event, JSON.parse(data))
          }
        }
      } catch {
        // fall through to the retry
      }
      if (closed) return
      onLink(false)
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
  connect()
  return () => {
    closed = true
    controller?.abort()
  }
}
