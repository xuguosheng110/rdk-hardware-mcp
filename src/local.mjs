import { runFile, profiles, secret, guard, fail, quote, save, redact } from './common.mjs'
import { exec, device } from './ssh.mjs'
import net from 'node:net'
import os from 'node:os'
import dns from 'node:dns/promises'
import fs from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { spawn } from 'node:child_process'
const win = process.platform === 'win32',
  mac = process.platform === 'darwin'
async function native(cmd, args, timeout = 1500) {
  try {
    return (await runFile(cmd, args, { timeout })).stdout
  } catch (e) {
    return e.stdout || ''
  }
}
const powershell = (script) =>
  native('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 5000)
export function portInfo(value) {
  const port = win ? value.match(/\bCOM\d+\b/i)?.[0] : '/dev/' + value
  if (!port || (!win && !(mac ? /^cu\.(usb|SLAB|wch)/i : /^tty(USB|ACM)\d+$/).test(value))) return []
  const chip = /ch34|wch/i.test(value)
    ? 'CH340'
    : /cp210|slab/i.test(value)
      ? 'CP2102'
      : /ftdi|usbserial/i.test(value)
        ? 'FTDI'
        : null
  return [{ port, chip_hint: chip }]
}
async function ports() {
  return (
    win
      ? (
          await powershell(
            'Get-CimInstance Win32_PnPEntity | Where-Object {$_.Name -match "COM[0-9]+"} | Select-Object -ExpandProperty Name',
          )
        ).split(/\r?\n/)
      : await fs.readdir('/dev')
  ).flatMap(portInfo)
}
export function probe22(host, timeout = 700, port = 22) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port })
    const timer = setTimeout(() => done(false), timeout)
    function done(open) {
      clearTimeout(timer)
      s.destroy()
      resolve({ host, port, open })
    }
    s.once('error', () => done(false)).once('connect', () => done(true))
  })
}
export function subnetHosts(cidr) {
  const [address, bits, ...extra] = cidr.split('/')
  const octets = address.split('.').map(Number)
  if (
    !net.isIPv4(address) ||
    !/^2[4-9]$|^3[0-2]$/.test(bits) ||
    extra.length ||
    !(
      octets[0] === 10 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168)
    )
  )
    fail('ERR_ARGUMENT', 'Use an authorized private IPv4 /24 to /32 subnet')
  const count = 2 ** (32 - Number(bits)),
    start = Math.floor(octets[3] / count) * count
  return Array.from({ length: count }, (_, i) => [...octets.slice(0, 3), start + i].join('.')).slice(
    count > 2 ? 1 : 0,
    count > 2 ? -1 : undefined,
  )
}
async function mdns(timeout) {
  const names = new Set(['rdk.local', 'rdkx5.local', 'rdkx3.local', 'rdks100.local', 'rdks600.local'])
  const listing = mac
    ? await native('dns-sd', ['-Z', '_ssh._tcp', 'local.'], timeout)
    : win
      ? await powershell(
          'Resolve-DnsName -Name _ssh._tcp.local -Type PTR -ErrorAction SilentlyContinue | Select-Object -ExpandProperty NameHost',
        )
      : await native('avahi-browse', ['-rtp', '_ssh._tcp'], timeout)
  for (const name of listing.match(/[\w-]+\.local\b/gi) || []) names.add(name)
  const hits = await Promise.all(
    [...names].map(async (name) => {
      const addr = await Promise.race([
        dns.lookup(name, { family: 4 }).catch(() => null),
        sleep(timeout, null, { ref: false }),
      ])
      if (addr) return { name, host: addr.address }
    }),
  )
  return hits.filter(Boolean)
}
export async function discover(
  { channels = ['profiles', 'serial', 'usb', 'wifi'], subnet, timeout_ms = 1200 },
  context = {},
) {
  const result = {}
  if (channels.includes('profiles')) {
    const saved = context.profiles ?? profiles()
    result.profiles = await Promise.all(
      saved.map(async (p) => ({
        alias: p.alias,
        ...(await probe22(p.lan_ip || p.host, timeout_ms, p.port ?? 22)),
      })),
    )
  }
  if (channels.includes('serial')) result.serial = await ports()
  if (channels.includes('usb')) {
    const desc = win
      ? await powershell('Get-NetAdapter | Select-Object Name,InterfaceDescription | Out-String')
      : mac
        ? await native('networksetup', ['-listallhardwareports'])
        : await native('ip', ['-brief', 'link'])
    const names = Object.keys(os.networkInterfaces())
    const hints = desc
      .split(/\r?\n/)
      .filter((l) => /rndis|cdc[-_ ]?(ecm|ether)|usb.*(lan|ether)|\busb\d/i.test(l))
    if (!mac && !win)
      for (const n of names) {
        if (/usb/.test(await fs.realpath('/sys/class/net/' + n).catch(() => ''))) hints.push(n)
      }
    // Vendor USB link defaults, independent of user profiles.
    const probes = await Promise.all(
      [128, 1].map((n) => probe22([192, 168, n, 10].join('.'), timeout_ms)),
    )
    result.usb = {
      interfaces: hints,
      probes,
      code: hints.length || probes.some((p) => p.open) ? undefined : 'ERR_DRIVER_MISSING',
    }
  }
  if (channels.includes('wifi')) {
    result.mdns = await mdns(timeout_ms)
    if (subnet) {
      const queue = subnetHosts(subnet),
        found = []
      await Promise.all(
        Array.from({ length: 16 }, async () => {
          while (queue.length) {
            const r = await probe22(queue.shift(), timeout_ms)
            if (r.open) found.push(r)
          }
        }),
      )
      result.ssh = found
    }
  }
  return result
}
async function serialIO(port, baud, payload, duration) {
  if (win) {
    const script =
      "$ErrorActionPreference='Stop';$p=New-Object System.IO.Ports.SerialPort('" +
      port +
      "'," +
      baud +
      ');try{$p.Open();$s=[Console]::In.ReadToEnd();if($s){$p.Write($s)};Start-Sleep -Milliseconds ' +
      duration +
      ';[Console]::Write($p.ReadExisting())}finally{$p.Close()}'
    return new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: duration + 4000,
      })
      let text = ''
      p.stdout.on('data', (c) => (text += c))
      p.on('error', reject).on('close', (code) => (code ? reject(Error()) : resolve(text)))
      p.stdin.on('error', reject)
      p.stdin.end(payload)
    })
  }
  const flags = fs.constants
  const h = await fs.open(port, flags.O_NOCTTY | flags.O_NONBLOCK | flags.O_RDWR | flags.O_NOFOLLOW)
  try {
    if (!(await h.stat()).isCharacterDevice()) throw Error()
    await runFile(
      'stty',
      [mac ? '-f' : '-F', port, String(baud), 'raw', '-echo', 'cs8', '-cstopb', '-parenb'],
      { timeout: 2000 },
    )
    if (payload) await h.writeFile(payload)
    const end = Date.now() + duration,
      buf = Buffer.alloc(8192)
    let result = ''
    while (Date.now() < end) {
      try {
        const n = (await h.read(buf, 0, buf.length, null)).bytesRead
        result = (result + buf.toString('utf8', 0, n)).slice(-1048576)
      } catch (e) {
        if (e.code !== 'EAGAIN') throw e
      }
      await sleep(20)
    }
    return result
  } finally {
    await h.close()
  }
}
export async function serial(
  { port, baudrate = 115200, command, capture_ms = 3000, timeout_ms = 8000, expect_login },
  io = serialIO,
  available = ports,
) {
  if (command) {
    guard(command)
    if (/[\r\n]/.test(command)) fail('ERR_ARGUMENT', 'Single line only')
  }
  try {
    if (!(await available()).some((p) => p.port === port)) throw Error()
    const output = await io(
      port,
      baudrate,
      command ? command + '\r' : '',
      Math.min(capture_ms, timeout_ms),
    )
    const login_prompt = /login:\s*$/im.test(output)
    return {
      output: redact(output),
      login_prompt,
      expected_login_missing: !!expect_login && !login_prompt,
    }
  } catch {
    fail('ERR_SERIAL_OPEN_FAILED', 'Check device and serial permissions')
  }
}
export async function wifi({ channel, device_id, scan_only, ssid, password_env, password_ref }) {
  const scan = 'nmcli dev wifi list'
  const serialMode = channel === 'serial'
  const d = serialMode ? null : device(device_id)
  if (scan_only)
    return serialMode ? serial({ port: device_id, command: scan }) : exec(d, { command: scan })
  const pass = secret(password_env ?? password_ref?.replace(/^env:/, ''))
  if (/[\x00-\x1f\x7f]/.test(pass + ssid)) fail('ERR_ARGUMENT', 'Invalid WiFi input')
  const command =
    'nmcli --ask --wait 20 dev wifi connect ' +
    quote(ssid) +
    ' && nmcli -t -f DEVICE,TYPE,STATE dev | awk -F: \'$2=="wifi" && $3=="connected" {print $1;exit}\' | xargs -r -n1 nmcli -g IP4.ADDRESS device show'
  let result
  if (serialMode) {
    if (!(await ports()).some((p) => p.port === device_id))
      fail('ERR_SERIAL_OPEN_FAILED', 'Unknown serial port')
    // Disable terminal echo before transmitting sensitive input. Fail closed without acknowledgement.
    const ready = await serialIO(device_id, 115200, 'stty -echo && echo RDK_""READY\r', 700)
    if (!/^RDK_READY\r?$/m.test(ready)) fail('ERR_SERIAL_OPEN_FAILED', 'Console did not disable echo')
    try {
      result = await serialIO(
        device_id,
        115200,
        'IFS= read -r -s RDKPASS; printf \'%s\\n\' "$RDKPASS" | ( ' +
          command +
          ' ); unset RDKPASS; stty echo\r' +
          pass +
          '\r',
        23000,
      )
    } finally {
      await serialIO(device_id, 115200, 'stty echo\r', 300)
    }
  } else result = (await exec(d, { command, input: pass + '\n', timeout_s: 25 })).stdout
  const lan_ip = result.match(/\b(?:\d+\.){3}\d+(?=\/\d+)/)?.[0]
  if (!lan_ip) fail('ERR_WIFI', 'No assigned address. Check board connection.')
  save({ ...d?.record, host: d?.record.host ?? lan_ip, port: d?.record.port ?? 22, lan_ip })
  return { lan_ip }
}
