import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
export const runFile = promisify(execFile)
export const home = path.join(os.homedir(), '.rdk-mcp')
export const quote = (v) => "'" + String(v).replaceAll("'", "'\\''") + "'"
export function fail(code, message, details = {}) {
  throw Object.assign(new Error(message), { code, details })
}
export function redact(text) {
  return String(text)
    .replace(
      /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi,
      '[hidden]',
    )
    .replace(/(?:authorization|cookie)\s*["']?\s*[:=][^\r\n]*/gi, '[hidden]')
    .replace(
      /(?:bearer\s+|(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)["']?\s*(?:[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi,
      '[hidden]',
    )
}
export function log(event, code) {
  try {
    const dir = path.join(home, 'logs')
    fs.mkdirSync(dir, { mode: 0o700, recursive: true })
    fs.appendFileSync(
      path.join(dir, 'rdk-hardware-mcp.log'),
      redact(JSON.stringify({ at: new Date().toISOString(), event, code })) + '\n',
      { mode: 0o600 },
    )
  } catch {
    /* logging failure must not repeat a device action */
  }
}
export function guard(cmd) {
  const normalized = cmd.replace(/['"\\]/g, '').replace(/\$\{?IFS\}?/g, ' ')
  if (
    /\b(?:mkfs|wipefs|blkdiscard|shutdown|reboot|poweroff|fdisk|parted|flash_erase)\b|\bdd\b[^;&\n]*\bof\s*=\s*\/dev\/|(?:>|tee\s+)\s*\/dev\/(?:mmcblk|sd|nvme|disk)|\brm\s+[^;\n&|]*?(?:-[a-z]*r|--recursive)\S*\s+[^;&|\n]*(?:^|\s|\/)(?:\/+(?:\*|\.)*|\$\S*|~)(?:\s|$|[;&|])|\brm\s+(?:-[^\s]+\s+)*\/(?:\*|\s|$|[;&|])/im.test(
      normalized,
    )
  )
    fail('ERR_HIGH_RISK_BLOCKED', 'Unsafe device command')
}
export function secret(name) {
  if (!/^[a-z_]\w*$/i.test(name || '') || !Object.hasOwn(process.env, name) || !process.env[name])
    fail('ERR_SECRET_MISSING', 'Set the referenced environment variable')
  return process.env[name]
}
const file = path.join(home, 'profiles.json')
export function profiles() {
  if (!fs.existsSync(file)) return []
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(data)) fail('ERR_PROFILE', 'Expected profile array')
  return data.map(({ host, port, username, alias, fingerprint, lan_ip }) => ({
    host,
    port,
    username,
    alias,
    fingerprint,
    lan_ip,
  }))
}
export function save(profile) {
  const saved = profiles().filter((p) => p.host !== profile.host || p.port !== profile.port)
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const tmp = file + '.' + process.pid
  fs.writeFileSync(tmp, JSON.stringify([...saved, profile], null, 2), { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, file)
}
