import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { flashService, image, digest } from '../src/flash.mjs'
import { linuxTargets, macTarget, winTargets } from '../src/disks.mjs'

const root = {
  type: 'disk',
  model: 'system',
  path: '/dev/sda',
  rm: true,
  tran: 'usb',
  mountpoints: [null],
  serial: 'a',
  size: 1024,
  ro: false,
  children: [{ type: 'part', path: '/dev/sda1', mountpoints: ['/'] }],
}
const usb = { ...root, path: '/dev/sdb', serial: 'b', children: [], model: 'card' }
test('Linux excludes root even over USB, internal, mounted system, unknown and duplicate media', () => {
  const all = [
    root,
    usb,
    { ...usb, serial: 'c', path: '/dev/sdc', tran: 'sata', rm: false },
    { ...usb, path: '/dev/sdd', serial: 'd', mountpoints: ['/boot'] },
    { ...usb, path: '/dev/sde', serial: null },
  ]
  assert.deepEqual(
    linuxTargets(all, '/dev/sda1').map((t) => t.target_disk),
    ['/dev/sdb'],
  )
  assert.deepEqual(linuxTargets(all, 'overlay'), [])
  assert.deepEqual(linuxTargets([...all, { ...usb, path: '/dev/sdf' }], '/dev/sda1'), [])
})
test('macOS rejects internal, virtual, uncertain and unverified root', () => {
  const d = {
    DeviceIdentifier: 'disk9',
    DeviceNode: '/dev/disk9',
    Internal: false,
    WholeDisk: true,
    RemovableMedia: true,
    VirtualOrPhysical: 'Physical',
    Writable: true,
    Ejectable: true,
    DeviceTreePath: 'USB',
    instance: 'fixture',
    MediaName: 'test',
    Size: 1024,
  }
  const system = { Internal: true, ParentWholeDisk: 'disk1' }
  assert(macTarget(d, system))
  for (const change of [
    { Internal: true },
    { VirtualOrPhysical: 'Virtual' },
    { instance: null },
    { WholeDisk: false },
    { RemovableMedia: false },
    { DeviceIdentifier: 'disk1' },
  ])
    assert.equal(macTarget({ ...d, ...change }, system), null)
  assert.equal(macTarget(d, null), null)
})
test('Windows blocks boot/system and ambiguous device identity', () => {
  const internal = { BusType: 'USB', IsSystem: true, IsBoot: true, Number: 0 }
  const ext = {
    ...internal,
    Number: 1,
    IsSystem: false,
    IsBoot: false,
    IsOffline: false,
    IsReadOnly: false,
    Safe: true,
    UniqueId: 'disk',
    SerialNumber: 'external',
    FriendlyName: 'card',
    Size: 1024,
  }
  assert.equal(winTargets([internal, ext]).length, 1)
  assert.deepEqual(winTargets([ext]), [])
  assert.deepEqual(winTargets([internal, { ...ext, IsBoot: true }]), [])
})
const data = 'image-fixture'
const sha256 = createHash('sha256').update(data).digest('hex')
const disk = { target_disk: 'mock', size: 1024, identity: 'fixture' }
const input = { target_disk: 'mock', image_url_or_path: 'fake', sha256, dry_run: true }
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-'))
  t.after(() => fs.rm(dir, { recursive: true }))
  const file = path.join(dir, 'sample')
  await fs.writeFile(file, data)
  let now = 1
  const mock = {
    enumerate: async () => [disk],
    prepare: assert.fail,
    openDisk: assert.fail,
    eject: assert.fail,
  }
  const service = flashService(
    mock,
    () => now,
    () => fs.open(file, 'r'),
  )
  return {
    ...service,
    mock,
    dir,
    expire() {
      now += 91000
    },
  }
}
async function challenge(write, args = input) {
  let token
  await assert.rejects(write(args), (e) => {
    assert.equal(e.code, 'ERR_CONFIRM_TOKEN_REQUIRED')
    assert.equal(e.details.sha256, args.sha256)
    if (args.confirm_token) assert.equal(e.details.reason, 'ERR_CONFIRM_TOKEN_INVALID')
    token = e.details.confirm_token
    return true
  })
  return token
}
test('unknown/system target is blocked before issuing a challenge', async (t) => {
  const { write } = await fixture(t)
  await assert.rejects(write({ ...input, target_disk: 'system' }), {
    code: 'ERR_SYSTEM_DISK_BLOCKED',
  })
})
test('two-phase dry run verifies bytes and cannot replay or authorize a real write', async (t) => {
  const { write } = await fixture(t)
  const confirm_token = await challenge(write)
  await challenge(write, { ...input, confirm_token, dry_run: false })
  const r = await write({ ...input, confirm_token })
  assert.equal(r.written, false)
  assert.equal(r.bytes, data.length)
  await challenge(write, { ...input, confirm_token })
})
test('tamper, changed digest, expiration and changed identity invalidate approval', async (t) => {
  const { write, expire, mock } = await fixture(t)
  const confirm_token = await challenge(write)
  await challenge(write, { ...input, confirm_token: confirm_token + 'x' })
  await challenge(write, { ...input, confirm_token, sha256: 'a'.repeat(64) })
  mock.enumerate = async () => [{ ...disk, identity: 'different' }]
  await challenge(write, { ...input, confirm_token })
  mock.enumerate = async () => [disk]
  expire()
  await challenge(write, { ...input, confirm_token })
})
test('detects hot swap during verification and corrupt local image', async (t) => {
  const { write, mock } = await fixture(t)
  const bad = { ...input, sha256: 'b'.repeat(64) }
  await assert.rejects(write({ ...bad, confirm_token: await challenge(write, bad) }), {
    code: 'ERR_SHA256',
  })
  const confirm_token = await challenge(write)
  let count = 0
  mock.enumerate = async () => (++count === 1 ? [disk] : [])
  await assert.rejects(write({ ...input, confirm_token }), { code: 'ERR_SYSTEM_DISK_BLOCKED' })
})
test('HTTPS resumes a partial file, verifies cache on reuse and detects corruption', async (t) => {
  const { dir } = await fixture(t),
    url = 'https://example.invalid/raw'
  await fs.writeFile(path.join(dir, sha256 + '.part'), 'image')
  const f = await image(url, sha256, dir, async (_, o) => {
    assert.equal(o.headers.Range, 'bytes=5-')
    return new Response('-fixture', { status: 206, headers: { 'Content-Range': 'bytes 5-12/13' } })
  })
  assert.equal(await digest(f), sha256)
  await f.close()
  await (await image(url, sha256, dir, assert.fail)).close()
  await fs.writeFile(path.join(dir, sha256), 'corrupt')
  await assert.rejects(
    image(url, sha256, dir, async () => new Response('corrupt')),
    { code: 'ERR_SHA256' },
  )
})
test('USB transport alone cannot qualify a fixed disk or unknown medium', () => {
  for (const rm of [false, 0, undefined])
    assert.deepEqual(linuxTargets([root, { ...usb, rm }], '/dev/sda1'), [])
})
