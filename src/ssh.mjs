import Client from 'ssh2/lib/client.js'
import net from 'node:net'
import { randomUUID, createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { promisify } from 'node:util'
import { guard, fail, profiles, save, quote, secret } from './common.mjs'

export const devices = new Map()
export function device(id) {
  return devices.get(id) ?? fail('ERR_SSH_UNREACHABLE', 'Connect first')
}
function closeTunnel(t) {
  for (const socket of t.clients) socket.destroy()
  t.server.close()
}
export function release(d) {
  for (const job of d.jobs.values()) job.stop()
  for (const t of d.tunnels.values()) closeTunnel(t)
  d.tunnels.clear()
  devices.delete(d.id)
  d.client.end()
}
export async function exec(
  d,
  { command, cwd, env = {}, source_tros, timeout_s = 60, background = 'none', job_id, input },
) {
  if (['logs', 'stop'].includes(background)) {
    const job = d.jobs.get(job_id)
    if (!job) fail('ERR_JOB', 'Unknown job')
    if (background === 'stop') {
      job.stop()
      await job.done
      d.jobs.delete(job_id)
    }
    return { ...job.result, job_id }
  }
  guard(command)
  const setup = [
    cwd ? 'cd -- ' + quote(cwd) : '',
    source_tros
      ? 'source "$(if test -f /opt/tros/humble/setup.bash; then echo /opt/tros/humble/setup.bash; else echo /opt/tros/setup.bash; fi)"'
      : '',
    ...Object.entries(env).map(([key, value]) => 'export ' + key + '=' + quote(value)),
  ].filter(Boolean)
  const script = [...setup, '{ ' + command + '\n}'].join(' && \n')
  const started = Date.now()
  const channel = await promisify(d.client.exec.bind(d.client))('bash -c ' + quote(script))
  const result = { stdout: '', stderr: '', exit_code: null, duration_ms: null, running: true }
  for (const [stream, key] of [
    [channel, 'stdout'],
    [channel.stderr, 'stderr'],
  ]) {
    stream.setEncoding('utf8')
    stream.on('data', (s) => {
      result[key] = (result[key] + s).slice(-1048576)
    })
  }
  function stop() {
    if (result.running) {
      try {
        channel.signal('TERM')
      } catch {}
      channel.close()
    }
  }
  const timer = setTimeout(() => {
    result.timed_out = true
    stop()
  }, timeout_s * 1000)
  const done = new Promise((resolve) => {
    function finish(code) {
      if (!result.running) return
      clearTimeout(timer)
      Object.assign(result, {
        running: false,
        exit_code: code ?? null,
        duration_ms: Date.now() - started,
      })
      resolve(result)
    }
    channel.once('error', () => finish(null)).once('close', finish)
  })
  if (input !== undefined) channel.end(input)
  if (background === 'start') {
    const id = randomUUID()
    d.jobs.set(id, { result, done, stop })
    return { job_id: id }
  }
  return done
}
const identify =
  '{ tr -d \'\\0\\n\' </proc/device-tree/model; echo; head -1 /etc/rdk-release | tr -d \'\\n\'; echo; . /etc/os-release; echo "$PRETTY_NAME $VERSION_ID"; uname -a; echo "$HOME"; } 2>/dev/null'
export async function identity(d) {
  const r = await exec(d, { command: identify })
  if (r.exit_code !== 0) fail('ERR_SSH_UNREACHABLE', 'Board probe failed')
  const [model, rdk, os, kernel, homeDir] = r.stdout.trimEnd().split('\n').slice(-5)
  return { model, rdk: rdk || null, os, kernel, homeDir }
}
export async function connect(
  {
    host,
    port = 22,
    username = 'sunrise',
    auth_method,
    password_env,
    private_key_path,
    alias,
    install_pubkey,
  },
  options = {},
) {
  const client = new Client(),
    id = randomUUID()
  const d = { client, id, jobs: new Map(), tunnels: new Map() }
  const record = { host, port, username, alias }
  const pin =
    options.fingerprint || profiles().find((p) => p.host === host && p.port === port)?.fingerprint
  let mismatch = false
  try {
    const login =
      (auth_method ?? (password_env ? 'env' : 'key')) === 'key'
        ? {
            privateKey: await fs.readFile(
              private_key_path ?? path.join(os.homedir(), '.ssh', 'id_ed25519'),
            ),
          }
        : { password: secret(password_env) }
    await new Promise((resolve, reject) => {
      client
        .once('ready', resolve)
        .on('error', reject)
        .once('close', () => {
          if (devices.has(id)) release(d)
          reject(Error('Disconnected'))
        })
      client.connect({
        host,
        port,
        username,
        ...login,
        readyTimeout: 10000,
        keepaliveInterval: 15000,
        hostVerifier: (key) => {
          record.fingerprint =
            'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
          mismatch = !!pin && pin !== record.fingerprint
          return !mismatch
        },
      })
    })
    devices.set(id, d)
    d.info = await identity(d)
    d.record = record
    d.persist = options.persist !== false
    if (install_pubkey) {
      const pub = (await fs.readFile(path.join(os.homedir(), '.ssh', 'id_ed25519.pub'), 'utf8'))
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .join(' ')
      if (!/^ssh-ed25519 [a-zA-Z0-9+/=]+$/.test(pub)) fail('ERR_KEY', 'Invalid public key')
      const r = await exec(d, {
        command:
          'umask 077; mkdir -p ~/.ssh && (grep -qxF ' +
          quote(pub) +
          ' ~/.ssh/authorized_keys || echo ' +
          quote(pub) +
          ' >> ~/.ssh/authorized_keys)',
      })
      if (r.exit_code !== 0) fail('ERR_KEY', 'Public key install failed')
    }
    if (d.persist) save(record)
    return {
      device_id: id,
      model: d.info.model,
      rdk: d.info.rdk,
      os: d.info.os,
      kernel: d.info.kernel,
      trust: pin ? 'pinned' : 'first-use',
    }
  } catch (e) {
    release(d)
    if (e.details) throw e
    if (mismatch || e.level === 'client-authentication' || e.code === 'ENOENT')
      fail('ERR_SSH_AUTH_FAILED', mismatch ? 'Host key changed' : 'Check SSH credentials')
    fail('ERR_SSH_UNREACHABLE', 'SSH connection failed')
  }
}
export async function forward(
  d,
  { action, local_port, remote_host = '127.0.0.1', remote_port, auto_fallback = true },
) {
  if (action === 'list') return { tunnels: [...d.tunnels.values()].map((t) => t.info) }
  if (action === 'stop') {
    const t = d.tunnels.get(local_port)
    if (!t) fail('ERR_PORT', 'Unknown local port')
    closeTunnel(t)
    d.tunnels.delete(local_port)
    return { stopped: local_port }
  }
  if (!remote_port) fail('ERR_ARGUMENT', 'Missing remote_port')
  const clients = new Set()
  const server = net.createServer((socket) => {
    clients.add(socket)
    socket.on('error', () => socket.destroy()).on('close', () => clients.delete(socket))
    d.client.forwardOut('127.0.0.1', socket.remotePort, remote_host, remote_port, (e, stream) => {
      if (e) return socket.destroy()
      if (socket.destroyed) return stream.destroy()
      stream.on('error', () => socket.destroy())
      socket.on('close', () => stream.destroy())
      socket.pipe(stream).pipe(socket)
    })
  })
  let p = local_port ?? remote_port
  for (let i = 0; i < 64 && p <= 65535; i++, p++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(p, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
      const info = { local_port: p, remote_host, remote_port }
      d.tunnels.set(p, { server, clients, info })
      return info
    } catch (e) {
      if (!auto_fallback || e.code !== 'EADDRINUSE') break
    }
  }
  fail('ERR_PORT_BUSY', 'No free local port')
}

export async function sftp(d, fn) {
  const channel = await promisify(d.client.sftp.bind(d.client))()
  try {
    return await fn((method, ...args) => promisify(channel[method].bind(channel))(...args))
  } finally {
    channel.end()
  }
}
export function ignored(name, ignore = []) {
  return (
    ['.git', '__pycache__', 'node_modules', '.DS_Store', ...ignore].includes(name) ||
    name.startsWith('.env')
  )
}
export async function sync(d, { direction, local_path, remote_path, ignore }) {
  const upload = direction === 'upload',
    remote = remote_path.replace(/^~(?=\/|$)/, d.info.homeDir)
  if ([...local_path.split(/[\\/]/), ...remote.split('/')].some((n) => ignored(n, ignore)))
    return { files: 0, direction }
  let files = 0
  return sftp(d, async (call) => {
    async function walk(l, r) {
      if ([path.basename(l), path.posix.basename(r)].some((n) => ignored(n, ignore))) return
      const src = upload ? await fs.lstat(l) : await call('lstat', r)
      if (src.isSymbolicLink()) return
      try {
        const dst = upload ? await call('lstat', r) : await fs.lstat(l)
        if (dst.isSymbolicLink() || !(dst.isFile() || dst.isDirectory()))
          fail('ERR_PATH', 'Unsafe destination')
      } catch (e) {
        if (![2, 'ENOENT'].includes(e.code)) throw e
      }
      if (src.isFile()) {
        await call(upload ? 'fastPut' : 'fastGet', ...(upload ? [l, r] : [r, l]))
        files++
        return
      }
      if (!src.isDirectory()) return
      if (upload) {
        try {
          await call('mkdir', r)
        } catch (e) {
          if (!(await call('lstat', r)).isDirectory()) throw e
        }
      } else await fs.mkdir(l, { recursive: true })
      const names = upload ? await fs.readdir(l) : (await call('readdir', r)).map((e) => e.filename)
      for (const n of names) {
        if (!n || /[\\/:]/.test(n) || n === '.' || n === '..' || ignored(n, ignore)) continue
        await walk(path.join(l, n), path.posix.join(r, n))
      }
    }
    await walk(local_path, remote)
    return { files, direction }
  })
}
