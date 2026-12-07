/**
 * The errors a caller can act on carry a machine-readable code, not only a message. The panel localizes the code and an
 * integration can branch on it, so a route that throws a bare `Error` with prose is a route no client can handle
 * programmatically. These assert the codes the chat entry's write path can produce.
 */
import { describe, expect, it } from 'vitest'
import { UserError } from '../src/core/errors.ts'

/** The codes the send route throws, with values that make each message concrete. */
const CASES = [
  { code: 'unknownConversation', values: { conversation: 'ch-nope' }, missing: true, expect: 'ch-nope' },
  { code: 'generationArchived', values: { epoch: '1', current: '2' }, missing: false, expect: '1' },
  { code: 'generationInvalid', values: { value: '1.5' }, missing: false, expect: '1.5' },
  { code: 'archiving', values: {}, missing: false, expect: 'archived' },
] as const

describe('an error a caller can act on', () => {
  for (const { code, values, missing, expect: needle } of CASES) {
    it(`carries the code ${code} and fills its message from the values`, () => {
      const error = new UserError(code, values as Record<string, string>)
      // The code is what a panel localizes and an integration branches on; the message is for a person reading a log.
      expect(error.code).toBe(code)
      expect(error.message.toLowerCase()).toContain(needle.toLowerCase())
      expect(error.missing).toBe(missing)
    })
  }

  it('marks a missing conversation as a not-found, so the route answers 404 rather than 400', () => {
    // `missing` decides the status code: a topic that does not exist is not a malformed request.
    expect(new UserError('unknownConversation', { conversation: 'x' }).missing).toBe(true)
    expect(new UserError('generationArchived', { epoch: '1', current: '2' }).missing).toBe(false)
  })
})
