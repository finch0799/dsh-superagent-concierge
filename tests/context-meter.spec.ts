/**
 * The context meter's arithmetic: which counters make up a prompt, which step an anchor comes from, and what a compaction
 * does to an estimate. Written against the projection alone, since every rule here is one the Session log cannot check for us.
 */
import { describe, expect, it } from 'vitest'
import { ContextMeter, DRIFT, promptTokens } from '../src/app/context-meter.ts'

/** One event as the meter reads it. */
const at = (seq: number, type: string, data: Record<string, unknown> = {}) => ({ seq, type, time: Date.UTC(2026, 0, 1) + seq, data })
const step = (seq: number, prompt: number, output: number, extra: Record<string, number> = {}) =>
  at(seq, 'assistant/message', { usage: { inputTokens: prompt, outputTokens: output, ...extra } })
const meter = () => new ContextMeter()

describe('the prompt a usage record names', () => {
  it('adds the disjoint counters, so a cached prompt is not under-counted', () => {
    // DSH guarantees these are mutually exclusive: `inputTokens` is the uncached part only.
    expect(promptTokens({ inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 500 })).toBe(10500)
  })

  it('reads a record without cache counters as the uncached prompt it is', () => {
    expect(promptTokens({ inputTokens: 1200, outputTokens: 80 })).toBe(1200)
  })

  it('returns nothing for a record that reported no counter at all, which is not a measured zero', () => {
    expect(promptTokens(undefined)).toBeUndefined()
    expect(promptTokens({ outputTokens: 5 })).toBeUndefined()
  })

  it('ignores a counter that cannot be a token count', () => {
    expect(promptTokens({ inputTokens: 100, cacheReadTokens: -5 })).toBe(100)
    expect(promptTokens({ inputTokens: 100, cacheWriteTokens: Number.NaN })).toBe(100)
  })
})

describe('the context a Session carries', () => {
  it('anchors on one step, not on the sum of a turn\'s steps', () => {
    const m = meter()
    // Three steps of one turn, each reporting a growing prompt: summing them would triple the reading.
    m.observe('s', step(1, 10_000, 100))
    m.observe('s', step(2, 10_400, 100))
    m.observe('s', step(3, 10_800, 200))
    expect(m.snapshot('s')).toMatchObject({ promptTokens: 10_800, outputTokens: 200, usedTokens: 11_000, confidence: 'measured' })
  })

  it('adds what arrived after the anchor as an estimate, at two characters a token', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observe('s', at(2, 'user/message', { text: 'x'.repeat(2_000) }))
    m.observe('s', at(3, 'tool/result', { content: [{ type: 'text', text: 'y'.repeat(1_000) }] }))
    const reading = m.snapshot('s')!
    expect(reading.pendingChars).toBe(3_000)
    expect(reading.promptTokens).toBe(10_000 + 1_500)
    expect(reading.usedTokens).toBe(10_000 + 1_500 + 100)
  })

  it('counts a tool call\'s arguments, which is where a transcript actually grows', () => {
    const m = meter()
    m.observe('s', step(1, 1_000, 10))
    m.observe('s', at(2, 'tool/result', { content: [{ type: 'tool_call', arguments: 'z'.repeat(4_000) }] }))
    expect(m.snapshot('s')!.pendingChars).toBe(4_000)
  })

  it('restarts the estimate at a measured step, because that prompt already contained everything before it', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observe('s', at(2, 'user/message', { text: 'x'.repeat(2_000) }))
    m.observe('s', step(3, 11_000, 50))
    expect(m.snapshot('s')).toMatchObject({ promptTokens: 11_000, pendingChars: 0, confidence: 'measured' })
  })

  it('counts what a caller handed the Session before it became an event', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    // A hand-off injected just before the archive responds: no `user/message` event exists yet, but the next request carries it.
    m.observePending('s', 2_000, 'handoff-2')
    expect(m.snapshot('s')!.pendingChars).toBe(2_000)
    expect(m.snapshot('s')!.promptTokens).toBe(11_000)
  })

  it('clears the pending figure at a measured step, so it cannot grow forever', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observePending('s', 2_000, 'notice-1')
    m.observe('s', step(2, 12_000, 50))
    expect(m.snapshot('s')).toMatchObject({ promptTokens: 12_000, pendingChars: 0 })
    // A second delivery after the anchor counts on its own, not on top of the first.
    m.observePending('s', 1_000, 'notice-2')
    expect(m.snapshot('s')!.pendingChars).toBe(1_000)
  })

  it('does not count one delivery twice when it is retried under the same id', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observePending('s', 2_000, 'notice-1')
    m.observePending('s', 2_000, 'notice-1')
    expect(m.snapshot('s')!.pendingChars).toBe(2_000)
  })

  it('hands a delivery over to the event that it becomes, rather than counting both', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observePending('s', 2_000, 'm-1')
    // The same message arriving as a `user/message`: its own pending figure is replaced by the event's characters.
    m.observe('s', at(2, 'user/message', { id: 'm-1', text: 'x'.repeat(2_000) }))
    expect(m.snapshot('s')!.pendingChars).toBe(2_000)
  })

  it('says a reading is estimated when anything is pending, so a caller can tell it from a measurement', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    expect(m.snapshot('s')!.confidence).toBe('measured')
    m.observe('s', at(2, 'user/message', { text: 'x'.repeat(200) }))
    expect(m.snapshot('s')!.confidence).toBe('estimated')
  })

  it('does not count a replacement system message as an increment, which would double the floor', () => {
    const m = meter()
    m.observe('s', step(1, 50_000, 100))
    // A prompt change replaces the whole system message: its characters are not new content on top of the prompt.
    m.observe('s', at(2, 'system/message', { text: 'y'.repeat(50_000), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }))
    expect(m.snapshot('s')!.pendingChars).toBe(0)
  })

  it('takes the tokens a compaction removed off the anchor, since its prompt still contains them', () => {
    const m = meter()
    m.observe('s', step(1, 50_000, 100))
    m.observe('s', at(2, 'compaction/summary', { shadowedTokenCount: 40_000 }))
    // The summary that follows is an ordinary increment, so the new text is added without this module guessing its size.
    m.observe('s', at(3, 'user/message', { text: 'z'.repeat(1_000) }))
    const reading = m.snapshot('s', 10_000)!
    expect(reading.promptTokens).toBe(50_000 - 40_000 + 500)
    expect(reading.confidence).toBe('post-compaction')
  })

  it('skips an interrupted message rather than anchoring on an empty one', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observe('s', at(2, 'assistant/message', { usage: { inputTokens: 0, outputTokens: 0 }, interrupted: true }))
    expect(m.snapshot('s')).toMatchObject({ promptTokens: 10_000, confidence: 'measured', anchorSeq: 1 })
  })

  it('starts cold, from the floor every request pays, when the Session has not run a step yet', () => {
    const m = meter()
    m.observe('s', at(1, 'user/message', { text: 'x'.repeat(1_000) }))
    // 59,000 characters of static prompt and tool schemas, which is the floor before any history.
    expect(m.snapshot('s', 59_000)).toMatchObject({ confidence: 'cold', pendingChars: 1_000 })
    expect(m.snapshot('s', 59_000)!.usedTokens).toBe(Math.round(60_000 / 2))
  })

  it('ignores a replayed event at or before the watermark', () => {
    const m = meter()
    m.observe('s', step(5, 10_000, 100))
    m.observe('s', step(3, 1, 1))
    expect(m.snapshot('s')).toMatchObject({ promptTokens: 10_000 })
  })

  it('reads nothing for a Session it never saw and was given no floor, rather than pretending it is empty', () => {
    expect(meter().snapshot('nobody')).toBeUndefined()
  })

  it('reads the floor for a Session that has written no event yet, which is a generation that just started', () => {
    // The Session created by an archive has no events until its first turn. Answering nothing here would hide the reading on
    // exactly the generation a person just opened.
    expect(meter().snapshot('fresh', 59_000)).toMatchObject({ confidence: 'cold', usedTokens: Math.round(59_000 / 2), pendingChars: 0 })
  })

  it('forgets a Session it clears, so a later reading starts cold', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.clear('s')
    expect(m.snapshot('s')).toBeUndefined()
    expect(m.ids()).toEqual([])
  })

  it('keeps cumulative compaction/summary count across measured steps while resetting confidence to measured', () => {
    const m = meter()
    m.observe('s', step(1, 50_000, 100))
    m.observe('s', at(2, 'compaction/summary', { shadowedTokenCount: 30_000 }))
    expect(m.snapshot('s')).toMatchObject({ compactions: 1, confidence: 'post-compaction' })
    // The model call right after compaction settles confidence back to measured, but the cumulative summary count stays.
    m.observe('s', step(3, 22_000, 80))
    expect(m.snapshot('s')).toMatchObject({ compactions: 1, confidence: 'measured' })
    // A single tool-result prune adjusts shadowed tokens without counting as a full lossy summary.
    m.observe('s', at(4, 'compaction/prune', { shadowedTokenCount: 2_000 }))
    expect(m.snapshot('s')).toMatchObject({ compactions: 1, confidence: 'post-compaction' })
    m.observe('s', at(5, 'compaction/summary', { shadowedTokenCount: 10_000 }))
    m.observe('s', step(6, 14_000, 50))
    expect(m.snapshot('s')).toMatchObject({ compactions: 2, confidence: 'measured' })
  })

  it('ignores replacement system/message carrying top-level event.surfaceOp and cold-start system/message', () => {
    const m = meter()
    m.observe('s', { seq: 0, type: 'system/message', time: Date.UTC(2026, 0, 1), data: { text: 'p'.repeat(40_000) }, surfaceOp: 'append' })
    expect(m.snapshot('s', 40_000)).toMatchObject({ confidence: 'cold', pendingChars: 0, usedTokens: 20_000 })
    m.observe('s', step(1, 20_000, 100))
    m.observe('s', {
      seq: 2,
      type: 'system/message',
      time: Date.UTC(2026, 0, 1) + 2,
      data: { message: { content: [{ type: 'text', text: 'p'.repeat(40_000) }] } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
    })
    expect(m.snapshot('s')!.pendingChars).toBe(0)
  })
})

describe('calibration: the estimate against the measurement', () => {
  it('compares the prediction made from the previous anchor with the prompt the model then reported', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 100))
    m.observe('s', at(2, 'user/message', { text: 'x'.repeat(2_000) }))
    // The next request measures 11_100: the prediction was 10_100 + 1_000 = 11_100.
    m.observe('s', step(3, 11_100, 50))
    expect(m.calibration('s')).toMatchObject({ drift: 0, last: { predicted: 11_100, measured: 11_100 } })
  })

  it('counts a run of far-off readings, and resets the run at the first one that is close', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 0))
    // Predicted 10_000, measured 20_000: off by 100%, which is drift.
    m.observe('s', step(2, 20_000, 0))
    expect(m.calibration('s')!.drift).toBe(1)
    m.observe('s', step(3, 30_000, 0))
    expect(m.calibration('s')!.drift).toBe(2)
    // Predicted 30_000, measured 30_000: close, so the run ends.
    m.observe('s', step(4, 30_000, 0))
    expect(m.calibration('s')!.drift).toBe(0)
  })

  it('does not count the first measured step as drift, because there was no prediction to be wrong', () => {
    const m = meter()
    m.observe('s', step(1, 40_000, 10))
    expect(m.calibration('s')).toMatchObject({ drift: 0 })
  })

  it('treats an error just under the threshold as noise', () => {
    const m = meter()
    m.observe('s', step(1, 10_000, 0))
    m.observe('s', step(2, 10_000 * (1 + DRIFT / 2), 0))
    expect(m.calibration('s')!.drift).toBe(0)
  })
})
