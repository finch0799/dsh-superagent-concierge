#!/usr/bin/env node
/**
 * Assembles the modular Concierge Studio UI (`assets/concierge/`) into the single self-contained
 * `assets/concierge.html` served by `concierge-panel.ts`, while validating JS syntax and CSS guards.
 *
 * Usage:
 *   node scripts/build-concierge-ui.mjs           # build assets/concierge.html
 *   node scripts/build-concierge-ui.mjs --check   # verify syntax, CSS guards, and up-to-date output
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const SRC_DIR = join(ROOT, 'assets', 'concierge')
const STYLES_DIR = join(SRC_DIR, 'styles')
const SCRIPTS_DIR = join(SRC_DIR, 'scripts')
const OUT_FILE = join(ROOT, 'assets', 'concierge.html')
const CHECK_ONLY = process.argv.includes('--check')

const readLf = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function listSorted(dir, ext) {
  if (!existsSync(dir)) throw new Error(`Missing directory: ${dir}`)
  return readdirSync(dir)
    .filter(name => name.endsWith(ext))
    .sort((a, b) => a.localeCompare(b))
    .map(name => ({ name, path: join(dir, name), text: readLf(join(dir, name)) }))
}

function validateJs(code, filename) {
  try {
    // Parse-only check (does not execute code) — catches syntax errors across the assembled bundle at build time.
    new vm.Script(code, { filename })
  } catch (err) {
    throw new Error(`JS syntax error in ${filename}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function validateCss(styles) {
  const unguardedInputRe = /\.(?:kb-toolbar|rhythm-row|modal-field)\s+input\s*\{/g
  for (const s of styles) {
    if (unguardedInputRe.test(s.text)) {
      throw new Error(`CSS guard failed in ${s.name}: broad \`input {\` rule must exclude checkboxes/radios (\`:not([type="checkbox"]):not([type="radio"])\`)`)
    }
  }
}

const styles = listSorted(STYLES_DIR, '.css')
const scripts = listSorted(SCRIPTS_DIR, '.js')
const headInit = readLf(join(SRC_DIR, 'head-init.js'))
const bodyGuard = readLf(join(SRC_DIR, 'body-guard.js'))
const bodyHtml = readLf(join(SRC_DIR, 'body.html'))

validateCss(styles)
validateJs(headInit, 'assets/concierge/head-init.js')
validateJs(bodyGuard, 'assets/concierge/body-guard.js')

const mergedCss = styles.map(s => s.text.replace(/\n+$/, '')).join('\n')
const mergedJs = scripts.map(s => s.text.replace(/\n+$/, '')).join('\n')
validateJs(mergedJs, 'assets/concierge/scripts/* (assembled)')

const html = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>Superagent Studio · 对话式工程工作台</title>',
  '<style id="studio-design-system">',
  mergedCss,
  '</style>',
  '<script>',
  headInit.replace(/\n+$/, ''),
  '</script>',
  '</head>',
  '<body>',
  '<script>',
  bodyGuard.replace(/\n+$/, ''),
  '</script>',
  bodyHtml.replace(/\n+$/, ''),
  '<script>',
  mergedJs,
  '</script>',
  '</body>',
  '</html>',
  '',
].join('\n')

if (CHECK_ONLY) {
  const current = existsSync(OUT_FILE) ? readLf(OUT_FILE) : ''
  if (current !== html) {
    console.error('[build-concierge-ui] assets/concierge.html is out of date! Run `pnpm ui:build`.')
    process.exit(1)
  }
  console.log(`[build-concierge-ui] OK (${styles.length} CSS + ${scripts.length} JS modules verified)`)
} else {
  const current = existsSync(OUT_FILE) ? readLf(OUT_FILE) : ''
  if (current !== html) writeFileSync(OUT_FILE, html, 'utf8')
  const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)
  console.log(`[build-concierge-ui] ${current === html ? 'Up to date' : 'Built'} assets/concierge.html (${kb} KB from ${styles.length} CSS + ${scripts.length} JS modules)`)
}
