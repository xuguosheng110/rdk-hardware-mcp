import { spawn } from 'node:child_process'
import net from 'node:net'
const win = process.platform === 'win32',
  mac = process.platform === 'darwin'

// All helpers in one discovery share a monotonic deadline. Kill the POSIX
// group even when a wrapper has exited and its children inherited the pipes.
export function budget(timeout) {
  const end = performance.now() + Math.min(2100, 2 * timeout)
  const remaining = () => Math.max(0, Math.ceil(end - performance.now()))
  function native(cmd, args, limit = timeout) {
    const ms = Math.min(limit, remaining())
    if (!ms) return Promise.resolve('')
    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        detached: !win,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      let output = ''
      function stop() {
        if (child.pid)
          try {
            if (win) child.kill('SIGKILL')
            else process.kill(-child.pid, 'SIGKILL')
          } catch {}
        child.stdout.destroy()
      }
      const timer = setTimeout(stop, ms)
      child.stdout
        .setEncoding('utf8')
        .on('data', (chunk) => {
          output += chunk
          if (output.length > 4194304) stop()
        })
        .on('error', stop)
      child
        .on('error', () => {})
        .once('close', () => {
          clearTimeout(timer)
          resolve(output)
        })
    })
  }
  const ps = (script) =>
    native('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  async function resolve4(name) {
    if (!/^[a-z0-9_][\w.-]{0,252}$/i.test(name)) return
    const parse = (text) => text.split(/\s+/).find((v) => net.isIPv4(v))
    if (mac) return parse(await native('dscacheutil', ['-q', 'host', '-a', 'name', name]))
    if (win)
      return parse(
        await ps(
          "Resolve-DnsName -Type A -Name '" + name + "' | Select-Object -ExpandProperty IPAddress",
        ),
      )
    if (/\.local\.?$/i.test(name)) {
      const ip = parse(
        await native('avahi-resolve-host-name', ['-4', name], Math.min(400, timeout)),
      )
      if (ip) return ip
    }
    return parse(await native('getent', ['ahostsv4', name]))
  }
  return { native, ps, remaining, resolve4 }
}
export async function mdns({ native, ps, resolve4 }) {
  const names = new Set([
    'rdk.local',
    'rdkx5.local',
    'rdkx3.local',
    'rdks100.local',
    'rdks600.local',
  ])
  const listing = mac
    ? await native('dns-sd', ['-Z', '_ssh._tcp', 'local.'])
    : win
      ? await ps(
          'Resolve-DnsName -Name _ssh._tcp.local -Type PTR -ErrorAction SilentlyContinue | Select-Object -ExpandProperty NameHost',
        )
      : await native('avahi-browse', ['-rtp', '_ssh._tcp'])
  const hits = new Map()
  for (const line of listing.split(/\r?\n/)) {
    const [flag, , family, , type, , name, ip] = line.split(';')
    if (flag === '=' && family === 'IPv4' && type === '_ssh._tcp' && name && net.isIPv4(ip))
      hits.set(name.replace(/\.$/, ''), ip)
    for (const match of line.match(/[\w-]+\.local\b/gi) || []) names.add(match)
  }
  const queue = [...names].filter((n) => !hits.has(n))
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (queue.length) {
        const name = queue.shift(),
          host = await resolve4(name)
        if (host) hits.set(name, host)
      }
    }),
  )
  return [...hits].map(([name, host]) => ({ name, host }))
}
