import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, formatToolArgumentFailure } from '../lib/index.js'

const INVALID_TOOL_ARGUMENTS = 'INVALID_TOOL_ARGUMENTS'

function buildFailure({
  tool = 'compress',
  problem = "Expected ',' or '}' after property value in JSON at position 42 (line 1 column 43)",
  raw = '{"a": 1}',
  includeArguments = true,
} = {}) {
  const head = `Tool call "${tool}": ${problem}`
  return includeArguments ? `${head}\n\nReceived arguments:\n${raw}` : head
}

function createHarness() {
  let handler
  let options
  const warnings = []
  const ctx = {
    logger: {
      warn: (...args) => { warnings.push(args) },
    },
    on(name, registered, registeredOptions) {
      assert.equal(name, 'agent/request-error')
      handler = registered
      options = registeredOptions
      return () => {}
    },
  }
  return {
    ctx,
    get handler() { return handler },
    get options() { return options },
    warnings,
  }
}

function createSession() {
  const events = []
  return {
    events,
    surface: { nodes: [] },
    append(type, data, intent) {
      const event = { seq: events.length + 1, type, data, ...intent }
      events.push(event)
      if (intent?.surfaceOp === 'append') this.surface.nodes.push(event.seq)
      return event
    },
  }
}

test('formats a DeepSeek JSON.parse failure without echoing huge arguments', () => {
  const prefix = 'A'.repeat(5000)
  const suffix = 'B'.repeat(5000)
  const raw = `${prefix}"OUCH"${suffix}`
  const position = prefix.length
  const failure = buildFailure({
    problem: `Expected ',' or '}' after property value in JSON at position ${position} (line 1 column ${position + 1})`,
    raw,
  })

  const { text, summary } = formatToolArgumentFailure(failure)

  assert.match(text, /^\[Harness feedback\]/)
  assert.match(text, /Tool: compress/)
  assert.match(text, new RegExp(`position ${position}`))
  assert.match(text, /The tool did not run/)
  assert.ok(text.includes(`${'A'.repeat(60)}"OUCH"${'B'.repeat(60)}`))
  assert.ok(!text.includes(raw))
  assert.ok(text.length < 2500)
  assert.ok(text.includes('\\"'))
  assert.ok(text.includes('\\\\'))
  assert.ok(summary.length <= 120)
  assert.equal(summary, 'Invalid JSON arguments for compress')
})

test('formats a non-object JSON rejection with the raw value', () => {
  const { text } = formatToolArgumentFailure(buildFailure({
    tool: 'edit',
    problem: 'Tool arguments must be a JSON object',
    raw: '["not", "an", "object"]',
  }))

  assert.match(text, /Tool: edit/)
  assert.match(text, /Tool arguments must be a JSON object/)
  assert.match(text, /\["not", "an", "object"\]/)
})

test('falls back when the adapter message has no tool prefix or marker', () => {
  const withoutMarker = formatToolArgumentFailure('Something went wrong')
  assert.match(withoutMarker.text, /JSON error: Something went wrong/)
  assert.equal(withoutMarker.summary, 'Invalid JSON tool arguments')

  const withPrefix = formatToolArgumentFailure('Tool call "x": boom')
  assert.match(withPrefix.text, /Tool: x/)
  assert.match(withPrefix.text, /JSON error: boom/)
})

test('bounds the one-line summary for very long tool names', () => {
  const tool = 'very-long-tool-name-'.repeat(20)
  const { summary } = formatToolArgumentFailure(buildFailure({ tool }))
  assert.ok(summary.length <= 120)
})

test('registers first, appends feedback, deduplicates identical failures, and appends new failures', async () => {
  const harness = createHarness()
  apply(harness.ctx)

  assert.equal(typeof harness.handler, 'function')
  assert.equal(harness.options.prepend, true)

  const session = createSession()
  const signal = new AbortController().signal
  const first = {
    agent: { session },
    failure: {
      code: INVALID_TOOL_ARGUMENTS,
      message: buildFailure({ raw: '{"a": 1}' }),
    },
    signal,
  }

  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'retry' }
  }

  assert.deepEqual(await harness.handler(first, next), { kind: 'retry' })
  assert.equal(nextCalls, 1)
  assert.equal(session.events.length, 1)

  const notice = session.events[0]
  assert.equal(notice.type, 'user/message')
  assert.equal(notice.surfaceOp, 'append')
  assert.equal(notice.data.role, 'user')
  assert.equal(notice.data.source.kind, 'tool-argument-feedback')
  assert.equal(notice.data.source.form, 'notice')
  assert.ok(notice.data.source.summary.length <= 120)
  assert.equal(notice.data.content.length, 1)
  assert.equal(notice.data.content[0].type, 'text')

  // The same failure text is already in the model-visible history: do not pile it up.
  await harness.handler(first, next)
  assert.equal(session.events.length, 1)
  assert.equal(nextCalls, 2)

  // A different failure gets its own notice.
  const second = {
    ...first,
    failure: {
      code: INVALID_TOOL_ARGUMENTS,
      message: buildFailure({
        problem: 'Bad escaped character in JSON at position 3 (line 1 column 4)',
        raw: '{"b": 2}',
      }),
    },
  }
  await harness.handler(second, next)
  assert.equal(session.events.length, 2)
  assert.match(session.events[1].data.content[0].text, /Bad escaped character/)

  // If a compaction removed the previous notice, the same failure is appended again.
  session.surface.nodes.length = 0
  await harness.handler(first, next)
  assert.equal(session.events.length, 3)

  assert.equal(nextCalls, 4)
})

test('does not add feedback for aborted requests or other error codes', async () => {
  const harness = createHarness()
  apply(harness.ctx)
  const session = createSession()
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'retry' }
  }

  const aborted = new AbortController()
  aborted.abort()
  await harness.handler({
    agent: { session },
    failure: {
      code: INVALID_TOOL_ARGUMENTS,
      message: buildFailure(),
    },
    signal: aborted.signal,
  }, next)

  await harness.handler({
    agent: { session },
    failure: {
      code: 'RATE_LIMIT',
      message: 'slow down',
    },
    signal: new AbortController().signal,
  }, next)

  assert.equal(session.events.length, 0)
  assert.equal(nextCalls, 2)
})

test('does not suppress the retry when appending the notice fails', async () => {
  const harness = createHarness()
  apply(harness.ctx)
  const session = {
    surface: { nodes: [] },
    append() {
      throw new Error('session is read-only')
    },
  }
  let nextCalls = 0
  const result = await harness.handler({
    agent: { session },
    failure: {
      code: INVALID_TOOL_ARGUMENTS,
      message: buildFailure(),
    },
    signal: new AbortController().signal,
  }, async () => {
    nextCalls += 1
    return { kind: 'retry' }
  })

  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(nextCalls, 1)
  assert.equal(harness.warnings.length, 1)
})
