import fs from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fail, home } from './common.mjs'
import * as disks from './disks.mjs'

export async function digest(file) {
  const hash = createHash('sha256')
  for await (const buf of file.createReadStream({ start: 0, autoClose: false })) hash.update(buf)
  return hash.digest('hex')
}
export async function image(source, sha, root = path.join(home, 'cache', 'images'), send = fetch) {
  if (!/^https?:/i.test(source)) return fs.open(source, 'r')
  if (new URL(source).protocol !== 'https:') fail('ERR_IMAGE', 'Use HTTPS')
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  const cached = path.join(root, sha),
    part = cached + '.part'
  async function valid(p) {
    try {
      const f = await fs.open(p, 'r')
      try {
        return (await digest(f)) === sha
      } finally {
        await f.close()
      }
    } catch (e) {
      if (e.code === 'ENOENT') return false
      throw e
    }
  }
  if (await valid(cached)) return fs.open(cached, 'r')
  if (!(await valid(part))) {
    const offset = (await fs.stat(part).catch(() => null))?.size || 0
    const res = await send(source, {
      redirect: 'error',
      headers: offset ? { Range: 'bytes=' + offset + '-' } : {},
      signal: AbortSignal.timeout(3600000),
    })
    const append =
      offset &&
      res.status === 206 &&
      res.headers.get('content-range')?.startsWith('bytes ' + offset + '-')
    if (!append && res.status !== 200) {
      if (res.status === 416) await fs.unlink(part)
      fail('ERR_IMAGE', 'Download or range failed')
    }
    const h = await fs.open(part, append ? 'a' : 'w', 0o600)
    await pipeline(res.body, h.createWriteStream())
    if (!(await valid(part))) {
      await fs.unlink(part)
      fail('ERR_SHA256', 'Downloaded image checksum mismatch')
    }
  }
  await fs.rename(part, cached)
  return fs.open(cached, 'r')
}
export function flashService(adapter = disks, now = Date.now, load = image) {
  const key = randomBytes(32),
    pending = new Map()
  let busy = false
  async function write({
    target_disk,
    sha256,
    image_url_or_path,
    confirm_token,
    dry_run,
    eject = true,
  }) {
    if (busy) fail('ERR_BUSY', 'Another image operation in progress')
    busy = true
    let file
    try {
      const sha = sha256.toLowerCase()
      async function current(expected) {
        const all = (await adapter.enumerate()).filter((t) => t.target_disk === target_disk)
        if (all.length !== 1 || !all[0].identity || (expected && expected.identity !== all[0].identity))
          fail('ERR_SYSTEM_DISK_BLOCKED', 'System, internal, changed or unidentified disk')
        return all[0]
      }
      const disk = await current()
      const sign = (expiry, nonce) =>
        createHmac('sha256', key)
          .update(JSON.stringify([disk, sha, expiry, nonce, !!dry_run, eject]))
          .digest()
      for (const [id, t] of pending) if (t <= now()) pending.delete(id)
      const [nonce, mac, ...rest] = (confirm_token || '').split('.'),
        expiry = pending.get(nonce)
      if (
        !expiry ||
        rest.length ||
        !/^[0-9a-f]{64}$/.test(mac) ||
        !timingSafeEqual(sign(expiry, nonce), Buffer.from(mac, 'hex'))
      ) {
        const id = randomBytes(16).toString('hex'),
          until = now() + 90000
        pending.set(id, until)
        fail('ERR_CONFIRM_TOKEN_REQUIRED', 'Obtain explicit user approval before repeating', {
          disk,
          sha256: sha,
          expires_at: until,
          confirm_token: id + '.' + sign(until, id).toString('hex'),
          reason: confirm_token ? 'ERR_CONFIRM_TOKEN_INVALID' : undefined,
        })
      }
      pending.delete(nonce)
      file = await load(image_url_or_path, sha)
      const stat = await file.stat()
      if (!stat.isFile() || !stat.size || stat.size > disk.size)
        fail('ERR_IMAGE', 'Invalid raw image length')
      if ((await digest(file)) !== sha) fail('ERR_SHA256', 'Image checksum mismatch')
      await current(disk)
      if (dry_run) return { disk, sha256: sha, dry_run: true, bytes: stat.size, written: false }
      await adapter.prepare(target_disk)
      await current(disk)
      const out = await adapter.openDisk(target_disk)
      try {
        if ((await digest(file)) !== sha) fail('ERR_SHA256', 'Image changed before write')
        await current(disk)
        let written = 0
        const hash = createHash('sha256')
        for await (const buf of file.createReadStream({
          start: 0,
          end: stat.size - 1,
          autoClose: false,
        })) {
          hash.update(buf)
          const r = await out.write(buf)
          if (r.bytesWritten !== buf.length) fail('ERR_WRITE', 'Short write')
          written += r.bytesWritten
        }
        await out.sync()
        if (written !== stat.size || hash.digest('hex') !== sha)
          fail('ERR_WRITE', 'Source changed during write')
      } finally {
        await out.close()
      }
      if (eject) {
        await current(disk)
        await adapter.eject(target_disk)
      }
      return { written: true, bytes: stat.size, ejected: eject }
    } finally {
      busy = false
      await file?.close()
    }
  }
  return { write, list: async () => ({ targets: await adapter.enumerate() }) }
}
