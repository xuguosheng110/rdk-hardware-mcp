import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validate } from '../src/schema.mjs'
import { serial, portInfo } from '../src/local.mjs'
const port = 'COM9'
const run = (args, response, sent = '') =>
  serial(
    validate('rdk_serial_exec', { port, ...args }),
    async (_, baud, payload) => {
      assert.equal(payload, sent)
      return response
    },
    async () => [{ port }],
  )
test('only the final console prompt counts, in either language', async () => {
  for (const end of ['login:', '登录：', '登录:']) {
    const r = await run({ expect_login: true }, 'board ' + end + ' \r\n')
    assert(r.login_prompt && !r.password_prompt && !r.expected_login_missing)
  }
  for (const end of ['Password:', '密码：', '密码:']) {
    const r = await run({ expect_login: true }, 'login:\n' + end + ' ')
    assert(!r.login_prompt && r.password_prompt && r.expected_login_missing)
  }
  assert.equal((await run({}, 'login:\nother')).prompt_type, 'none')
})
test('wake only sends one CR without a command, never bypasses command checks', async () => {
  await run({ wake: true }, '', '\r')
  await run({ wake: false }, '')
  await run({ wake: true, command: 'date' }, '', 'date\r')
  for (const command of ['date\nid', 'date\rid', 'reboot'])
    await assert.rejects(async () => run({ command, wake: true }, ''))
  assert.throws(() => validate('rdk_serial_exec', { port, wake: 1 }))
})
import { macDevices } from '../src/usb.mjs'
test('IOCalloutDevice resolves the closest USB ancestor, before filename guesses', () => {
  const tree = [0x1a86, 0x0403, 0x10c4, 0x067b, 0].map((idVendor, i) => ({
    idVendor,
    idProduct: 0x7523,
    IORegistryEntryChildren: [
      { IORegistryEntryChildren: [{ IOCalloutDevice: '/dev/cu.usbserial-' + i }] },
    ],
  }))
  const { serial } = macDevices([{ idVendor: 0x403, IORegistryEntryChildren: tree }])
  assert.deepEqual(
    tree.map((_, i) => portInfo('cu.usbserial-' + i, serial, 'darwin')[0].chip_hint),
    ['CH340', 'FTDI', 'CP2102', 'PL2303', 'FTDI'],
  )
})
import { serialIO } from '../src/local.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
test(
  'a PTY retains passive startup bytes and discards stale input before wake',
  { skip: process.platform === 'win32' },
  async () => {
    const py = spawn('python3', [
      '-c',
      String.raw`
import os,sys,pty,tty
m,s=pty.openpty()
tty.setraw(s)
os.write(m,b'boot')
print(os.ttyname(s),flush=True)
sys.stdin.readline()
os.write(m,b'old')
print('ready',flush=True)
if os.read(m,1024)==b'\r': os.write(m,'登录：'.encode())
sys.stdin.readline()
`,
    ])
    try {
      const dev = (await once(py.stdout, 'data'))[0].toString().trim()
      assert.equal(await serialIO(dev, 115200, '', 150), 'boot')
      py.stdin.write('\n')
      await once(py.stdout, 'data')
      assert.equal(await serialIO(dev, 115200, '\r', 300), '登录：')
    } finally {
      py.stdin.end()
      py.kill()
    }
  },
)
import { macLinks, diagnose, neighbors } from '../src/usb.mjs'
const iface = 'en77'
const local = 'fe80::1',
  remote = 'fe80::2',
  scope = remote + '%' + iface
const link = {
  device: iface,
  name: 'sunrise',
  active: true,
  host_ipv4: [[169, 254, 8, 2].join('.')],
}
test('networksetup joins only matching USB ancestors to BSD devices', () => {
  const roots = [
    {
      idVendor: 0x0525,
      idProduct: 0xa4a2,
      'USB Vendor Name': 'hobot',
      'USB Product Name': 'sunrise',
      IORegistryEntryChildren: [{ 'BSD Name': iface }],
    },
    { idVendor: 2, idProduct: 3, 'BSD Name': 'en88' },
  ]
  const rows = macLinks(
    macDevices(roots).ethernet,
    'Hardware Port: sunrise\nDevice: en77\n\nHardware Port: Ethernet\nDevice: en88',
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].device, iface)
  assert.equal(rows[0].vendor, 'hobot')
  assert.equal(rows[0].name, 'sunrise')
})
test('only scoped nonlocal link-local peers on the selected adapter survive', () => {
  const lines = [
    scope + ' sample en77',
    remote + ' dev en77',
    local + ' dev en77',
    'fe80::3 dev en78',
    '2001:db8::4 dev en77',
    'fe80::5 dev en77 FAILED',
    'fe80::6%en11 sample en77',
    'fe80:0:0:0:0:0:0:1 dev en77',
  ].join('\n')
  assert.deepEqual(neighbors(lines, iface, [local]), [scope])
  assert.equal(validate('rdk_ssh_connect', { host: scope }).host, scope)
})
test('IPv4 guidance coexists with working IPv6 and never labels a detected driver missing', () => {
  const ok = { host: scope, family: 6, open: true, interface: iface }
  const d = diagnose([link], [ok], 'darwin')
  assert.equal(d.code, 'ERR_USB_SUBNET_MISMATCH')
  assert.equal(d.probes[0].open, true)
  assert.match(d.suggestions[0], /en77/)
  assert.equal(diagnose([], []).code, 'ERR_DRIVER_MISSING')
  assert.equal(diagnose([], [ok]).code, undefined)
  assert.equal(diagnose([{ ...link, active: false }], []).code, undefined)
  assert.equal(diagnose([link], [{ family: 4, open: true, interface: iface }]).code, undefined)
})
import Client from 'ssh2/lib/client.js'
import { connect } from '../src/ssh.mjs'
import { randomUUID } from 'node:crypto'
test('SSH transport receives the complete IPv6 scope without DNS rewriting', async (t) => {
  let seen
  t.mock.method(Client.prototype, 'connect', function (options) {
    seen = options.host
    throw Error()
  })
  const env = 'RDK_TEST_' + randomUUID().replaceAll('-', '')
  process.env[env] = randomUUID()
  try {
    await assert.rejects(
      connect({ host: scope, password_env: env }, { fingerprint: 'test', persist: false }),
      { code: 'ERR_SSH_UNREACHABLE' },
    )
    assert.equal(seen, scope)
  } finally {
    delete process.env[env]
  }
})
test('Darwin multicast echo may precede the neighbor cache', () => {
  assert.deepEqual(neighbors('64 bytes from ' + scope + ', icmp_seq=0', iface, [local]), [scope])
})
test('anonymized console prompt and replicated USB bridge descriptors', async () => {
  // Field prompt with identifier replaced. The repeated branches are synthetic.
  assert.equal((await run({}, 'board 登录：')).prompt_type, 'login')
  assert.equal((await run({}, '密码：')).prompt_type, 'password')
  const roots = [1, 2, 3].map((i) => ({
    idVendor: 0x1a86,
    idProduct: 0x7523,
    IORegistryEntryChildren: [{ IOCalloutDevice: '/dev/cu.usbserial-' + i }],
  }))
  assert.deepEqual([...macDevices(roots).serial.values()], ['CH340', 'CH340', 'CH340'])
})
test('serial counters precede utf8 replacement and preserve noise', async () => {
  const r = await serial(
    { port },
    async () => Buffer.from([255, 13, 10]),
    async () => [{ port }],
  )
  assert.equal(r.received_bytes, 3)
  assert.equal(r.output, '\ufffd\r\n')
})
import { posixSerial } from '../src/serial.mjs'
import { spawnSync } from 'node:child_process'
test(
  'Darwin uses ABI-sized IOSSIOSPEED and the open fd, without touching hardware',
  { skip: process.platform === 'win32' },
  () => {
    const harness = String.raw`
import sys, os, fcntl, termios, stat, struct, types
from unittest.mock import patch
src=sys.stdin.read()
for width, request, fmt in [(8,0x80085402,'=Q'),(4,0x80045402,'=I')]:
    for rate in [1500000,921600,115200]:
        orig=struct.calcsize
        events=[]
        with patch.object(sys,'platform','darwin'), patch.object(sys,'argv',['test','fake',str(rate),'0']), \
             patch.object(struct,'calcsize',lambda s: width if s=='P' else orig(s)), \
             patch.object(os,'open',return_value=42) as op,patch.object(os,'close') as close, \
             patch.object(os,'fstat',return_value=types.SimpleNamespace(st_mode=stat.S_IFCHR)), \
             patch.object(fcntl,'flock'),patch.object(termios,'tcgetattr',return_value=[0]*6+[[0]*64]), \
             patch.object(termios,'tcsetattr',side_effect=lambda fd,when,a: events.append((fd,a[5]))), \
             patch.object(fcntl,'ioctl',side_effect=lambda *args: events.append(args)),patch.object(os,'write') as write:
            exec(src,{})
            op.assert_called_once()
            close.assert_called_once_with(42)
            write.assert_not_called()
            if rate==1500000:
                assert events==[(42,9600),(42,request,struct.pack(fmt,rate))],events
                assert len(events[-1][2])==width
            else:
                assert events==[(42,rate)],events
`
    const r = spawnSync('python3', ['-I', '-c', harness], { input: posixSerial, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  },
)
test('baud hint requires corrupt nonempty bytes without a prompt and never resends', async () => {
  for (const [bytes, hint] of [
    [Buffer.from([255]), true],
    ['��x', true],
    ['中文正常', false],
    ['', false],
    ['��� login:', false],
    ['���密码：', false],
    ['���#', false],
    ['中文偶发�不提示', false],
  ]) {
    const result = await run({}, bytes)
    assert.equal(!!result.baudrate_hint, hint)
    if (hint) assert.match(result.baudrate_hint, /115200.*921600/)
  }
})
test('serial errors retain their API code and distinguish actionable causes', async () => {
  for (const code of ['EACCES', 'EBUSY', 'ENOENT']) {
    await assert.rejects(
      serial(
        { port },
        async () => {
          throw Object.assign(Error(), { code })
        },
        async () => [{ port }],
      ),
      (e) =>
        e.code === 'ERR_SERIAL_OPEN_FAILED' &&
        e.details.reason === code &&
        e.message.includes(code),
    )
  }
  await assert.rejects(serialIO('/dev/rdk-nonexistent', 115200, '', 1), { code: 'ENOENT' })
})
