import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, copyFile, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
async function start(t, args = []) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'rdk-bundle-'))
  await copyFile('dist/rdk-hardware-mcp.mjs', path.join(cwd, 'standalone.mjs'))
  const p = spawn(process.execPath, ['standalone.mjs', ...args], {
    cwd,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, NODE_PATH: '' },
  })
  t.after(async () => {
    if (p.exitCode === null) {
      const done = once(p, 'close')
      p.kill()
      await done
    }
    await rm(cwd, { recursive: true, force: true })
  })
  return p
}
const messages = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'test', version: '1' },
      capabilities: {},
    },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'rdk_discover_devices', arguments: { channels: ['profiles'] } },
  },
  { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rdk_ssh_connect', arguments: {} } },
]
function check(replies) {
  const [init, list, call, bad] = replies
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal(list.result.tools.length, 11)
  assert.deepEqual(call.result.structuredContent, { profiles: [] })
  assert.equal(bad.result.structuredContent.code, 'ERR_ARGUMENT')
}
test(
  'detached stdio handshake, notification, list, success and rejected call',
  { timeout: 15000 },
  async (t) => {
    const p = await start(t)
    const lines = createInterface({ input: p.stdout })
    p.stdin.end(messages.map((m) => JSON.stringify(m)).join('\n') + '\n')
    const replies = []
    for await (const line of lines) replies.push(JSON.parse(line))
    check(replies.sort((a, b) => a.id - b.id))
  },
)
test('loopback HTTP streamable JSON, Host and Origin restrictions', { timeout: 15000 }, async (t) => {
  const p = await start(t, ['--http', '--port', '0'])
  const [line] = await once(p.stderr, 'data')
  const address = new URL(line.toString().trim().split(' ').at(-1))
  assert.equal(address.hostname, '127.0.0.1')
  const post = (body, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        address,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...headers,
          },
        },
        (res) => {
          let raw = ''
          res
            .on('data', (c) => (raw += c))
            .on('end', () => resolve({ code: res.statusCode, data: raw && JSON.parse(raw) }))
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  for (const headers of [
    { Origin: 'https://example.invalid' },
    { Host: 'example.invalid' },
    { Origin: 'null' },
  ])
    assert.equal((await post(messages[0], headers)).code, 403)
  const replies = []
  for (const m of messages) {
    const r = await post(m)
    assert.equal(r.code, m.id ? 200 : 202)
    if (m.id) replies.push(r.data)
  }
  check(replies)
})
