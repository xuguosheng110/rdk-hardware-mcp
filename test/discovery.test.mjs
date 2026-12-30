import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
async function sandbox(t) {
  const dir = await fs.mkdtemp(os.tmpdir() + '/rdk-test-')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}
async function wifi(dir, platform = 'linux') {
  const src = `Object.defineProperty(process,'platform',{value:'${platform}'})
 const {discover}=await import('./src/local.mjs')
 console.log(JSON.stringify(await discover({channels:['wifi']})))`
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', src],
    { env: { PATH: dir, HOME: dir }, timeout: 3000 },
  )
  return JSON.parse(stdout).mdns
}
const cmd = (dir, name, body) =>
  fs.writeFile(dir + '/' + name, '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
test('Avahi resolved IPv4 wins over fallback, missing tools are optional', async (t) => {
  const dir = await sandbox(t)
  await cmd(
    dir,
    'avahi-browse',
    'echo "=;eth0;IPv4;board;_ssh._tcp;local;unit.local;192.0.2.7;22;"',
  )
  await cmd(dir, 'getent', 'echo "192.0.2.8 STREAM $2"')
  const rows = await wifi(dir)
  assert.deepEqual(
    rows.filter((r) => r.name === 'unit.local'),
    [{ name: 'unit.local', host: '192.0.2.7' }],
  )
  assert(rows.some((r) => r.host === '192.0.2.8'))
  assert.deepEqual(await wifi(await sandbox(t)), [])
})
test('silent Linux and macOS helpers cannot leave pipes or processes holding discovery open', async (t) => {
  for (const [platform, names] of [
    ['linux', ['avahi-browse', 'avahi-resolve-host-name', 'getent']],
    ['darwin', ['dns-sd', 'dscacheutil']],
  ]) {
    const dir = await sandbox(t)
    for (const name of names)
      await cmd(dir, name, 'trap "" TERM\necho $$ >> "$HOME/pids"\n/bin/sleep 8 & wait')
    assert.deepEqual(await wifi(dir, platform), [])
    const ids = (await fs.readFile(dir + '/pids', 'utf8')).trim().split(/\s+/)
    assert(ids.length >= 2)
    for (const id of ids) assert.throws(() => process.kill(+id, 0), { code: 'ESRCH' })
  }
})
import * as usb from '../src/usb.mjs'
test('Linux follows tty ancestors, uses by-id only as fallback, checks effective access', async (t) => {
  const root = await sandbox(t)
  await fs.mkdir(root + '/dev/serial/by-id', { recursive: true })
  for (const [i, vid] of ['1a86', '0403', '10c4', '067b', null].entries()) {
    const name = 'ttyUSB' + i,
      dev = root + '/dev/' + name,
      path = root + '/sys/class/tty/' + name,
      parent = root + '/sys/devices/u' + i
    await fs.writeFile(dev, '')
    await fs.mkdir(path, { recursive: true })
    await fs.mkdir(parent + '/interface/child', { recursive: true })
    await fs.symlink(parent + '/interface/child', path + '/device')
    if (vid) {
      await fs.writeFile(parent + '/idVendor', vid)
      await fs.writeFile(parent + '/idProduct', '7523')
    }
    await fs.symlink(dev, root + '/dev/serial/by-id/usb-Silicon_Labs_CP2102-' + i)
  }
  const rows = await usb.linuxPorts(root)
  assert.deepEqual(
    rows.sort((a, b) => a.port.localeCompare(b.port)).map((r) => r.chip_hint),
    ['CH340', 'FTDI', 'CP2102', 'PL2303', 'CP2102'],
  )
  assert(rows.every((r) => r.accessible === true))
  await fs.unlink(root + '/dev/ttyUSB0')
  await fs.symlink(root + '/missing', root + '/dev/ttyUSB0')
  const denied = (await usb.linuxPorts(root)).find((x) => x.port.endsWith('USB0'))
  assert.equal(denied.accessible, false)
})
test('Linux detects nested gadget interfaces only and scopes IPv6 to the selected USB link', async (t) => {
  const root = await sandbox(t)
  for (const [name, vid, pid, product] of [
    ['enx1', '0525', 'a4a2', ''],
    ['enx2', '1111', '2222', 'RNDIS'],
    ['eth0', '1111', '2222', 'LAN'],
  ]) {
    const p = root + '/sys/class/net/' + name,
      q = root + '/sys/devices/' + name
    await fs.mkdir(p, { recursive: true })
    await fs.mkdir(q + '/a/b', { recursive: true })
    await fs.symlink(q + '/a/b', p + '/device')
    for (const [k, v] of Object.entries({ idVendor: vid, idProduct: pid, product }))
      await fs.writeFile(q + '/' + k, v)
    await fs.writeFile(p + '/carrier', '1')
  }
  const links = await usb.linuxLinks(root)
  assert.deepEqual(links.map((x) => x.device).sort(), ['enx1', 'enx2'])
  assert.equal(links.find((x) => x.device === 'enx1').vid, 0x0525)
  assert.deepEqual(
    usb.neighbors(
      'fe80::2 lladdr peer REACHABLE\n64 bytes from fe80::3: icmp_seq=1\nfe80::4 dev eth0',
      'enx1',
      [],
      true,
    ),
    ['fe80::2%enx1', 'fe80::3%enx1'],
  )
})
test('no-argument discovery exits with four results and a stalled saved hostname', async (t) => {
  const dir = await sandbox(t)
  await cmd(dir, 'getent', 'echo "$2" >> "$HOME/lookups"\nexec /bin/sleep 7')
  const src = `Object.defineProperty(process,'platform',{value:'linux'})
 const {discover}=await import('./src/local.mjs')
 console.log(JSON.stringify(await discover({},{profiles:[{host:'unit.invalid'}]})))`
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', src],
    { env: { PATH: dir, HOME: dir }, timeout: 3000 },
  )
  const r = JSON.parse(stdout)
  assert.deepEqual(Object.keys(r).sort(), ['mdns', 'profiles', 'serial', 'usb'])
  assert.equal(r.profiles[0].open, false)
  const lookups = await fs.readFile(dir + '/lookups', 'utf8')
  assert.match(lookups, /unit\.invalid/)
  assert.match(lookups, /rdkx5\.local/)
})
