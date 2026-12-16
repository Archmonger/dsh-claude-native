/**
 * Loopback OpenAI Chat Completions endpoint backed by the Claude Native core
 * adapter. The outer adapter sends DSH requests here through the host's
 * `globalThis.fetch`, so request middleware sees a standard wire request and
 * can rewrite/compact it before this server converts the result into Claude's
 * native prompt/tool loop.
 *
 * @module dsh-claude-native/mtm-server
 */

import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { llmError } from './errors.js'
import {
  OpenAiStreamEncoder,
  aggregateChunks,
  wireToDshOptions,
} from './openai-wire.js'

const MAX_REQUEST_BYTES = 64 * 1024 * 1024

export class WireServer {
  #server
  #origin
  #starting
  #core
  #token
  #log
  #active = 0
  #closing = false
  #closed = false
  #closePromise

  constructor({ core, log }) {
    if (core === undefined || core === null) throw new Error('wire server requires a core adapter')
    this.#core = core
    this.#log = log
    this.#token = randomBytes(32).toString('hex')
  }

  get origin() {
    return this.#origin
  }

  get token() {
    return this.#token
  }

  /** Requests currently being served (including active SSE streams). */
  get activeRequests() {
    return this.#active
  }

  async ensure() {
    if (this.#closing || this.#closed) {
      throw llmError('Claude wire server is shutting down', 'PROVIDER_ERROR')
    }
    if (this.#origin !== undefined) return this.#origin
    if (this.#starting === undefined) {
      this.#starting = new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
          void this.#handle(req, res)
        })
        server.on('clientError', (_error, socket) => socket.destroy())
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          if (this.#closing || this.#closed) {
            server.close()
            server.closeAllConnections?.()
            this.#starting = undefined
            reject(llmError('Claude wire server is shutting down', 'PROVIDER_ERROR'))
            return
          }
          const address = server.address()
          if (address === null || typeof address === 'string') {
            server.close()
            reject(new Error('Claude wire server did not bind a TCP port'))
            return
          }
          this.#server = server
          this.#origin = `http://127.0.0.1:${address.port}`
          server.unref?.()
          resolve(this.#origin)
        })
      })
    }
    try {
      return await this.#starting
    } catch (error) {
      this.#starting = undefined
      throw error
    }
  }

  /**
   * Stop listening and wait for in-flight requests to finish normally.
   * Existing SSE streams are allowed to complete; `closeAllConnections` is
   * only called once no request is active, so an HMR reload cannot truncate
   * an in-progress chat turn.
   */
  async close() {
    if (this.#closed) return
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closing = true
    this.#closePromise = (async () => {
      try {
        await this.#starting
      } catch {
        // Startup failed or the server is already shutting down.
      }
      const server = this.#server
      if (server !== undefined) {
        await new Promise((resolve) => {
          server.close(() => resolve())
          server.closeIdleConnections?.()
          this.#maybeCloseAll()
        })
      }
      this.#server = undefined
      this.#origin = undefined
      this.#starting = undefined
      this.#closing = false
      this.#closed = true
    })()
    return this.#closePromise
  }

  #maybeCloseAll() {
    if (!this.#closing || this.#active > 0) return
    const server = this.#server
    server?.closeIdleConnections?.()
    server?.closeAllConnections?.()
  }

  async #handle(req, res) {
    this.#active += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.#active -= 1
      this.#maybeCloseAll()
    }
    res.once('close', release)
    try {
      const url = new URL(req.url ?? '/', this.#origin ?? 'http://127.0.0.1')
      if (url.pathname !== '/v1/chat/completions') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      const authorization = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization
      if (authorization !== `Bearer ${this.#token}`) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized')
        return
      }

      const chunks = []
      let total = 0
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buffer.length
        if (total > MAX_REQUEST_BYTES) {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('request body too large')
          return
        }
        chunks.push(buffer)
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'invalid JSON request body', type: 'invalid_request_error' } }))
        return
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'request body must be a JSON object', type: 'invalid_request_error' } }))
        return
      }

      const controller = new AbortController()
      const onClose = () => {
        if (!res.writableEnded) controller.abort()
      }
      res.on('close', onClose)
      req.on('aborted', () => controller.abort())

      const options = wireToDshOptions(body, req.headers, controller.signal)
      const model = options.model ?? ''
      if (body.stream === false) {
        const chunksOut = []
        try {
          for await (const chunk of this.#core.stream(options)) chunksOut.push(chunk)
        } catch (error) {
          if (controller.signal.aborted) {
            res.destroy()
            return
          }
          this.#fail(res, error)
          return
        }
        if (controller.signal.aborted) return
        const response = aggregateChunks(chunksOut, model)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(response))
        return
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()
      const encoder = new OpenAiStreamEncoder(model)
      try {
        for await (const chunk of this.#core.stream(options)) {
          if (controller.signal.aborted) break
          const event = encoder.push(chunk)
          if (event.length > 0) res.write(event)
        }
        if (!controller.signal.aborted) {
          const last = encoder.finish()
          if (last.length > 0) res.write(last)
        }
        res.end()
      } catch (error) {
        if (controller.signal.aborted) {
          res.destroy()
          return
        }
        this.#log?.debug?.('claude-native: wire stream failed: %s', error?.message ?? error)
        const payload = error?.failure !== undefined
          ? { error: error.failure }
          : { error: { message: error?.message ?? String(error), code: error?.code ?? 'PROVIDER_ERROR' } }
        res.write(`data: ${JSON.stringify(payload)}\n\n`)
        res.end('data: [DONE]\n\n')
      } finally {
        res.off('close', onClose)
      }
    } catch (error) {
      this.#log?.debug?.('claude-native: wire server request failed: %s', error?.message ?? error)
      if (!res.headersSent) this.#fail(res, error)
      else res.end()
    }
  }

  #fail(res, error) {
    if (res.headersSent) {
      res.end()
      return
    }
    const failure = error?.failure !== undefined
      ? error.failure
      : { message: error?.message ?? String(error), code: error?.code ?? 'PROVIDER_ERROR' }
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: failure }))
  }
}

export { llmError }
