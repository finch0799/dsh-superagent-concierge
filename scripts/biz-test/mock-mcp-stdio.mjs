#!/usr/bin/env node
/**
 * Minimal zero-dependency MCP JSON-RPC 2.0 stdio server for deterministic E2E testing (`E5`).
 * Exposes one tool `ping(message)` returning `PONG:<message>`.
 */
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try { req = JSON.parse(trimmed) } catch { return }
  if (req.id === undefined || req.id === null) return

  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'bizstdio-mock', version: '1.0.0' },
      },
    })
    return
  }

  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: 'ping',
          description: 'Echo a deterministic PONG response for biz-test verification.',
          inputSchema: {
            type: 'object',
            properties: { message: { type: 'string' } },
            required: ['message'],
          },
        }],
      },
    })
    return
  }

  if (req.method === 'tools/call') {
    const name = req.params?.name
    const args = req.params?.arguments ?? {}
    if (name === 'ping') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: `PONG:${String(args.message ?? '')}` }],
        },
      })
      return
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Unknown tool: ${name}` },
    })
    return
  }

  send({ jsonrpc: '2.0', id: req.id, result: {} })
})
