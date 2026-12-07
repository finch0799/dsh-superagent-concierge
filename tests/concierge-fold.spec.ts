/**
 * The rule that keeps the "needs a person" group scannable: approvals first, a fixed window, a footer only when it hides
 * more than one row, and a focused row that never folds away under someone's hands.
 */
import { describe, expect, it } from 'vitest'
import { NEEDS_CAP, needsFold } from '../src/concierge-fold.ts'

/** Ten rows, keyed `r0`..`r9`, with the ones named in `approvals` marked as approvals. */
const rows = (count: number, approvals: number[] = []) =>
  Array.from({ length: count }, (_, i) => ({ key: `r${i}`, approval: approvals.includes(i) }))

describe('needsFold', () => {
  it('shows a short group whole, with no footer', () => {
    const fold = needsFold(rows(NEEDS_CAP))
    expect(fold.visible).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
    expect(fold.hidden).toBe(0)
  })

  it('folds the rest behind a footer once the window is exceeded', () => {
    const fold = needsFold(rows(8))
    expect(fold.visible).toHaveLength(NEEDS_CAP)
    expect(fold.hidden).toBe(3)
    expect(fold.ordered).toHaveLength(8)
  })

  it('shows the leftover row rather than a footer for it', () => {
    // The control costs more attention than the row it hides, so a group of six shows six.
    const fold = needsFold(rows(NEEDS_CAP + 1))
    expect(fold.visible).toHaveLength(NEEDS_CAP + 1)
    expect(fold.hidden).toBe(0)
  })

  it('puts an approval first even when it sorts last', () => {
    const fold = needsFold(rows(8, [7]))
    expect(fold.ordered[0]).toBe('r7')
    expect(fold.visible[0]).toBe('r7')
  })

  it('sorts approvals first but still caps the list', () => {
    // Approvals sort first, but they do not raise the window: a queue of unanswered questions is exactly when the
    // group would stop being scannable, so the cap holds and the footer covers the rest.
    const fold = needsFold(rows(10, [0, 1, 2, 3, 4, 5, 6]))
    expect(fold.visible.slice(0, NEEDS_CAP)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
    expect(fold.hidden).toBe(5)
  })

  it('keeps a row that holds focus, so a row sorting above it cannot take the control away', () => {
    const fold = needsFold(rows(8), { focusedKey: 'r7' })
    expect(fold.visible).toContain('r7')
    expect(fold.hidden).toBe(2)
  })

  it('shows everything when the group was opened', () => {
    const fold = needsFold(rows(8), { expanded: true })
    expect(fold.visible).toHaveLength(8)
    expect(fold.hidden).toBe(0)
  })

  it('has nothing to show, and nothing to hide, for an empty group', () => {
    expect(needsFold([])).toEqual({ ordered: [], visible: [], hidden: 0 })
  })
})
