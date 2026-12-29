import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { tools, validate } from '../src/schema.mjs'
import { redact, guard } from '../src/common.mjs'
import { ignored, forward, exec } from '../src/ssh.mjs'
import { serial, subnetHosts } from '../src/local.mjs'
import { knowledge, names } from '../src/knowledge.mjs'
import { PassThrough } from 'node:stream'
import net from 'node:net'
import { once } from 'node:events'
const device_id = 'board'
const cases = {
  discover_devices: { channels: ['profiles'] },
  serial_exec: { port: 'COM7' },
  wifi_configure: { device_id, scan_only: true },
  flash_list_targets: {},
  flash_write_image: { target_disk: 'mock', image_url_or_path: 'image', sha256: 'a'.repeat(64) },
  ssh_connect: { host: 'example.invalid' },
  ssh_exec: { device_id, command: 'true' },
  sync_files: { device_id, local_path: 'file', remote_path: 'file', direction: 'upload' },
  port_forward: { device_id, action: 'list' },
  device_metrics: { device_id },
  first_run: { device_id },
}
for (const [suffix, args] of Object.entries(cases)) {
  test('schema ' + suffix, () => {
    const name = 'rdk_' + suffix
    assert.equal(tools.length, 11)
    assert(tools.find((t) => t.name === name))
    validate(name, { ...args })
    assert.throws(() => validate(name, { ...args, extra: true }), { code: 'ERR_ARGUMENT' })
  })
}
test('password references only and explicit defaults', () => {
  assert.throws(() => validate('rdk_wifi_configure', { device_id, ssid: 's' }))
  assert.throws(() => validate('rdk_ssh_connect', { host: 'test', password: device_id }))
  assert.equal(validate('rdk_ssh_connect', { host: 'test' }).install_pubkey, false)
  assert.equal(validate('rdk_serial_exec', { port: 'test' }).baudrate, 115200)
  assert.equal(validate('rdk_first_run', { device_id }).preview_port, 8080)
})
test('risky board commands blocked before opening a channel', async () => {
  for (const command of [
    'rm -rf /',
    'sudo rm -fr -- /',
    'rm -r -f /*',
    'mkfs.ext4 /dev/sdz',
    'sudo dd if=foo of=/dev/mmcblk0',
    'echo bad >/dev/mmcblk0',
    'sudo reboot',
    'rm --recursive --force /',
  ]) {
    assert.throws(() => guard(command), { code: 'ERR_HIGH_RISK_BLOCKED' })
    await assert.rejects(exec({}, { command }), { code: 'ERR_HIGH_RISK_BLOCKED' })
  }
  guard('uname -a')
})
test('redaction covers headers, bearer values, quoted secrets, JSON and multiline keys', () => {
  const marker = 'never-visible'
  for (const v of [
    'Authorization: Basic ' + marker,
    'Bearer ' + marker,
    ['password', JSON.stringify('my ' + marker)].join('='),
    ['api_key', marker].join('='),
    JSON.stringify({ password: marker, confirm_token: marker }),
    ['-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', marker, '-----END ' + 'OPENSSH PRIVATE KEY-----'].join(
      '\n',
    ),
  ]) {
    assert(!redact(v).includes(marker))
  }
})
test('mocked serial command echo, login detection and safe missing port', async () => {
  const ports = async () => [{ port: 'COM1' }]
  const r = await serial(
    { port: 'COM1', command: 'date' },
    async (p, baud, s) => {
      assert.equal(baud, 115200)
      return s + '\nlogin: '
    },
    ports,
  )
  assert(r.login_prompt)
  assert.match(r.output, /date/)
  await assert.rejects(serial({ port: 'COM2' }, assert.fail, ports), { code: 'ERR_SERIAL_OPEN_FAILED' })
})
test('bounded subnet and SFTP exclusions', () => {
  assert.equal(subnetHosts([10, 0, 0, 0].join('.') + '/24').length, 254)
  assert.throws(() => subnetHosts('example.invalid/0'))
  for (const f of ['.git', '.DS_Store', 'node_modules', '.env', '.env.test', '__pycache__'])
    assert(ignored(f))
  assert(ignored('data', ['data']))
  assert(!ignored('main.py'))
})
test('mock SSH background captures both streams and stops only its channel', async () => {
  const stream = new PassThrough()
  stream.stderr = new PassThrough()
  stream.signal = () => {}
  stream.close = () => stream.emit('close', 0)
  const d = {
    jobs: new Map(),
    client: {
      exec: (cmd, cb) => {
        assert.match(cmd, /setup.bash/)
        cb(null, stream)
      },
    },
  }
  const { job_id } = await exec(d, {
    command: 'date',
    background: 'start',
    source_tros: true,
    cwd: '/tmp',
    env: { FOO: 'bar' },
  })
  stream.write('ok')
  stream.stderr.write('warning')
  assert.equal((await exec(d, { background: 'logs', job_id })).stderr, 'warning')
  assert.equal((await exec(d, { background: 'stop', job_id })).stdout, 'ok')
  assert.equal(d.jobs.size, 0)
})
test('port collision, loopback fallback, SSH channel echo and cleanup', async (t) => {
  const busy = net.createServer().listen(0, '127.0.0.1')
  await once(busy, 'listening')
  t.after(() => busy.close())
  const d = {
    tunnels: new Map(),
    client: { forwardOut: (a, b, c, p, cb) => cb(null, new PassThrough()) },
  }
  const args = { action: 'start', local_port: busy.address().port, remote_port: 80 }
  await assert.rejects(forward(d, { ...args, auto_fallback: false }), { code: 'ERR_PORT_BUSY' })
  const { local_port } = await forward(d, args)
  t.after(() => forward(d, { action: 'stop', local_port }))
  assert(local_port > args.local_port)
  const c = net.connect(local_port, '127.0.0.1')
  c.write('test')
  const [buf] = await once(c, 'data')
  assert.equal(buf.toString(), 'test')
  c.destroy()
})
test('knowledge client offers all seven read-only tools and handles SSE', async () => {
  const k = await knowledge(async (url, o) => {
    const { id, method, params } = JSON.parse(o.body)
    if (!id) return new Response(null, { status: 202 })
    const result =
      method === 'initialize'
        ? { protocolVersion: '2025-03-26' }
        : method === 'tools/list'
          ? { tools: names.map((name) => ({ name })) }
          : { name: params.name }
    return new Response('data: ' + JSON.stringify({ id, result }) + '\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  assert.equal(names.length, 7)
  for (const n of names) assert.equal((await k[n]()).name, n)
})
