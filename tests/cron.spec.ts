/**
 * The cron reader behind `/concierge/schedule` with a `cron` field: an operator types five fields, and the panel shows
 * the next run from that. Local time throughout — a schedule that says 07:00 means 07:00 where the machine is.
 */
import { describe, expect, it } from 'vitest'
import { cronNext } from '../src/infra/cron.ts'

/** A local wall-clock instant, so the expectations read like the cron expression does. */
const at = (month: number, day: number, hour: number, minute: number, second = 0): number =>
  new Date(2026, month - 1, day, hour, minute, second).getTime()
const seen = (from: number, expression: string): string => {
  const next = new Date(cronNext(expression, from))
  return `${next.getMonth() + 1}/${next.getDate()} ${String(next.getHours()).padStart(2, '0')}:${String(next.getMinutes()).padStart(2, '0')}`
}

describe('cronNext', () => {
  it('reads a daily time, and moves to tomorrow once today has passed', () => {
    expect(seen(at(11, 22, 6, 0), '0 7 * * *')).toBe('11/22 07:00')
    expect(seen(at(11, 22, 8, 0), '0 7 * * *')).toBe('11/23 07:00')
    // A run exactly on the minute does not fire twice: the next one is tomorrow.
    expect(seen(at(11, 22, 7, 0), '0 7 * * *')).toBe('11/23 07:00')
  })

  it('reads steps, lists and ranges', () => {
    expect(seen(at(11, 22, 6, 1), '*/15 * * * *')).toBe('11/22 06:15')
    expect(seen(at(11, 22, 6, 1), '0,30 9-17 * * *')).toBe('11/22 09:00')
    expect(seen(at(11, 22, 6, 1), '5 6 * * *')).toBe('11/22 06:05')
  })

  it('keeps weekdays: Saturday rolls to Monday for a workday rule', () => {
    // 2026-11-21 is a Saturday, 2026-11-23 the Monday after it.
    expect(seen(at(11, 21, 8, 0), '0 7 * * 1-5')).toBe('11/23 07:00')
    // Sunday is both 0 and 7.
    expect(seen(at(11, 21, 8, 0), '0 7 * * 0')).toBe('11/22 07:00')
    expect(seen(at(11, 21, 8, 0), '0 7 * * 7')).toBe('11/22 07:00')
  })

  it('reads a day-of-month rule and skips short months', () => {
    expect(seen(at(11, 15, 12, 0), '0 0 1 * *')).toBe('12/1 00:00')
  })

  it('refuses expressions it cannot read, instead of scheduling something that never fires', () => {
    expect(() => cronNext('0 7 * *')).toThrow(/5 段/)
    expect(() => cronNext('99 * * * *')).toThrow(/超出范围/)
    expect(() => cronNext('*/0 * * * *')).toThrow(/步长/)
    expect(() => cronNext('0 7 32 * *')).toThrow(/超出范围/)
    expect(() => cronNext('5, * * * *')).toThrow(/格式不对/)
    expect(() => cronNext('-5 * * * *')).toThrow(/格式不对/)
    expect(() => cronNext('1/2/3 * * * *')).toThrow(/格式不对/)
    expect(() => cronNext('1-5-9 * * * *')).toThrow(/格式不对/)
    expect(() => cronNext('0 7 * * *', Number.NaN)).toThrow(/无效/)
  })

  it('resolves Feb 29 across leap years and rejects impossible dates without stalling', () => {
    const start = Date.now()
    const leap = new Date(cronNext('0 9 29 2 *', at(3, 1, 0, 0)))
    expect(leap.getFullYear()).toBe(2028)
    expect(leap.getMonth() + 1).toBe(2)
    expect(leap.getDate()).toBe(29)
    expect(() => cronNext('0 0 31 2 *', at(1, 1, 0, 0))).toThrow(/没有触发时间/)
    expect(Date.now() - start).toBeLessThan(200)
  })
})

