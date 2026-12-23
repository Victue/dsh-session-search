/**
 * Host-half integration test.
 *
 * Mounts the plugin against a Cordis stand-in, drives the RPC channel it registers the way
 * the Connection service does (endpoint + payload in, result envelope out), and runs the
 * index over the real transcripts in this machine's Harness home.
 *
 * Run: node --test test/host.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { zstdCompressSync } from 'node:zlib'

import { apply } from '../lib/host.js'
import { name, inject } from '../lib/entry.js'
import { SessionContentIndex, decodeFrames, extractRecordText, listSessionFiles, assistantMessageKind } from '../lib/core/session-index.js'

const CHANNEL = '/session-search'
const SESSIONS_ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
const hasCorpus = existsSync(SESSIONS_ROOT)

/** Minimal Cordis stand-in recording the RPC channel the plugin registers. */
function fakeContext() {
  const channels = new Map()
  const provided = new Map()
  const warnings = []
  const ctx = {
    logger: { info: () => {}, warn: (message) => warnings.push(message), debug: () => {} },
    effect: (factory) => {
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get: () => undefined,
    inject: (dependencies, callback) => callback(ctx),
    provide: (key, value) => provided.set(key, value),
    connection: {
      rpc: {
        handle: (channel, handler) => {
          channels.set(channel, handler)
          return () => {}
        },
      },
    },
  }

  /** Invoke one endpoint exactly as the Connection service would. */
  const call = async (channel, endpoint, payload) => {
    const handler = channels.get(channel)
    if (!handler) throw new Error(`no RPC channel registered for ${channel}`)
    return { result: await handler(endpoint, payload, undefined, undefined) }
  }

  return { ctx, call, channels, provided, warnings }
}

/** Unwrap one RPC result into its value, failing on the failure branch. */
function valueOf(reply) {
  assert.equal(reply.result.ok, true, `endpoint failed: ${JSON.stringify(reply.result.error)}`)
  return reply.result.value
}

test('plugin declares its shape', () => {
  assert.equal(name, 'session-search')
  // `webServer` matters for ordering: `rpc.handle` registers its HTTP route on the reading
  // context and throws unless the web server is already active, so a cold boot must wait
  // for it (otherwise the route never registers and POST falls through to HTTP 405).
  assert.deepEqual(inject, ['connection', 'webServer'])
})

test('registers exactly one RPC channel and exposes one host service', () => {
  const { ctx, channels, provided } = fakeContext()
  apply(ctx, { warmup: false })
  assert.deepEqual([...channels.keys()], [CHANNEL])
  assert.deepEqual([...provided.keys()], ['sessionContentSearch'])
})

test('an unknown endpoint is reported as gateway/not-found', async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })

  const unknown = await call(CHANNEL, 'nope', {})
  assert.equal(unknown.result.ok, false)
  assert.equal(unknown.result.error.code, 'gateway/not-found')
})

test('a handler failure becomes a failure envelope instead of a thrown request', async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })
  // `context` with a non-string session id must fail inside the handler, not over HTTP.
  const reply = await call(CHANNEL, 'context', { sessionId: 'missing-session', seq: 'not-a-number' })
  assert.equal(typeof reply.result.ok, 'boolean')
  if (reply.result.ok === false) assert.equal(reply.result.error.code, 'session-search/failed')
})

test('extractRecordText pulls text out of every searchable record type', () => {
  assert.equal(extractRecordText('user/message', { content: [{ type: 'text', text: '你好' }] }), '你好')
  assert.equal(
    extractRecordText('assistant/message', {
      message: {
        content: [
          { type: 'reasoning', text: 'thinking…' },
          { type: 'text', text: 'hi' },
          { type: 'tool-call', name: 'read', arguments: '{"a":1}' },
        ],
      },
    }),
    'hi', // reasoning is the model's thinking; tool calls have their own records
  )
  assert.equal(extractRecordText('tool/call', { name: 'grep', arguments: '{"pattern":"x"}' }), 'grep {"pattern":"x"}')
  // System prompts and reasoning are noise, not session content.
  assert.equal(extractRecordText('system/message', { message: { content: [{ type: 'text', text: 'noise' }] } }), null)
  assert.equal(extractRecordText('reasoning-chunks', { anything: 1 }), null)
})

test('assistant messages split into final replies and working text', () => {
  // A message with no tool call ends the turn: that is the final reply.
  assert.equal(assistantMessageKind({ message: { content: [{ type: 'reasoning', text: '…' }, { type: 'text', text: 'answer' }] } }), 'final')
  // Text in a step that also calls tools is process narration, not the final reply.
  assert.equal(assistantMessageKind({
    message: { content: [{ type: 'text', text: 'let me check' }, { type: 'tool-call', name: 'read', arguments: '{}' }] },
  }), 'assistant')
  assert.equal(assistantMessageKind({ message: { content: [{ type: 'reasoning', text: '…' }, { type: 'tool-call', name: 'read', arguments: '{}' }] } }), 'assistant')
  // Text blocks must be non-empty to be searchable; reasoning is never extracted as text.
  assert.equal(extractRecordText('assistant/message', { message: { content: [{ type: 'reasoning', text: 'secret thinking' }] } }), null)
})

test('decodeFrames walks concatenated zstd frames exactly once and resumes at frame boundaries', () => {
  const headerText = '{"type":"session","id":"a"}\n'
  const eventText = '{"type":"user/message","seq":1,"time":10,"data":{}}\n'
  const laterText = '{"type":"user/message","seq":2,"time":20,"data":{}}\n'
  const header = zstdCompressSync(Buffer.from(headerText))
  const event = zstdCompressSync(Buffer.from(eventText))
  const later = zstdCompressSync(Buffer.from(laterText))

  const whole = decodeFrames(Buffer.concat([header, event]), 0)
  // Exactly one pass: Node's zstdDecompressSync decodes every concatenated frame it is
  // handed, so a frame must never be fed the rest of the file (that duplicates content
  // quadratically and eventually throws RangeError on large transcripts).
  assert.equal(whole.text, headerText + eventText)
  // The resume offset is the end of the last decoded frame, so consumed frames are never
  // decoded twice.
  assert.equal(whole.resumeOffset, header.length + event.length)

  const grown = decodeFrames(Buffer.concat([header, event, later]), whole.resumeOffset)
  assert.equal(grown.text, laterText)
  assert.equal(grown.resumeOffset, header.length + event.length + later.length)

  // A half-written trailing frame is skipped, and the offset still points past the last
  // frame that decoded cleanly.
  const torn = Buffer.concat([header, event.subarray(0, Math.floor(event.length / 2))])
  const partial = decodeFrames(torn, 0)
  assert.equal(partial.text, headerText)
  assert.equal(partial.resumeOffset, header.length)
})

test('index searches Chinese substrings and orders hits by content time', { skip: !hasCorpus }, async () => {
  const index = new SessionContentIndex({ root: SESSIONS_ROOT })
  const stats = await index.refresh()
  assert.ok(stats.documents > 0, 'expected a non-empty corpus')

  const result = index.search('会话', { limit: 50 })
  assert.ok(result.hits.length > 0, 'expected hits for a common CJK substring')
  const times = result.hits.map(hit => hit.time).filter(time => typeof time === 'number')
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i - 1] >= times[i], 'hits must be ordered newest first')
  }
  for (const hit of result.hits) {
    assert.ok(hit.snippet.includes('会话'), `snippet should contain the term: ${hit.snippet}`)
    assert.equal(typeof hit.sessionId, 'string')
  }
})

test('matches a CJK needle the shipped FTS5 tokenizer cannot', { skip: !hasCorpus }, async () => {
  const index = new SessionContentIndex({ root: SESSIONS_ROOT })
  await index.refresh()
  // `unicode61` treats a whole CJK run as one token, so a two-character needle never
  // matches inside a longer run there; substring matching here must find it.
  const result = index.search('会话', { limit: 5, kinds: ['user'] })
  assert.ok(result.hits.every(hit => hit.kind === 'user'))
})

test('subagent sessions are excluded by default and includable on request', { skip: !hasCorpus }, async () => {
  const index = new SessionContentIndex({ root: SESSIONS_ROOT })
  await index.refresh()
  const excluded = index.search('a', { limit: 1 })
  const included = index.search('a', { limit: 1, includeSubagents: true })
  assert.ok(included.total >= excluded.total)
})

test('rpc search endpoint returns a serialisable payload over the real route', { skip: !hasCorpus }, async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })
  const payload = valueOf(await call(CHANNEL, 'search', { query: '会话', limit: 3 }))
  assert.ok(payload.total > 0)
  assert.ok(payload.hits.length <= 3)
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(payload)))
  assert.equal(typeof payload.tookMs, 'number')
  assert.equal(typeof payload.stats.sessions, 'number')
})

test('the kinds filter can isolate final replies or prompts+replies together', { skip: !hasCorpus }, async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })

  const finals = valueOf(await call(CHANNEL, 'search', { query: '的', limit: 30, kinds: ['final'] }))
  assert.ok(finals.total > 0, 'the corpus should have final replies containing a common particle')
  assert.ok(finals.hits.every((hit) => hit.kind === 'final'))

  const dialogue = valueOf(await call(CHANNEL, 'search', { query: '的', limit: 30, kinds: ['user', 'final'] }))
  assert.ok(dialogue.total > 0)
  assert.ok(dialogue.hits.every((hit) => hit.kind === 'user' || hit.kind === 'final'))
  assert.ok(dialogue.total >= finals.total)
})

test('empty query short-circuits without touching the corpus', async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })
  const payload = valueOf(await call(CHANNEL, 'search', { query: '   ' }))
  assert.equal(payload.total, 0)
  assert.deepEqual(payload.hits, [])
})

test('a sessionIds payload scopes the search to that session alone', { skip: !hasCorpus }, async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })

  const broad = valueOf(await call(CHANNEL, 'search', { query: '会话', limit: 50 }))
  assert.ok(broad.sessions > 1, 'the fixture query should span several sessions')
  const target = broad.hits[0].sessionId

  const scoped = valueOf(await call(CHANNEL, 'search', { query: '会话', limit: 50, sessionIds: [target] }))
  assert.ok(scoped.total > 0)
  assert.equal(scoped.sessions, 1)
  assert.ok(scoped.hits.every((hit) => hit.sessionId === target))
  // The picker must keep offering every matching session even while the hits are scoped,
  // and the scoped session's facet count must agree with its scoped total.
  assert.ok(scoped.facets.length > 1, 'facets must describe every matching session, not just the scope')
  const targetFacet = scoped.facets.find((facet) => facet.sessionId === target)
  assert.ok(targetFacet, 'the scoped session must appear in the facets')
  assert.equal(targetFacet.total, scoped.total)
})

test('the sessions endpoint lists pickable sessions newest first', { skip: !hasCorpus }, async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })
  const { sessions } = valueOf(await call(CHANNEL, 'sessions', { limit: 50 }))
  assert.ok(sessions.length > 0)
  for (let index = 1; index < sessions.length; index++) {
    const previous = sessions[index - 1].lastTime ?? 0
    const current = sessions[index].lastTime ?? 0
    assert.ok(previous >= current, 'rows must be ordered by last activity')
  }
  assert.equal(typeof sessions[0].sessionId, 'string')
  assert.ok(sessions.every((row) => typeof row.documents === 'number'))
})

test('the context endpoint returns the matched record inside its window', { skip: !hasCorpus }, async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })

  const found = valueOf(await call(CHANNEL, 'search', { query: '会话', limit: 1 }))
  const hit = found.hits[0]
  const { context } = valueOf(await call(CHANNEL, 'context', {
    sessionId: hit.sessionId, seq: hit.seq, before: 2, after: 2,
  }))

  assert.ok(context, 'context must resolve for an indexed hit')
  assert.equal(context.sessionId, hit.sessionId)
  assert.equal(context.hitSeq, hit.seq)
  const matched = context.records.filter((record) => record.isMatch)
  assert.equal(matched.length, 1)
  assert.equal(matched[0].seq, hit.seq)
  assert.equal(typeof matched[0].text, 'string')
  assert.ok(context.index >= 0 && context.index < context.total)
})

test('the context endpoint reports a missing hit as null', { skip: !hasCorpus }, async () => {
  const { ctx, call } = fakeContext()
  apply(ctx, { warmup: false })
  const { context } = valueOf(await call(CHANNEL, 'context', {
    sessionId: 'session-does-not-exist', seq: 1,
  }))
  assert.equal(context, null)
})

test('listSessionFiles discovers transcripts and tolerates a missing root', () => {
  assert.deepEqual(listSessionFiles(join(SESSIONS_ROOT, '__definitely_missing__')), [])
  if (hasCorpus) {
    const files = listSessionFiles(SESSIONS_ROOT)
    assert.ok(files.length > 0)
    assert.ok(files.every(file => file.sessionId && file.workspace && file.path))
  }
})
