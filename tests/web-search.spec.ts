/**
 * Tests for the built-in zero-config free web search provider (`src/infra/web-search.ts`)
 * and `desktop/scripts/boot.mjs` `DSH_WEB_SEARCH_PROVIDER` environment precedence.
 */
import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import * as nodeHttp from 'node:http'
import { connect } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { buildChildEnv } from '../desktop/scripts/boot.mjs'
import {
  MAX_RESPONSE_BYTES,
  SUPERAGENT_SEARCH_PROVIDER_ID,
  SuperagentWebSearchProvider,
  applyEnvProxy,
  ddgChallengeOf,
  decodeHtmlEntities,
  isPrivateOrLoopbackHost,
  isWebSearchDisabled,
  parseBingHtml,
  parseBingRss,
  parseDdgHtml,
  parseDdgLite,
  parseExaMcpResponse,
  parseExaMcpText,
  readResponseText,
  registerSuperagentWebSearch,
  sanitizeSearchUrl,
  unwrapBingUrl,
  unwrapDdgUrl,
  type WebRuntimeLike,
  type WebSearchProviderLike,
} from '../src/infra/web-search.ts'

function textResponse(body: string, status = 200, contentType = 'text/html', extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': contentType, ...extraHeaders } })
}

describe('web-search parsers, URL unwrapping, and SSRF filtering', () => {
  it('decodes named, decimal and hex HTML entities', () => {
    expect(decodeHtmlEntities('A &amp; B &lt;tag&gt; &quot;hi&quot; &#39;ok&#39; &#x4e2d;')).toBe('A & B <tag> "hi" \'ok\' 中')
  })

  it('unwraps Bing /ck/a base64 redirect URLs and DuckDuckGo uddg redirect URLs', () => {
    const target = 'https://github.com/DDDMUC/dsh-free-search'
    const encoded = 'a1' + Buffer.from(target, 'utf8').toString('base64url')
    expect(unwrapBingUrl(`https://www.bing.com/ck/a?u=${encoded}&ntb=1`)).toBe(target)
    expect(unwrapBingUrl('https://example.com/direct')).toBe('https://example.com/direct')
    expect(unwrapDdgUrl(`//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&rut=abc`)).toBe(target)
    expect(unwrapDdgUrl('javascript:alert(1)')).toBe('')
  })

  it('blocks loopback, link-local, RFC 1918 private, IPv6 local, and internal SSRF URLs across unwrappers and parsers', () => {
    const blockedHosts = [
      'localhost',
      'LOCALHOST.',
      'api.localhost',
      '127.0.0.1',
      '127.255.0.1',
      '0.0.0.0',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '[::1]',
      '[::]',
      '[fc00::1]',
      '[fd12:3456::1]',
      '[fe80::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::ffff:169.254.169.254]',
      'metadata.google.internal',
      'printer.local',
      'intranet',
    ]
    for (const host of blockedHosts) {
      expect(isPrivateOrLoopbackHost(host), `expected blocked host: ${host}`).toBe(true)
    }

    const allowedHosts = ['example.com', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.1.1', '[2606:4700:4700::1111]', '[::ffff:8.8.8.8]']
    for (const host of allowedHosts) {
      expect(isPrivateOrLoopbackHost(host), `expected allowed host: ${host}`).toBe(false)
    }

    const blockedUrls = [
      'http://localhost:3082/orchestrator/api/state',
      'http://127.0.0.1:8080/secret',
      'http://127.1/short',
      'http://0x7f000001/hex',
      'http://10.0.0.5/internal',
      'http://172.16.5.4/internal',
      'http://192.168.0.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/',
      'http://[::1]:3082/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://user:pass@example.com/creds',
      'file:///etc/passwd',
    ]
    for (const bad of blockedUrls) {
      expect(sanitizeSearchUrl(bad), `sanitizeSearchUrl(${bad})`).toBe('')
      const bingWrapped = `https://www.bing.com/ck/a?u=a1${Buffer.from(bad, 'utf8').toString('base64url')}`
      expect(unwrapBingUrl(bingWrapped), `unwrapBingUrl(${bad})`).toBe('')
      const ddgWrapped = `//duckduckgo.com/l/?uddg=${encodeURIComponent(bad)}`
      expect(unwrapDdgUrl(ddgWrapped), `unwrapDdgUrl(${bad})`).toBe('')
    }

    // End-to-end filtering inside RSS and Exa parsers keeps only public URLs.
    const rss = `<rss><channel>
      <item><title>Local</title><link>http://127.0.0.1:3082/admin</link><description>Bad</description></item>
      <item><title>IMDS</title><link>http://169.254.169.254/latest/meta-data/</link><description>Bad</description></item>
      <item><title>Public</title><link>https://example.org/safe</link><description>Good</description></item>
    </channel></rss>`
    expect(parseBingRss(rss, 10)).toEqual([{ url: 'https://example.org/safe', title: 'Public', snippet: 'Good' }])

    const exa = JSON.stringify({
      result: {
        content: [{
          type: 'text',
          text: [
            'Title: Internal',
            'URL: http://[::1]:9000/secret',
            'Highlights: Should be filtered.',
            '',
            'Title: Public Exa',
            'URL: https://example.org/exa-safe',
            'Highlights: Allowed.',
          ].join('\n'),
        }],
      },
    })
    expect(parseExaMcpText(exa, 10)).toEqual([{
      url: 'https://example.org/exa-safe',
      title: 'Public Exa',
      snippet: 'Allowed.',
      summary: 'Allowed.',
    }])
  })

  it('parses Bing RSS items cleanly and deduplicates URLs', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0"><channel>
        <item>
          <title>DeepSeek Harness &amp; Plugins</title>
          <link>https://deepseek-harness-plugin.com/zh-CN/</link>
          <description><![CDATA[Community plugins for <b>DSH</b>.]]></description>
          <pubDate>Sun, 21 Dec 2026 01:00:00 GMT</pubDate>
        </item>
        <item>
          <title>Duplicate</title>
          <link>https://deepseek-harness-plugin.com/zh-CN</link>
          <description>Should dedupe.</description>
        </item>
      </channel></rss>`
    expect(parseBingRss(xml, 10)).toEqual([{
      url: 'https://deepseek-harness-plugin.com/zh-CN/',
      title: 'DeepSeek Harness & Plugins',
      snippet: 'Community plugins for DSH.',
      publishedAt: 'Sun, 21 Dec 2026 01:00:00 GMT',
    }])
  })

  it('parses Bing HTML b_algo results and unwraps tracking links', () => {
    const target = 'https://example.org/dsh-guide'
    const b64 = 'a1' + Buffer.from(target, 'utf8').toString('base64url')
    const html = `<ol id="b_results"><li class="b_algo"><h2><a href="https://cn.bing.com/ck/a?u=${b64}">DSH <strong>Guide</strong></a></h2><div class="b_caption"><p>All about <em>DSH</em>.</p></div></li></ol>`
    expect(parseBingHtml(html, 5)).toEqual([{
      url: target,
      title: 'DSH Guide',
      snippet: 'All about DSH.',
    }])
  })

  it('parses Exa keyless MCP SSE output into structured sources and surfaces JSON-RPC errors', () => {
    const sse = 'event: message\ndata: ' + JSON.stringify({
      result: {
        content: [{
          type: 'text',
          text: [
            'Title: Package and install a plugin | DeepSeek Harness',
            'URL: https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish',
            'Published: 2026-11-15',
            'Highlights: Build and publish DSH plugins with cordis.patch.yml.',
            '',
            'Title: Second Result',
            'URL: https://example.com/two',
            'Published: N/A',
            'Text: Plain body excerpt.',
          ].join('\n'),
        }],
      },
    }) + '\n\n'
    expect(parseExaMcpText(sse, 5)).toEqual([
      {
        url: 'https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish',
        title: 'Package and install a plugin | DeepSeek Harness',
        snippet: 'Build and publish DSH plugins with cordis.patch.yml.',
        summary: 'Build and publish DSH plugins with cordis.patch.yml.',
        publishedAt: '2026-11-15',
      },
      {
        url: 'https://example.com/two',
        title: 'Second Result',
        snippet: 'Plain body excerpt.',
        summary: 'Plain body excerpt.',
      },
    ])

    // Direct JSON-RPC error object
    const rpcErrBody = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Rate limit exceeded' } })
    expect(parseExaMcpResponse(rpcErrBody, 5)).toEqual({ sources: [], error: '[-32000] Rate limit exceeded' })

    // SSE-wrapped MCP tool isError response
    const isErrBody = 'event: message\ndata: ' + JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: 'Authentication required' }] },
    }) + '\n\n'
    expect(parseExaMcpResponse(isErrBody, 5)).toEqual({ sources: [], error: 'Authentication required' })
  })

  it('parses DuckDuckGo HTML and Lite results without snippet misalignment when a result omits its snippet row', () => {
    const html = '<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Alpha</a><a class="result__snippet">Snippet A</a></div>'
    expect(parseDdgHtml(html, 5)).toEqual([{ url: 'https://example.com/a', title: 'Alpha', snippet: 'Snippet A' }])

    // Result 2 intentionally lacks a `result-snippet` row, and Result 3 puts `href` before `class`.
    const lite = [
      '<table>',
      '<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F1">One</a></td></tr>',
      '<tr><td class="result-snippet">Snippet One</td></tr>',
      '<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F2">Two No Snippet</a></td></tr>',
      '<tr><td><span class="link-text">example.com/2</span></td></tr>',
      '<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F3" class="result-link">Three</a></td></tr>',
      '<tr><td class="result-snippet">Snippet Three</td></tr>',
      '</table>',
    ].join('')
    expect(parseDdgLite(lite, 5)).toEqual([
      { url: 'https://example.com/1', title: 'One', snippet: 'Snippet One' },
      { url: 'https://example.com/2', title: 'Two No Snippet' },
      { url: 'https://example.com/3', title: 'Three', snippet: 'Snippet Three' },
    ])
  })
})

describe('bounded upstream response reading', () => {
  it('rejects responses exceeding maxBytes via Content-Length or streaming chunks and cancels early', async () => {
    const bigHeaderRes = new Response('short', {
      status: 200,
      headers: { 'content-length': String(MAX_RESPONSE_BYTES + 10) },
    })
    await expect(readResponseText(bigHeaderRes, MAX_RESPONSE_BYTES)).rejects.toThrow(/exceeded/)

    let chunksEmitted = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted++
        if (chunksEmitted <= 20) {
          controller.enqueue(new Uint8Array(1024).fill(65))
        } else {
          controller.close()
        }
      },
      cancel() {
        cancelled = true
      },
    })
    const streamedRes = new Response(stream, { status: 200 })
    await expect(readResponseText(streamedRes, 4096)).rejects.toThrow(/exceeded 4096 bytes/)
    expect(cancelled).toBe(true)
    expect(chunksEmitted).toBeLessThan(10)
  })
})

describe('SuperagentWebSearchProvider failover, cooldown recovery, and error propagation', () => {
  it('uses Bing RSS out of the box with zero API keys', async () => {
    const mockFetch = vi.fn(async (url: string | URL) => {
      if (String(url).includes('cn.bing.com/search?format=rss')) {
        return textResponse('<rss><channel><item><title>DSH Plugin</title><link>https://example.com/p1</link><description>Great plugin</description></item></channel></rss>', 200, 'application/xml')
      }
      return textResponse('', 404)
    })
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch })
    expect(await provider.ready()).toBe(true)
    const res = await provider.search({ query: 'deepseek harness 插件', maxResults: 5 })
    expect(res.sources).toEqual([{ url: 'https://example.com/p1', title: 'DSH Plugin', snippet: 'Great plugin' }])
  })

  it('fails over from oversized Bing response to Exa MCP cleanly', async () => {
    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url)
      if (s.includes('bing.com')) return textResponse('A'.repeat(2048), 200, 'text/html')
      if (s.includes('mcp.exa.ai')) {
        return textResponse(JSON.stringify({
          result: { content: [{ type: 'text', text: 'Title: Exa OK\nURL: https://example.com/exa-ok\nHighlights: Compact' }] },
        }), 200, 'application/json')
      }
      return textResponse('', 500)
    })
    const provider = new SuperagentWebSearchProvider({
      fetch: mockFetch as unknown as typeof fetch,
      maxResponseBytes: 1024,
    })
    const res = await provider.search({ query: 'test', maxResults: 5 })
    expect(res.sources).toEqual([{
      url: 'https://example.com/exa-ok',
      title: 'Exa OK',
      snippet: 'Compact',
      summary: 'Compact',
    }])
  })

  it('preserves real Exa JSON-RPC error details instead of swallowing them as no results', async () => {
    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url)
      if (s.includes('mcp.exa.ai')) {
        return textResponse(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: 429, message: 'Exa quota rate limit reached' },
        }), 200, 'application/json')
      }
      return textResponse('', 503)
    })
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch })
    await expect(provider.search({ query: 'dsh', maxResults: 5 }))
      .rejects.toThrow(/exa: Exa MCP error: \[429\] Exa quota rate limit reached/)
  })

  it('cools down failing Bing and skips it while Exa is healthy', async () => {
    let clock = 1_000_000
    const called: string[] = []
    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url)
      called.push(s)
      if (s.includes('bing.com')) return textResponse('', 429)
      if (s.includes('mcp.exa.ai')) {
        return textResponse('event: message\ndata: ' + JSON.stringify({
          result: { content: [{ type: 'text', text: 'Title: Exa Hit\nURL: https://example.com/exa\nHighlights: Found via Exa' }] },
        }))
      }
      return textResponse('', 500)
    })
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch, now: () => clock })

    const first = await provider.search({ query: 'dsh plugins', maxResults: 5 })
    expect(first.sources[0]).toMatchObject({ url: 'https://example.com/exa', title: 'Exa Hit' })

    // Second search within cooldown skips Bing and hits Exa directly.
    clock += 10_000
    const bingCallsBefore = called.filter(u => u.includes('bing.com')).length
    const second = await provider.search({ query: 'dsh plugins 2', maxResults: 5 })
    expect(second.sources[0]?.url).toBe('https://example.com/exa')
    expect(called.filter(u => u.includes('bing.com')).length).toBe(bingCallsBefore)
  })

  it('does not deadlock on the last surviving engine when it later fails; probes earliest-expiring engines to recover', async () => {
    let clock = 1_000_000
    let bingHealthy = false
    let ddgHealthy = true
    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url)
      if (s.includes('bing.com')) {
        if (!bingHealthy) return textResponse('', 503)
        return textResponse('<rss><channel><item><title>Bing Recovered</title><link>https://example.com/bing-back</link><description>Back online</description></item></channel></rss>')
      }
      if (s.includes('mcp.exa.ai')) return textResponse('', 503)
      if (s.includes('duckduckgo.com/html/')) {
        if (!ddgHealthy) return textResponse('', 503)
        return textResponse('<div class="result results_links"><a class="result__a" href="https://example.com/ddg">DDG Hit</a><a class="result__snippet">From DDG</a></div>')
      }
      return textResponse('', 503)
    })
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch, now: () => clock })

    // Q1: Bing and Exa fail (cooldown -> 1_180_000), DDG succeeds.
    const q1 = await provider.search({ query: 'dsh 1', maxResults: 5 })
    expect(q1.sources[0]?.url).toBe('https://example.com/ddg')

    // Q2 (10s later): DDG is the only active engine, and now DDG fails too!
    // Previously `ordered.length > 1` skipped DDG's cooldown, deadlocking all future queries on broken DDG for 3 minutes.
    clock += 10_000
    ddgHealthy = false
    await expect(provider.search({ query: 'dsh 2', maxResults: 5 })).rejects.toThrow(/tried ddg/)

    // Q3 (20s later, still well within the 3-minute cooldown window): Bing has recovered.
    // Because DDG also entered cooldown (expires at 1_190_000 > Bing's 1_180_000), Q3 probes earliest-expiring Bing first and recovers!
    clock += 10_000
    bingHealthy = true
    const q3 = await provider.search({ query: 'dsh 3', maxResults: 5 })
    expect(q3.sources).toEqual([{ url: 'https://example.com/bing-back', title: 'Bing Recovered', snippet: 'Back online' }])
  })

  it('rotates round-robin across engines when all fail simultaneously within cooldown', async () => {
    let clock = 2_000_000
    const mockFetch = vi.fn(async () => textResponse('', 503))
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch, now: () => clock })

    await expect(provider.search({ query: 'q1' })).rejects.toThrow(/tried bing -> exa -> ddg/)
    clock += 5_000
    await expect(provider.search({ query: 'q2' })).rejects.toThrow(/tried bing -> exa -> ddg/)
    clock += 5_000
    await expect(provider.search({ query: 'q3' })).rejects.toThrow(/tried exa -> ddg -> bing/)
    clock += 5_000
    await expect(provider.search({ query: 'q4' })).rejects.toThrow(/tried ddg -> bing -> exa/)
  })
})

describe('registerSuperagentWebSearch ctx.web integration', () => {
  function fakeWeb(configuredId: string | undefined, searchProviderEnv?: string) {
    const providers = new Map<string, WebSearchProviderLike>()
    const web: WebRuntimeLike = {
      config: { searchProvider: { get: () => configuredId } },
      searchProviderEnv,
      registerSearchProvider(p) {
        providers.set(p.id, p)
        return () => { providers.delete(p.id) }
      },
    }
    return { providers, web }
  }

  it.each([undefined, '', 'deepseek-official', 'deepseek-search-api'])(
    'takes over in-memory when config.searchProvider is factory/empty (%s) and restores on dispose',
    async (factoryDefault) => {
      const { providers, web } = fakeWeb(factoryDefault, undefined)
      const ctx = new Context()
      ctx.reflect.provide('web', web)
      await registerSuperagentWebSearch(ctx, {})
      expect(providers.has(SUPERAGENT_SEARCH_PROVIDER_ID)).toBe(true)
      expect(web.searchProviderEnv).toBe(SUPERAGENT_SEARCH_PROVIDER_ID)
      await ctx.fiber.dispose()
      expect(providers.has(SUPERAGENT_SEARCH_PROVIDER_ID)).toBe(false)
      expect(web.searchProviderEnv).toBeUndefined()
    },
  )

  it('respects an explicitly configured third-party searchProvider in config or env', async () => {
    const { providers, web } = fakeWeb('tavily', undefined)
    const ctx = new Context()
    ctx.reflect.provide('web', web)
    await registerSuperagentWebSearch(ctx, {})
    expect(providers.has(SUPERAGENT_SEARCH_PROVIDER_ID)).toBe(true)
    expect(web.searchProviderEnv).toBeUndefined()
    await ctx.fiber.dispose()

    const customEnv = fakeWeb(undefined, 'ddg')
    const ctx2 = new Context()
    ctx2.reflect.provide('web', customEnv.web)
    await registerSuperagentWebSearch(ctx2, {})
    expect(customEnv.providers.has(SUPERAGENT_SEARCH_PROVIDER_ID)).toBe(true)
    expect(customEnv.web.searchProviderEnv).toBe('ddg')
    await ctx2.fiber.dispose()
  })

  it.each(['off', 'OFF', 'none', 'None', 'disabled', ' DISABLED '])(
    'skips registration and takeover completely when DSH_WEB_SEARCH_PROVIDER=%s',
    async (flag) => {
      expect(isWebSearchDisabled(flag)).toBe(true)
      const { providers, web } = fakeWeb('deepseek-official', undefined)
      const ctx = new Context()
      ctx.reflect.provide('web', web)
      await registerSuperagentWebSearch(ctx, { DSH_WEB_SEARCH_PROVIDER: flag })
      expect(providers.size).toBe(0)
      expect(web.searchProviderEnv).toBeUndefined()
      await ctx.fiber.dispose()

      // Also skips when disable flag arrives on `web.searchProviderEnv`.
      const envOnWeb = fakeWeb(undefined, flag)
      const ctx2 = new Context()
      ctx2.reflect.provide('web', envOnWeb.web)
      await registerSuperagentWebSearch(ctx2, {})
      expect(envOnWeb.providers.size).toBe(0)
      expect(envOnWeb.web.searchProviderEnv).toBe(flag)
      await ctx2.fiber.dispose()
    },
  )
})

describe('desktop boot.mjs buildChildEnv DSH_WEB_SEARCH_PROVIDER precedence', () => {
  const opts = {
    hereDir: 'D:\\Studio\\runtime',
    dataDir: 'D:\\Studio\\data',
    logFile: 'D:\\Studio\\data\\logs\\engine.log',
    paths: {
      dshHome: 'D:\\Studio\\data\\dsh',
      envFile: 'D:\\Studio\\data\\studio.env',
      v8CacheDir: 'D:\\Studio\\data\\v8-cache',
    },
  }

  it('defaults to superagent-web-search and allows external env or studio.env override (studio.env wins)', () => {
    const defaulted = buildChildEnv({}, {}, opts)
    expect(defaulted.DSH_WEB_SEARCH_PROVIDER).toBe(SUPERAGENT_SEARCH_PROVIDER_ID)

    const fromExternal = buildChildEnv({ dsh_web_search_provider: 'off' }, {}, opts)
    expect(fromExternal.dsh_web_search_provider).toBeUndefined()
    expect(fromExternal.DSH_WEB_SEARCH_PROVIDER).toBe('off')

    const fromStudio = buildChildEnv(
      { DSH_WEB_SEARCH_PROVIDER: 'tavily' },
      { DSH_WEB_SEARCH_PROVIDER: 'off' },
      opts,
    )
    expect(fromStudio.DSH_WEB_SEARCH_PROVIDER).toBe('off')
  })

  it('sets NODE_USE_ENV_PROXY=1 whenever a proxy applies, so Node fetch honours it (measured: without the flag every request times out)', () => {
    // Studio-configured proxy.
    const studio = buildChildEnv({}, { SUPERAGENT_HTTP_PROXY: 'http://127.0.0.1:7888' }, opts)
    expect(studio.NODE_USE_ENV_PROXY).toBe('1')
    expect(studio.HTTPS_PROXY).toBe('http://127.0.0.1:7888')
    expect(studio.NO_PROXY).toContain('127.0.0.1')

    // A proxy inherited from the launching shell must be covered too.
    const inherited = buildChildEnv({ HTTPS_PROXY: 'http://127.0.0.1:7899' }, {}, opts)
    expect(inherited.NODE_USE_ENV_PROXY).toBe('1')

    // No proxy at all: nothing is routed through one.
    expect(buildChildEnv({}, {}, opts).NODE_USE_ENV_PROXY).toBeUndefined()

    // An explicit opt-out in studio.env is respected (documented escape hatch) and is not forwarded to the child.
    const optedOut = buildChildEnv({ HTTPS_PROXY: 'http://127.0.0.1:7899' }, { NODE_USE_ENV_PROXY: '0' }, opts)
    expect(optedOut.NODE_USE_ENV_PROXY).toBeUndefined()
  })
})

describe('DuckDuckGo transport and bot-challenge handling', () => {
  it('reaches DuckDuckGo with GET (POST is answered 403) and parses the result page', async () => {
    const methods: string[] = []
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      methods.push(`${init?.method ?? 'GET'} ${String(url)}`)
      if (String(url).includes('html.duckduckgo.com/html/')) {
        // A real 200 body has the query in the URL, which a POST-only implementation could never produce.
        expect(String(url)).toContain('q=typescript')
        return textResponse('<div class="result results_links"><a class="result__a" href="https://example.com/ddg">DDG Hit</a><a class="result__snippet">From DDG</a></div>')
      }
      return textResponse('', 404)
    })
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch })
    const out = await provider.search({ query: 'typescript', maxResults: 5 })
    expect(out.sources[0]).toMatchObject({ url: 'https://example.com/ddg', title: 'DDG Hit' })
    // DuckDuckGo must be queried with GET; Exa's JSON-RPC endpoint is POST by design.
    const ddgCalls = methods.filter(m => m.includes('duckduckgo.com'))
    expect(ddgCalls.length).toBeGreaterThan(0)
    expect(ddgCalls.every(m => m.startsWith('GET ')), `expected GET-only DuckDuckGo calls, got ${JSON.stringify(ddgCalls)}`).toBe(true)
  })

  it('reports a bot challenge by name instead of the misleading "returned no results"', async () => {
    const challenge = '<html><body><form id="challenge-form" action="//duckduckgo.com/anomaly.js?sv=html&cc=botnet"></form></body></html>'
    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url)
      if (s.includes('bing.com')) return textResponse('', 503)
      if (s.includes('mcp.exa.ai')) return textResponse('', 503)
      if (s.includes('duckduckgo.com')) return textResponse(challenge, 202)
      return textResponse('', 503)
    })
    const provider = new SuperagentWebSearchProvider({ fetch: mockFetch as unknown as typeof fetch })
    await expect(provider.search({ query: 'typescript', maxResults: 5 }))
      .rejects.toThrow(/DuckDuckGo served a bot challenge/)
  })

  it('detects the challenge interstitial from its markers', () => {
    expect(ddgChallengeOf('<form id="challenge-form" action="x"></form>')).toContain('bot challenge')
    expect(ddgChallengeOf('<script src="//duckduckgo.com/anomaly.js?sv=html"></script>')).toContain('bot challenge')
    expect(ddgChallengeOf('<html><body>cc="botnet"</body></html>')).toContain('bot')
    expect(ddgChallengeOf('<div class="result results_links"><a class="result__a">ok</a></div>')).toBeUndefined()
  })
})

describe('applyEnvProxy honours HTTP(S)_PROXY for Node fetch', () => {
  it('returns the active proxy only when one is configured and the runtime can install it', () => {
    const original = { HTTPS_PROXY: process.env.HTTPS_PROXY, HTTP_PROXY: process.env.HTTP_PROXY }
    try {
      delete process.env.HTTPS_PROXY
      delete process.env.HTTP_PROXY
      expect(applyEnvProxy({})).toBe('')
      expect(applyEnvProxy({ NODE_USE_ENV_PROXY: '0', HTTPS_PROXY: 'http://127.0.0.1:7888' })).toBe('')
      // Node 24 exposes `setGlobalProxyFromEnv`; on a runtime without it the helper degrades to a no-op.
      const hasSetter = typeof (nodeHttp as { setGlobalProxyFromEnv?: () => void }).setGlobalProxyFromEnv === 'function'
      const applied = applyEnvProxy({ HTTPS_PROXY: 'http://127.0.0.1:7888' })
      expect(applied).toBe(hasSetter ? 'http://127.0.0.1:7888' : '')
    } finally {
      if (original.HTTPS_PROXY === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = original.HTTPS_PROXY
      if (original.HTTP_PROXY === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = original.HTTP_PROXY
    }
  })

  /**
   * The gap a review found in the first version: `setGlobalProxyFromEnv()` reads the *real* `process.env`, so passing a
   * proxy that only exists in `studio.env` (the onboarding wizard writes it there after startup) had no effect at all —
   * the probe silently went direct. The previous test could not catch that because it only asserted the return value.
   * This one runs a real forwarding proxy and proves the request actually arrives through it.
   *
   * undici tunnels even a plain `http://` target with `CONNECT`, so the proxy records `connect` events and then relays to
   * a local origin server; reaching the origin proves both that the proxy was consulted and that the tunnel worked.
   */
  it('routes a request through a proxy supplied only in the argument, while process.env has none', async () => {
    const saved = {
      HTTPS_PROXY: process.env.HTTPS_PROXY, HTTP_PROXY: process.env.HTTP_PROXY,
      ALL_PROXY: process.env.ALL_PROXY, NO_PROXY: process.env.NO_PROXY,
    }
    const origin = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('origin-reached')
    })
    await new Promise<void>(resolveListen => origin.listen(0, '127.0.0.1', resolveListen))
    const originPort = (origin.address() as { port: number }).port

    const tunnels: string[] = []
    const proxy = createServer((_req, res) => { res.writeHead(405); res.end() })
    // Relay every CONNECT to the local origin, recording which authority the client asked for.
    proxy.on('connect', (req, socket, head) => {
      tunnels.push(String(req.url ?? ''))
      const upstream = connect(originPort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
    })
    await new Promise<void>(resolveListen => proxy.listen(0, '127.0.0.1', resolveListen))
    const proxyPort = (proxy.address() as { port: number }).port

    try {
      // process.env deliberately carries no proxy: this is the "saved after startup" case.
      delete process.env.HTTPS_PROXY
      delete process.env.HTTP_PROXY
      delete process.env.ALL_PROXY
      delete process.env.NO_PROXY

      const active = applyEnvProxy({ HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}` })
      expect(active).toBe(`http://127.0.0.1:${proxyPort}`)

      // Without the fix this resolves DNS directly and fails with ENOTFOUND, never touching the proxy.
      const res = await fetch('http://proxy-target.invalid/probe', { signal: AbortSignal.timeout(10_000) })
      expect(await res.text()).toBe('origin-reached')
      expect(tunnels).toEqual(['proxy-target.invalid:80'])

      // The temporary application must not leak the caller's env into the process.
      expect(process.env.HTTPS_PROXY).toBeUndefined()
      expect(process.env.HTTP_PROXY).toBeUndefined()
    } finally {
      await new Promise<void>(resolveClose => proxy.close(() => resolveClose()))
      await new Promise<void>(resolveClose => origin.close(() => resolveClose()))
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      // The global dispatcher keeps pointing at the (now closed) test proxy: Node exposes no way to clear it again
      // (`setGlobalProxyFromEnv()` with an empty env is a no-op). This is the last test in the file and every other test
      // here injects its own `fetch`, so nothing else reaches the network.
    }
  })
})
