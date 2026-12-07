/**
 * Next time a five-field cron expression fires (`分 时 日 月 周`, at minute resolution), strictly after `from`.
 * Supports `*`, numbers, ranges (`1-5`), steps (`*\/15`, `1-5/2`) and lists (`1,3,5`); Sunday is both `0` and `7`.
 * Uses standard Vixie cron semantics when both day-of-month and day-of-week are restricted (either matches) and jumps
 * across non-matching months/days/hours so annual or invalid calendar dates never block the event loop.
 * Throws on anything it cannot read, so a typo comes back as a message instead of a schedule that never fires.
 */
const CRON_PART = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/

export function cronNext(expression: string, from: number = Date.now()): number {
  if (!Number.isFinite(from)) throw new Error('cron 起始时间无效')
  const fields = String(expression).trim().split(/\s+/)
  if (fields.length !== 5) throw new Error('cron 要写成 5 段：分 时 日 月 周（例如 "0 7 * * *"）')
  const parse = (field: string, min: number, max: number, label: string): Set<number> => {
    const out = new Set<number>()
    for (const part of field.split(',')) {
      const match = CRON_PART.exec(part)
      if (!match) throw new Error(`${label}格式不对：${part || '(空)'}`)
      const range = match[1]!
      const stepText = match[2]
      const step = stepText === undefined ? 1 : Number(stepText)
      if (!Number.isInteger(step) || step < 1) throw new Error(`${label}的步长不对：${part}`)
      let lo = min
      let hi = max
      if (range !== '*') {
        const bounds = range.split('-')
        lo = Number(bounds[0])
        hi = bounds[1] === undefined ? (stepText === undefined ? lo : max) : Number(bounds[1])
        if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
          throw new Error(`${label}的取值超出范围：${part}`)
        }
      }
      for (let value = lo; value <= hi; value += step) out.add(value)
    }
    if (!out.size) throw new Error(`${label}没有任何取值`)
    return out
  }
  const minutes = parse(fields[0]!, 0, 59, '分')
  const hours = parse(fields[1]!, 0, 23, '时')
  const days = parse(fields[2]!, 1, 31, '日')
  const months = parse(fields[3]!, 1, 12, '月')
  const dows = new Set([...parse(fields[4]!, 0, 7, '周')].map(day => day === 7 ? 0 : day))
  const domWild = fields[2] === '*'
  const dowWild = fields[4] === '*'
  const dayMatches = (date: Date): boolean => {
    const domHit = days.has(date.getDate())
    const dowHit = dows.has(date.getDay())
    if (domWild && dowWild) return true
    if (domWild) return dowHit
    if (dowWild) return domHit
    return domHit || dowHit
  }

  const cursor = new Date(from)
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  // Search up to 4 years + 2 days so Feb 29 schedules resolve cleanly in microseconds via coarse jumps.
  const limit = from + (4 * 366 + 2) * 24 * 3600_000
  let guard = 0
  while (cursor.getTime() < limit && guard++ < 100_000) {
    if (!months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }
    if (!dayMatches(cursor)) {
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }
    if (!hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0)
      continue
    }
    if (!minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0)
      continue
    }
    return cursor.getTime()
  }
  throw new Error('cron 在四年内都没有触发时间')
}
