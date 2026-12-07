/**
 * Local controllable mock services for deterministic automation tests (RSS Feed + Health Probe).
 */
import { createServer } from 'node:http'

function rssXml(issues) {
  const items = issues.map(issue => `
    <item>
      <title>${issue.title}</title>
      <link>${issue.link}</link>
      <guid>${issue.guid}</guid>
      <pubDate>${issue.pubDate}</pubDate>
      <content:encoded><![CDATA[
        ${issue.entries.map((entry, idx) => `<p><a href="${entry.url}">${entry.title}</a> - ${entry.summary} #${idx + 1}</p>`).join('\n')}
      ]]></content:encoded>
    </item>`).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>BizTest Daily Feed</title>
    <link>http://127.0.0.1/feed</link>
    <description>Deterministic RSS feed for business testing</description>
    ${items}
  </channel>
</rss>`
}

/**
 * Starts a local RSS HTTP server whose published issues can be updated mid-test
 * to verify issue-level and normalized-link deduplication (`utm_*`, fragments, etc.).
 */
export async function startMockRssServer() {
  let mode = 'initial'
  let hits = 0

  const server = createServer((req, res) => {
    hits++
    const baseIssues = [
      {
        title: 'Issue 002 - Latest',
        link: 'https://example.test/issue-2',
        guid: 'issue-002',
        pubDate: 'Mon, 07 Dec 2026 08:00:00 GMT',
        entries: [
          { title: 'Agent Runtime Upgrade', url: 'https://example.test/posts/runtime?utm_source=rss&utm_medium=feed#top', summary: 'New runtime check [BIZ:FAST_OK]' },
          { title: 'Worktree Verification Gate', url: 'https://example.test/posts/verify?ref=share', summary: 'Minimal regression gate' },
        ],
      },
      {
        title: 'Issue 001 - Older',
        link: 'https://example.test/issue-1',
        guid: 'issue-001',
        pubDate: 'Sun, 06 Dec 2026 08:00:00 GMT',
        entries: [
          { title: 'Old Item', url: 'https://example.test/posts/old', summary: 'Should be marked seen on cold fetch' },
        ],
      },
    ]

    const issues = mode === 'dup-link-new-issue'
      ? [
          {
            title: 'Issue 003 - Same Link Different Tracking',
            link: 'https://example.test/issue-3',
            guid: 'issue-003',
            pubDate: 'Tue, 08 Dec 2026 08:00:00 GMT',
            entries: [
              { title: 'Agent Runtime Upgrade (repost)', url: 'https://example.test/posts/runtime?utm_campaign=repost&fbclid=xyz#section', summary: 'Duplicate normalized link' },
            ],
          },
          ...baseIssues,
        ]
      : baseIssues

    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' })
    res.end(rssXml(issues))
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  return {
    port,
    url: `http://127.0.0.1:${port}/rss.xml`,
    getHits: () => hits,
    setMode(next) { mode = next },
    async close() {
      await new Promise(resolveClose => server.close(() => resolveClose()))
    },
  }
}

/**
 * Starts a local HTTP server that can be toggled between healthy (200) and failing (503)
 * or completely stopped/restarted on the same port to test HTTP + TCP probe guards and recovery.
 */
export async function startMockProbeTarget() {
  let healthy = true
  let server = null
  let port = 0

  const makeServer = () => createServer((_req, res) => {
    if (healthy) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('OK')
    } else {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('DOWN')
    }
  })

  async function listen(wantedPort = 0) {
    server = makeServer()
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(wantedPort, '127.0.0.1', resolveListen)
    })
    const addr = server.address()
    port = typeof addr === 'object' && addr ? addr.port : wantedPort
  }

  await listen(0)

  return {
    get port() { return port },
    get url() { return `http://127.0.0.1:${port}/health` },
    setHealthy(flag) { healthy = Boolean(flag) },
    async close() {
      if (!server) return
      const s = server
      server = null
      await new Promise(resolveClose => s.close(() => resolveClose()))
    },
  }
}
