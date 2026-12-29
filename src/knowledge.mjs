export const endpoint = 'https://rdk.d-robotics.cc/mcp'
export const names = [
  'get_status',
  'list_manuals',
  'list_toc',
  'search_docs',
  'get_page',
  'search_skills',
  'get_skill',
]
export async function knowledge(send = fetch) {
  let seq = 0
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  async function rpc(method, params, notification = false) {
    const id = notification ? undefined : ++seq
    const response = await send(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
      signal: AbortSignal.timeout(25000),
      redirect: 'error',
    })
    if (!response.ok) throw Error('Knowledge HTTP ' + response.status)
    const session = response.headers.get('mcp-session-id')
    if (session) headers['mcp-session-id'] = session
    if (notification) {
      await response.body?.cancel()
      return
    }
    const raw = await response.text()
    const msg = response.headers.get('content-type')?.includes('text/event-stream')
      ? raw
          .split(/\r?\n\r?\n/)
          .map((s) =>
            s
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5))
              .join('\n'),
          )
          .filter(Boolean)
          .map((s) => JSON.parse(s))
          .find((m) => m.id === id)
      : JSON.parse(raw)
    if (msg?.id !== id || msg.error || msg.result.isError)
      throw Error('Knowledge failed: ' + (params.name || method) + ' ' + (msg?.error?.code ?? ''))
    return msg.result
  }
  const info = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'rdk-hardware-mcp', version: '1.0.0' },
  })
  headers['mcp-protocol-version'] = info.protocolVersion
  await rpc('notifications/initialized', {}, true)
  const { tools } = await rpc('tools/list', {})
  for (const name of names)
    if (!tools.some((t) => t.name === name)) throw Error('Remote tool missing: ' + name)
  return {
    info,
    tools,
    ...Object.fromEntries(
      names.map((name) => [name, (args = {}) => rpc('tools/call', { name, arguments: args })]),
    ),
  }
}
export async function selfCheck() {
  const k = await knowledge(),
    results = {}
  for (const [name, args] of Object.entries({
    get_status: {},
    search_docs: { query: 'RDK X5 BPU', limit: 2 },
    search_skills: { query: 'RDK X5' },
  })) {
    const result = await k[name](args)
    results[name] = { args, result: result.structuredContent ?? result.content }
  }
  return {
    server: k.info.serverInfo,
    protocol: k.info.protocolVersion,
    tools: k.tools.map((t) => t.name),
    results,
  }
}
