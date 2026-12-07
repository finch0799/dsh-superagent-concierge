/**
 * The page's "needs a person" fold and the module it is generated from must not drift. `assets/concierge.html` is a plain
 * document served to a browser, so it cannot import TypeScript; the rule is written in both places and this test fails if
 * either copy changes alone.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NEEDS_CAP, needsFold } from '../src/concierge-fold.ts'

const page = readFileSync(join(import.meta.dirname, '..', 'assets', 'concierge.html'), 'utf8')

/** The page's copy of the rule, between its markers. The page is checked out with CRLF on Windows. */
function pageCopy(): string {
  const match = /\/\/ __FOLD_START__\r?\n([\s\S]*?)\/\/ __FOLD_END__/.exec(page)
  expect(match, 'the page no longer carries the marked copy of the fold').not.toBeNull()
  return match![1]!.trim()
}

describe('the fold in the page and the module', () => {
  it('states the same cap', () => {
    expect(pageCopy()).toContain(`const NEEDS_CAP = ${NEEDS_CAP}`)
  })

  it('runs the same rule, so a row hidden in one is hidden in the other', () => {
    // The page's copy is a plain function with no imports, so it can be evaluated as it stands.
    const source = `${pageCopy()}\nreturn needsFold`
    const fromPage = new Function(source)() as typeof needsFold
    const rows = Array.from({ length: 9 }, (_, i) => ({ key: `r${i}`, approval: i === 8 }))
    for (const options of [{}, { expanded: true }, { focusedKey: 'r6' }]) {
      expect(fromPage(rows, options), JSON.stringify(options)).toEqual(needsFold(rows, options))
    }
  })

  it('draws the footer only when the rule found rows to hide', () => {
    expect(page).toContain('data-more="human"')
    expect(page).toContain('fold.hidden > 0')
  })
})
