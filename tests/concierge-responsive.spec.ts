/**
 * Concierge page responsive contracts, checked against the assembled `assets/concierge.html`.
 *
 * Found by dogfooding the panel at 390×844: the automation/memory tab strip (`.auto-tabs`) scrolls horizontally with its
 * scrollbar hidden, so on a phone-width viewport the last tab ("任务履历与历史对话") sat completely off-screen with no
 * visual hint that more tabs existed — it was simply unreachable. The strip must wrap at narrow widths so every tab is
 * reachable, and it must keep its single-row scrolling form on wide screens.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const html = readFileSync(join(process.cwd(), 'assets', 'concierge.html'), 'utf8')
const css = readFileSync(join(process.cwd(), 'assets', 'concierge', 'styles', '40-lanes-pages.css'), 'utf8')

describe('concierge narrow-viewport tab strip', () => {
  it('wraps the tab strip on phone widths instead of hiding tabs off-screen', () => {
    const narrow = /@media\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/.exec(css)
    expect(narrow, 'expected a max-width: 640px block in 40-lanes-pages.css').toBeTruthy()
    const block = narrow![1] ?? ''
    expect(block).toMatch(/\.auto-tabs\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(block).toMatch(/\.auto-tabs\s*\{[^}]*overflow-x:\s*visible/)
  })

  it('keeps every automation tab reachable (no fixed-height clipping)', () => {
    // A clipped strip would need `max-height`/`height`; neither may be set on the narrow rule.
    const narrow = /@media\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
    expect(narrow).not.toMatch(/\.auto-tabs\s*\{[^}]*(?:max-height|height)\s*:/)
  })

  it('ships the fix inside the single self-contained page the server actually serves', () => {
    expect(html).toMatch(/@media\s*\(max-width:\s*640px\)/)
    expect(html).toMatch(/\.auto-tabs\s*\{[^}]*flex-wrap:\s*wrap/)
  })
})
