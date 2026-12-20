/**
 * Tool-argument feedback for DeepSeek Harness.
 *
 * Invalid tool-call JSON is rejected before any tool runs. The built-in retry
 * plugin then re-sends the same model-visible history, so the model never
 * learns why its call failed. This plugin appends a synthetic user notice
 * describing the rejection. The agent loop rebuilds the request from the
 * session surface before the next attempt, so the model sees the notice and
 * can correct its JSON.
 *
 * No DeepSeek Harness package is imported: the plugin uses only the public
 * `agent/request-error` waterfall and the Session API.
 */

import { randomUUID } from 'node:crypto'

export const name = 'tool-arg-feedback'

const INVALID_TOOL_ARGUMENTS = 'INVALID_TOOL_ARGUMENTS'
const ARGUMENTS_MARKER = '\n\nReceived arguments:\n'
const FEEDBACK_SOURCE = 'tool-argument-feedback'
const MAX_SUMMARY_CHARS = 120
const MAX_PROBLEM_CHARS = 1200
const MAX_EXCERPT_CHARS = 360
const EXCERPT_RADIUS = 180

/** Bound a string to a character budget, marking the cut with an ellipsis. */
function clip(text, maxChars) {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

/** Split the adapter's failure message into its head and raw arguments tail. */
function splitFailureMessage(message) {
  const text = typeof message === 'string' ? message : ''
  const markerIndex = text.indexOf(ARGUMENTS_MARKER)
  if (markerIndex === -1) return { head: text.trim(), rawArguments: '' }
  return {
    head: text.slice(0, markerIndex).trim(),
    rawArguments: text.slice(markerIndex + ARGUMENTS_MARKER.length),
  }
}

/** Read the tool name and the adapter's reason from the head of the message. */
function parseHead(head) {
  const prefixed = /^Tool call "([^"]+)":\s*([\s\S]*)$/.exec(head)
  if (prefixed !== null) {
    return {
      toolName: prefixed[1],
      problem: prefixed[2].trim() || 'Tool arguments were rejected.',
    }
  }
  const loose = /Tool call "([^"]+)"/.exec(head)
  return {
    toolName: loose?.[1],
    problem: head.trim() || 'Tool arguments were rejected.',
  }
}

/** Extract the character position reported by JSON.parse, when present. */
function parsePosition(problem) {
  const match = /\bposition (\d+)\b/.exec(problem)
  if (match === null) return undefined
  const position = Number(match[1])
  return Number.isSafeInteger(position) ? position : undefined
}

/** Show a bounded window around the failure position instead of the full arguments. */
function excerptArguments(rawArguments, position) {
  if (rawArguments.length === 0) return ''
  if (position !== undefined && position >= 0 && position <= rawArguments.length) {
    const start = Math.max(0, position - EXCERPT_RADIUS)
    const end = Math.min(rawArguments.length, position + EXCERPT_RADIUS)
    return `${start > 0 ? '…' : ''}${rawArguments.slice(start, end)}${end < rawArguments.length ? '…' : ''}`
  }
  if (rawArguments.length <= MAX_EXCERPT_CHARS) return rawArguments
  return `${rawArguments.slice(0, MAX_EXCERPT_CHARS - 1)}…`
}

/**
 * Build the model-facing notice and its one-line summary from a failure message.
 * @param {string} failureMessage - \`LlmFailure.message\` from the adapter.
 * @returns {{ text: string, summary: string }}
 */
export function formatToolArgumentFailure(failureMessage) {
  const { head, rawArguments } = splitFailureMessage(failureMessage)
  const { toolName, problem } = parseHead(head)
  const position = parsePosition(problem)
  const excerpt = excerptArguments(rawArguments, position)

  const lines = [
    '[Harness feedback] Your previous tool call was rejected before execution because its arguments were not an acceptable JSON object.',
    '',
  ]
  if (toolName !== undefined) lines.push(`Tool: ${toolName}`)
  lines.push(`JSON error: ${clip(problem, MAX_PROBLEM_CHARS)}`)

  if (excerpt.length > 0) {
    const label = position !== undefined
      ? `near position ${position}`
      : 'from the start of the received arguments'
    lines.push('', `Received arguments ${label}:`, '~~~~text', excerpt, '~~~~')
  }

  lines.push(
    '',
    'The tool did not run, so this call made no changes.',
    'Re-issue the call with valid JSON. Escape every ASCII double quote inside a JSON string as \\" and every literal backslash as \\\\. Keep the intended content; if the arguments are too large, split the work into smaller tool calls.',
  )

  const summaryBase = toolName === undefined
    ? 'Invalid JSON tool arguments'
    : `Invalid JSON arguments for ${toolName}`
  return {
    text: lines.join('\n'),
    summary: clip(summaryBase, MAX_SUMMARY_CHARS),
  }
}

/** Construct the synthetic user message appended to the session surface. */
function buildFeedbackMessage({ text, summary }) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: FEEDBACK_SOURCE,
      form: 'notice',
      summary,
    },
  }
}

/**
 * Append one notice, skipping an identical notice that is still on the surface.
 * Deduplication keeps a repeated failure from piling up identical text while
 * preserving the prefix of the history for provider-side prompt caching.
 */
function appendFeedback(state, session, failureMessage) {
  const formatted = formatToolArgumentFailure(failureMessage)
  const { text } = formatted
  const previous = state.get(session)
  if (
    previous !== undefined &&
    previous.text === text &&
    session.surface?.nodes?.includes(previous.seq)
  ) {
    return
  }

  const event = session.append(
    'user/message',
    buildFeedbackMessage(formatted),
    { surfaceOp: 'append' },
  )
  state.set(session, { seq: event.seq, text })
}

/**
 * Install the feedback listener before the built-in retry listener.
 * @param {object} ctx - Cordis plugin context.
 */
export function apply(ctx) {
  const lastFeedback = new WeakMap()

  ctx.on('agent/request-error', (payload, next) => {
    const session = payload?.agent?.session
    if (
      payload?.failure?.code === INVALID_TOOL_ARGUMENTS &&
      session !== undefined &&
      !payload.signal?.aborted
    ) {
      try {
        appendFeedback(lastFeedback, session, payload.failure.message)
      } catch (error) {
        try {
          ctx.logger?.warn?.('tool-arg-feedback: could not append feedback: %o', error)
        } catch {
          // A logger failure must never suppress the retry decision.
        }
      }
    }
    return next()
  }, { prepend: true })
}
