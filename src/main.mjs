import http from 'node:http'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'
import { tools, validate } from './schema.mjs'
import { devices, connect, device, exec, forward, release, sync } from './ssh.mjs'
import { first, metrics } from './first.mjs'
import { discover, serial, wifi } from './local.mjs'
import { flashService } from './flash.mjs'
import { log } from './common.mjs'
import { selfCheck, knowledge } from './knowledge.mjs'
export { knowledge, selfCheck, tools }
const flash = flashService()
const actions = {
  rdk_discover_devices: discover,
  rdk_serial_exec: serial,
  rdk_wifi_configure: wifi,
  rdk_flash_list_targets: flash.list,
  rdk_flash_write_image: flash.write,
  rdk_ssh_connect: connect,
  ...Object.fromEntries(
    Object.entries({
      ssh_exec: exec,
      sync_files: sync,
      port_forward: forward,
      device_metrics: metrics,
      first_run: first,
    }).map(([name, fn]) => ['rdk_' + name, (a) => fn(device(a.device_id), a)]),
  ),
}
export async function invoke(name, args = {}, context = {}) {
  try {
    validate(name, args)
    const value = await actions[name](
      args,
      ['rdk_discover_devices', 'rdk_ssh_connect'].includes(name) ? context : undefined,
    )
    log(name, 'ok')
    return value
  } catch (e) {
    log(Object.hasOwn(actions, name) ? name : 'unknown', e.details ? e.code : 'ERR_OPERATION')
    if (e.details) throw e
    throw Object.assign(Error('Operation failed. Check paths, device and permissions.'), {
      code: 'ERR_OPERATION',
      details: {},
    })
  }
}
export function cleanup() {
  for (const d of devices.values()) release(d)
}
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
export async function rpc(message) {
  const { id, method, params } = message ?? {}
  const base = { jsonrpc: '2.0', id: id ?? null }
  const error = (code, message) => ({ ...base, error: { code, message } })
  if (
    message?.jsonrpc !== '2.0' ||
    typeof method !== 'string' ||
    (id != null && !['string', 'number'].includes(typeof id))
  )
    return error(-32600, 'Invalid Request')
  if (id === undefined) return null
  let result
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: versions.includes(params?.protocolVersion)
          ? params.protocolVersion
          : versions[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'rdk-hardware-mcp', version: '1.0.1' },
      }
      break
    case 'ping':
      result = {}
      break
    case 'tools/list':
      result = { tools }
      break
    case 'tools/call': {
      if (typeof params?.name !== 'string' || !Object.hasOwn(actions, params.name))
        return error(-32602, 'Unknown tool')
      let value,
        isError = false
      try {
        value = await invoke(params.name, params.arguments)
      } catch (e) {
        isError = true
        value = { code: e.code, message: e.message, ...e.details }
      }
      result = {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
        isError,
      }
      break
    }
    default:
      return error(-32601, 'Method not found')
  }
  return { ...base, result }
}
async function parse(raw) {
  try {
    return await rpc(JSON.parse(raw))
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
  }
}
export function serve(port) {
  const server = http.createServer(async (req, res) => {
    const reject = (code) => {
      res.writeHead(code)
      res.end()
    }
    const host = '127.0.0.1:' + server.address().port
    if (
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host) ||
      req.headersDistinct.host?.length !== 1
    )
      return reject(403)
    if (req.url !== '/mcp') return reject(404)
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return reject(405)
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return reject(415)
    if (req.headers['mcp-protocol-version'] && !versions.includes(req.headers['mcp-protocol-version']))
      return reject(400)
    const chunks = []
    let size = 0
    try {
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1048576) return reject(413)
        chunks.push(chunk)
      }
    } catch {
      return reject(400)
    }
    const response = await parse(Buffer.concat(chunks).toString())
    if (!response) return reject(202)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(response))
  })
  server.listen(port, '127.0.0.1', () =>
    console.error('MCP listening on http://127.0.0.1:' + server.address().port + '/mcp'),
  )
  return server
}
async function main(args) {
  if (args[0] === '--knowledge-check') {
    console.log(JSON.stringify(await selfCheck()))
    return
  }
  if (args[0] === '--knowledge') {
    const client = await knowledge()
    if (!client.tools.some((t) => t.name === args[1]) || typeof client[args[1]] !== 'function')
      throw Error('Unknown tool')
    console.log(JSON.stringify(await client[args[1]](JSON.parse(args[2] || '{}'))))
    return
  }
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
      cleanup()
      process.exit(0)
    })
  if (args[0] === '--http') {
    const port = args.length === 1 ? 8787 : args[1] === '--port' ? Number(args[2]) : NaN
    if (!Number.isInteger(port) || port < 0 || port > 65535 || args.length > 3)
      throw Error('Invalid port')
    serve(port)
    return
  }
  if (args.length) throw Error('Unsupported option')
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const tasks = new Set()
  for await (const line of lines) {
    if (!line.trim()) continue
    const task = parse(line)
      .then((r) => {
        if (r) process.stdout.write(JSON.stringify(r) + '\n')
      })
      .finally(() => tasks.delete(task))
    tasks.add(task)
  }
  await Promise.allSettled(tasks)
  cleanup()
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url)
  main(process.argv.slice(2)).catch(() => {
    console.error('MCP startup or knowledge request failed')
    process.exitCode = 1
  })
