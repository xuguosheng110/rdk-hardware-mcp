import { registry, usbDiscovery, linuxPorts, permissions, dialout } from './usb.mjs'
import { posixSerial } from './serial.mjs'
import { profiles, secret, guard, fail, quote, save, redact } from './common.mjs'
import { exec, device } from './ssh.mjs'
import net from 'node:net'
import { budget, mdns } from './discovery.mjs'
import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
const win = process.platform === 'win32',
  mac = process.platform === 'darwin'
export function portInfo(value, chips, platform = process.platform) {
  const win = platform === 'win32',
    mac = platform === 'darwin'
  const port = win ? value.match(/\bCOM\d+\b/i)?.[0] : '/dev/' + value
  if (!port || (!win && !(mac ? /^cu\.(usb|SLAB|wch)/i : /^tty(USB|ACM)\d+$/).test(value)))
    return []
  const chip = /ch34|wch/i.test(value)
    ? 'CH340'
    : /cp210|slab/i.test(value)
      ? 'CP2102'
      : /ftdi|usbserial/i.test(value)
        ? 'FTDI'
        : null
  return [{ port, chip_hint: chips?.get(port) ?? chip }]
}
async function ports({ native, ps: powershell } = budget(1500)) {
  if (process.platform === 'linux') return linuxPorts()
  const chips = mac ? (await registry(native)).serial : undefined
  const rows = (
    win
      ? (
          await powershell(
            'Get-CimInstance Win32_PnPEntity | Where-Object {$_.Name -match "COM[0-9]+"} | Select-Object -ExpandProperty Name',
          )
        ).split(/\r?\n/)
      : await fs.readdir('/dev')
  ).flatMap((value) => portInfo(value, chips))
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      accessible: await permissions(win ? '\\\\.\\' + row.port : row.port),
    })),
  )
}
export function probe22(host, timeout = 700, port = 22, localAddress) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port, localAddress })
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
  return Array.from({ length: count }, (_, i) =>
    [...octets.slice(0, 3), start + i].join('.'),
  ).slice(count > 2 ? 1 : 0, count > 2 ? -1 : undefined)
}
export async function discover(
  { channels = ['profiles', 'serial', 'usb', 'wifi'], subnet, timeout_ms = 1200 },
  context = {},
) {
  const result = {},
    tasks = [],
    tools = budget(timeout_ms)
  const probe = async (host, timeout, port = 22, localAddress) => {
    const ip = net.isIP(host) ? host : await tools.resolve4(host)
    const ms = Math.min(timeout, tools.remaining())
    if (!ip || !ms) return { host, port, open: false }
    return { ...(await probe22(ip, ms, port, localAddress)), host }
  }
  if (channels.includes('profiles')) {
    const saved = context.profiles ?? profiles()
    tasks.push(
      Promise.all(
        saved.map(async (p) => ({
          alias: p.alias,
          ...(await probe(p.lan_ip || p.host, timeout_ms, p.port ?? 22)),
        })),
      ).then((rows) => (result.profiles = rows)),
    )
  }
  if (channels.includes('serial')) tasks.push(ports(tools).then((rows) => (result.serial = rows)))
  if (channels.includes('usb'))
    tasks.push(
      usbDiscovery(timeout_ms, tools.native, tools.ps, probe).then((rows) => (result.usb = rows)),
    )
  if (channels.includes('wifi')) tasks.push(mdns(tools).then((rows) => (result.mdns = rows)))
  await Promise.all(tasks)
  if (channels.includes('wifi')) {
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
export async function serialIO(port, baud, payload, duration, raw = false) {
  const script =
    "$ErrorActionPreference='Stop';$p=New-Object System.IO.Ports.SerialPort('" +
    port +
    "'," +
    baud +
    ');try{$p.Open();$s=[Console]::In.ReadToEnd();if($s){$p.DiscardInBuffer();$p.Write($s)};Start-Sleep -Milliseconds ' +
    duration +
    ';[Console]::Write($p.ReadExisting())}finally{$p.Close()}'
  return new Promise((resolve, reject) => {
    const p = win
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          timeout: duration + 4000,
        })
      : spawn('python3', ['-I', '-c', posixSerial, port, String(baud), String(duration)], {
          timeout: duration + 4000,
        })
    let data = Buffer.alloc(0)
    p.stdout.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]).subarray(-1048576)
    })
    let reason
    p.stderr.setEncoding('utf8').on('data', (chunk) => {
      reason = chunk.match(/RDK_ERROR=(EACCES|EBUSY|ENOENT)/)?.[1] ?? reason
    })
    p.on('error', reject).on('close', (code) =>
      code === 0
        ? resolve(raw ? data : data.toString())
        : reject(Object.assign(Error(), { code: reason })),
    )
    p.stdin.on('error', reject)
    p.stdin.end(payload)
  })
}
export async function serial(
  { port, baudrate = 115200, command, capture_ms = 3000, timeout_ms = 8000, expect_login, wake },
  io = serialIO,
  available = ports,
) {
  if (command) {
    guard(command)
    if (/[\r\n]/.test(command)) fail('ERR_ARGUMENT', 'Single line only')
  }
  try {
    const entry = (await available()).find((p) => p.port === port)
    if (!entry) throw Object.assign(Error(), { code: 'ENOENT' })
    const received = await io(
      port,
      baudrate,
      command ? command + '\r' : wake === true && command === undefined ? '\r' : '',
      Math.min(capture_ms, timeout_ms),
      true,
    )
    const output = received.toString()
    const login_prompt = /(?:\blogin:|登录[：:])\s*$/i.test(output)
    const password_prompt = /(?:\bpassword:|密码[：:])\s*$/i.test(output)
    const result = {
      output: redact(output),
      received_bytes: Buffer.byteLength(received),
      login_prompt,
      password_prompt,
      prompt_type: login_prompt
        ? 'login'
        : password_prompt
          ? 'password'
          : /[$#>]\s*$/.test(output)
            ? 'shell'
            : 'none',
      expected_login_missing: !!expect_login && !login_prompt,
    }
    if (
      result.received_bytes > 0 &&
      result.prompt_type === 'none' &&
      (output.match(/\uFFFD/g)?.length ?? 0) / Array.from(output).length >= 0.3
    )
      result.baudrate_hint =
        'Check baud rate: X5 typically 115200, X3/S100/S600 typically 921600. Verify idle state before switching. Listen passively first. Never replay commands, passwords or repeated CR.'
    return result
  } catch (e) {
    const fixes = {
      EACCES:
        process.platform === 'linux'
          ? dialout
          : 'Check read/write permissions for the current user.',
      EBUSY: 'Close the owning serial terminal after confirming it is idle, then rediscover.',
      ENOENT: 'Check the cable and driver, then rediscover the port.',
    }
    if (Object.hasOwn(fixes, e.code))
      fail('ERR_SERIAL_OPEN_FAILED', e.code + ': ' + fixes[e.code], { reason: e.code })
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
    if (!/^RDK_READY\r?$/m.test(ready))
      fail('ERR_SERIAL_OPEN_FAILED', 'Console did not disable echo')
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
