// Run only with explicit permission for every device and camera in the profile.
import { invoke, cleanup } from '../dist/rdk-hardware-mcp.mjs'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import net from 'node:net'
import { randomUUID, createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const file = path.join(os.homedir(), '.rdk-mcp', 'local-verify.json')
const out = process.argv[2] && path.resolve(process.argv[2])
assert(
  out && !out.startsWith(process.cwd() + path.sep) && out !== process.cwd(),
  'Use an output directory outside the checkout',
)
if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
await fs.mkdir(out, { mode: 0o700, recursive: true })
const profiles = JSON.parse(await fs.readFile(file, 'utf8'))
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const call = (name, args, options) => invoke('rdk_' + name, args, options)

async function verify(p, record) {
  const start = Date.now()
  const discovered = await call('discover_devices', { channels: ['profiles'] }, { profiles: [p] })
  assert(discovered.profiles[0]?.open)
  record.discovery = true
  const { device_id, model, trust } = await call(
    'ssh_connect',
    {
      host: p.host,
      port: p.port ?? 22,
      username: p.username,
      password_env: p.password_env,
      alias: p.alias,
      auth_method: 'env',
    },
    { persist: false, fingerprint: p.fingerprint },
  )
  assert.equal(model, p.expected_model)
  assert.equal(trust, 'pinned')
  Object.assign(record, { model, trust })
  const tool = (name, args = {}) => call(name, { device_id, ...args })
  const data = await tool('device_metrics')
  const { kernel, homeDir, ...metrics } = data
  record.metrics = { ...metrics, kernel: kernel.split(' ')[2] }
  const id = randomUUID()
  const remote = '/tmp/rdk_mcp_verify/' + id
  const r = await tool('ssh_exec', {
    command:
      'umask 077; test ! -L /tmp/rdk_mcp_verify && mkdir -p /tmp/rdk_mcp_verify && mkdir ' +
      remote +
      ' && printf verified && printf separate >&2',
  })
  assert.equal(r.exit_code, 0)
  assert.equal(r.stdout, 'verified')
  assert.equal(r.stderr, 'separate')
  record.exec_ms = r.duration_ms
  const up = path.join(out, id + '.up'),
    down = path.join(out, id + '.down')
  await fs.writeFile(up, id, { flag: 'wx', mode: 0o600 })
  const remote_path = remote + '/roundtrip'
  try {
    for (const [direction, local_path] of [
      ['upload', up],
      ['download', down],
    ])
      assert.equal((await tool('sync_files', { direction, local_path, remote_path })).files, 1)
    assert.equal(await fs.readFile(down, 'utf8'), id)
    record.sftp = { bytes: id.length, sha256: hash(id), equal: true }
  } finally {
    await tool('ssh_exec', { command: 'unlink ' + remote_path + ' && rmdir ' + remote })
    await fs.unlink(up)
    await fs.unlink(down).catch(() => {})
  }
  const { local_port } = await tool('port_forward', {
    action: 'start',
    local_port: 18922,
    remote_port: p.port ?? 22,
  })
  try {
    await new Promise((resolve, reject) => {
      const s = net.connect(local_port, '127.0.0.1')
      s.setTimeout(5000, () => s.destroy(Error('timeout')))
      s.on('error', reject).once('data', (buf) => {
        s.destroy()
        if (buf.toString().startsWith('SSH-2.0-')) resolve()
        else reject(Error('banner'))
      })
    })
    record.forward = 'SSH-2.0'
  } finally {
    await tool('port_forward', { action: 'stop', local_port })
  }
  for (const mode of ['auto', 'offline']) {
    const result = await tool('first_run', { mode, local_output_dir: out })
    const { steps, preview_url, local_port, job_id, port, ...safe } = result
    delete steps[1].check.kernel
    record[mode] = { ...safe, steps }
    try {
      if (result.mode === 'camera') {
        const resp = await fetch(preview_url, { signal: AbortSignal.timeout(12000) })
        assert.match(resp.headers.get('content-type'), /multipart\/x-mixed-replace/)
        const reader = resp.body.getReader()
        let bytes = Buffer.alloc(0)
        try {
          while (bytes.length < 8000000) {
            const { value, done } = await reader.read()
            if (done) break
            bytes = Buffer.concat([bytes, value])
            if (bytes.includes(Buffer.from([255, 217]))) break
          }
        } finally {
          await reader.cancel()
        }
        assert(bytes.includes(Buffer.from([255, 216])) && bytes.includes(Buffer.from([255, 217])))
        record[mode].preview = 'HTTP MJPEG verified'
      }
      const image = await fs.readFile(safe.artifact)
      assert.equal(image.readUInt16BE(0), 65496)
      record[mode].sha256 = hash(image)
    } finally {
      if (job_id) {
        await tool('port_forward', { action: 'stop', local_port })
        await tool('ssh_exec', { background: 'stop', job_id })
      }
    }
    if (result.mode === 'offline') break
  }
  assert.equal((await tool('port_forward', { action: 'list' })).tunnels.length, 0)
  const check = await tool('ssh_exec', {
    command:
      "sleep 1; if pgrep -f '^python3 -B -u vision[.]py' >/dev/null; then echo active; else echo clear; fi",
  })
  record.cleanup = check.stdout.trim()
  record.total_ms = Date.now() - start
}
for (const p of profiles) {
  assert(/^[a-zA-Z0-9_-]+$/.test(p.alias) && p.fingerprint && p.expected_model)
  if (process.argv[3] && !process.argv.slice(3).includes(p.alias)) continue
  const record = { alias: p.alias, at: new Date().toISOString() }
  try {
    await verify(p, record)
  } catch (e) {
    record.failure = e.code || 'verification'
    console.error(
      p.alias,
      record.failure,
      e.stack
        .split('\n')
        .find((l) => l.includes('at verify'))
        ?.match(/:\d+:\d+/)?.[0],
    )
    process.exitCode = 1
  } finally {
    cleanup()
  }
  console.log(
    p.alias,
    record.auto?.mode,
    record.auto?.preview,
    record.auto?.latency_ms,
    record.offline?.detections,
    record.cleanup,
  )
  await fs.writeFile(path.join(out, p.alias + '.json'), JSON.stringify(record, null, 2), { mode: 0o600 })
}
