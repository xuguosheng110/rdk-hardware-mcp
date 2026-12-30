import { budget } from './discovery.mjs'
import { quote } from './common.mjs'
import os from 'node:os'
import net from 'node:net'
import fs from 'node:fs/promises'
import path from 'node:path'

const chips = new Map([
  [0x1a86, 'CH340'],
  [0x0403, 'FTDI'],
  [0x10c4, 'CP2102'],
  [0x067b, 'PL2303'],
])
export function macDevices(roots) {
  const serial = new Map(),
    ethernet = new Map()
  function walk(node, parent = {}) {
    const usb =
      node.idVendor != null && node.idProduct != null
        ? {
            vid: Number(node.idVendor),
            pid: Number(node.idProduct),
            vendor: node['USB Vendor Name'] || '',
            product: node['USB Product Name'] || '',
          }
        : parent
    if (node.IOCalloutDevice) serial.set(node.IOCalloutDevice, chips.get(usb.vid))
    const device = node['BSD Name']
    if (/^en\d+$/.test(device)) ethernet.set(device, usb)
    for (const child of node.IORegistryEntryChildren || []) walk(child, usb)
  }
  for (const root of roots) walk(root)
  return { serial, ethernet }
}
export async function registry(native = budget(1500).native) {
  const script = `
import json, plistlib, subprocess
keys=('idVendor','idProduct','USB Vendor Name','USB Product Name','IOCalloutDevice','BSD Name')
def extract(node):
    return {**{k:node[k] for k in keys if k in node and isinstance(node[k],(str,int))},
            'IORegistryEntryChildren':[extract(x) for x in node.get('IORegistryEntryChildren',[])]}
data=subprocess.check_output(['/usr/sbin/ioreg','-a','-l','-r','-c','IOUSBHostDevice'],timeout=3)
print(json.dumps([extract(x) for x in plistlib.loads(data)]))
`
  try {
    return macDevices(JSON.parse(await native('python3', ['-I', '-c', script])))
  } catch {
    return macDevices([])
  }
}
const brand = /hobot|sunrise|rdk|d[- ]?robotics|rndis|\bcdc/i
const legacy = /usb.*(lan|ether)|\busb\d/i
export function macLinks(map, ports) {
  const names = new Map(
    [...ports.matchAll(/Hardware Port: (.+)\r?\nDevice: (en\d+)/g)].map((m) => [m[2], m[1]]),
  )
  const links = []
  for (const [device, usb] of map) {
    const name = names.get(device) || usb.product || device
    if (
      (usb.vid === 0x0525 && usb.pid === 0xa4a2) ||
      brand.test([name, usb.vendor, usb.product].join(' '))
    )
      links.push({ ...usb, device, name })
  }
  return links
}
const canonical = (s) => new URL('http://[' + s + ']/').hostname.slice(1, -1)
export function neighbors(text, iface, own, scoped = false) {
  const omit = new Set(own.map((x) => canonical(x.split('%')[0]))),
    out = new Set()
  for (const line of text.split(/\r?\n/)) {
    const echo = line.match(/bytes from (\S+)[:,] /i)
    const [first, ...cols] = (echo ? echo[1] : line.trim()).split(/\s+/)
    const [ip, zone] = first.split('%')
    if (!net.isIPv6(ip) || !/^fe[89ab]/i.test(ip) || /incomplete|failed/i.test(line)) continue
    if (zone && zone !== iface) continue
    const device =
      cols[0] === 'dev'
        ? cols[1]
        : zone || (scoped && (echo || cols[0] === 'lladdr') ? iface : cols[1])
    if (device !== iface) continue
    const addr = canonical(ip)
    if (!omit.has(addr)) out.add(addr + '%' + iface)
  }
  return [...out].slice(0, 4)
}
const networks = [128, 1].map((n) => [192, 168, n].join('.') + '.')
function suggestion({ device }, platform) {
  const addr = networks[0] + '2'
  if (platform === 'darwin')
    return 'sudo ifconfig ' + quote(device) + ' inet ' + addr + ' netmask 255.255.255.0 alias'
  if (platform === 'win32')
    return (
      'New-NetIPAddress -InterfaceIndex ' +
      Number(device) +
      ' -IPAddress ' +
      addr +
      ' -PrefixLength 24'
    )
  return 'sudo ip addr add ' + addr + '/24 dev ' + quote(device)
}
export function diagnose(interfaces, probes, platform = process.platform) {
  const bad = interfaces.filter(
    (i) =>
      i.active &&
      !i.host_ipv4.some((ip) => networks.some((n) => ip.startsWith(n))) &&
      !probes.some((p) => p.open && p.family === 4 && p.interface === i.device),
  )
  return {
    interfaces,
    probes,
    ...(bad.length
      ? { code: 'ERR_USB_SUBNET_MISMATCH', suggestions: bad.map((i) => suggestion(i, platform)) }
      : !interfaces.length && !probes.some((p) => p.open)
        ? { code: 'ERR_DRIVER_MISSING' }
        : {}),
  }
}
const read = async (file) => (await fs.readFile(file, 'utf8').catch(() => '')).trim()
async function ancestor(start) {
  let dir = await fs.realpath(start + '/device').catch(() => null)
  while (dir && dir !== path.dirname(dir)) {
    const [vid, pid] = await Promise.all(['idVendor', 'idProduct'].map((k) => read(dir + '/' + k)))
    if ([vid, pid].every((v) => /^[a-f\d]{4}$/i.test(v)))
      return {
        vid: parseInt(vid, 16),
        pid: parseInt(pid, 16),
        vendor: await read(dir + '/manufacturer'),
        product: await read(dir + '/product'),
      }
    dir = path.dirname(dir)
  }
}
export const dialout =
  'Check the device group. For dialout run sudo usermod -aG dialout "$(id -un)", then log out and log in again or reconnect SSH and restart the client.'
export async function permissions(port) {
  return fs.access(port, fs.constants.R_OK | fs.constants.W_OK).then(
    () => true,
    () => false,
  )
}
export async function linuxPorts(root = '') {
  const dev = root + '/dev',
    byId = dev + '/serial/by-id',
    fallback = new Map()
  for (const id of await fs.readdir(byId).catch(() => [])) {
    const target = await fs.realpath(byId + '/' + id).catch(() => null)
    const chip = /ch34|wch|1a86/i.test(id)
      ? 'CH340'
      : /ftdi|0403/i.test(id)
        ? 'FTDI'
        : /cp210|silicon.labs|10c4/i.test(id)
          ? 'CP2102'
          : /pl2303|prolific|067b/i.test(id)
            ? 'PL2303'
            : null
    if (chip && target) fallback.set(target, chip)
  }
  const names = (await fs.readdir(dev)).filter((x) => /^tty(USB|ACM)\d+$/.test(x))
  return Promise.all(
    names.map(async (name) => {
      const port = dev + '/' + name,
        usb = await ancestor(root + '/sys/class/tty/' + name)
      const accessible = await permissions(port)
      const chip_hint =
        chips.get(usb?.vid) ?? fallback.get(await fs.realpath(port).catch(() => null)) ?? null
      return { port, chip_hint, accessible, ...(!accessible ? { permission_hint: dialout } : {}) }
    }),
  )
}
export async function linuxLinks(root = '') {
  const base = root + '/sys/class/net',
    links = []
  for (const device of await fs.readdir(base).catch(() => [])) {
    const dir = base + '/' + device,
      usb = await ancestor(dir)
    if (!usb) continue
    const driver = path.basename(await fs.realpath(dir + '/device/driver').catch(() => ''))
    if (
      !(usb.vid === 0x0525 && usb.pid === 0xa4a2) &&
      !brand.test([usb.vendor, usb.product, driver].join(' '))
    )
      continue
    links.push({
      ...usb,
      device,
      name: usb.product || device,
      active: (await read(dir + '/carrier')) === '1',
      direct: true,
    })
  }
  return links
}
async function winLinks(ps) {
  const raw = await ps(
    "ConvertTo-Json -Compress -InputObject @(Get-NetAdapter | Where-Object {$_.PnPDeviceID -like 'USB*'} | Select-Object Name,InterfaceDescription,ifIndex,Status,DriverProvider)",
  )
  return JSON.parse(raw || '[]').flatMap((a) => {
    const label = [a.Name, a.InterfaceDescription, a.DriverProvider].join(' ')
    return (brand.test(label) || legacy.test(label)) && Number.isInteger(a.ifIndex)
      ? [
          {
            device: String(a.ifIndex),
            name: a.Name,
            vendor: a.DriverProvider || '',
            product: a.InterfaceDescription,
            active: a.Status === 'Up',
            direct: brand.test(label),
          },
        ]
      : []
  })
}
export async function usbDiscovery(timeout, native, ps, probe) {
  const mac = process.platform === 'darwin',
    win = process.platform === 'win32'
  const links = mac
    ? macLinks(
        (await registry(native)).ethernet,
        await native('networksetup', ['-listallhardwareports']),
      )
    : win
      ? await winLinks(ps)
      : await linuxLinks()
  const addresses = os.networkInterfaces(),
    probes = []
  await Promise.all(
    links.map(async (link) => {
      const { device } = link
      const rows = addresses[win ? link.name : device] || []
      link.host_ipv4 = rows.filter((x) => x.family === 'IPv4').map((x) => x.address)
      if (mac) link.active = /status:\s*active\b/.test(await native('ifconfig', [device]))
      if (
        !link.active ||
        link.direct === false ||
        !/^[\w.-]+$/.test(device) ||
        device.startsWith('-')
      )
        return
      const check = async (host, family, source) =>
        probes.push({
          ...(await probe(host, Math.min(1500, timeout), 22, source)),
          family,
          interface: device,
        })
      // Never route default board addresses through the host's LAN or VPN.
      for (const prefix of networks) {
        const source = link.host_ipv4.find((x) => x.startsWith(prefix))
        const target = prefix + '10'
        if (!source || link.host_ipv4.includes(target)) continue
        const route = mac
          ? await native('route', ['-n', 'get', target])
          : win
            ? await ps(
                '(Find-NetRoute -RemoteIPAddress ' +
                  target +
                  ').InterfaceIndex | Select-Object -First 1',
              )
            : await native('ip', ['route', 'get', target])
        const via = win ? route.trim() : route.match(/(?:interface:|\bdev)\s+(\S+)/)?.[1]
        if (via === device) await check(target, 4, source)
      }
      const own = rows.filter((x) => x.family === 'IPv6').map((x) => x.address)
      if (!own.some((x) => /^fe[89ab]/i.test(x))) return
      const wait = Math.min(1200, timeout)
      // Darwin loops the first reply back to us. Keep listening for the peer,
      // but expire before the second transmission (2 seconds).
      let echo = ''
      if (mac)
        echo = await native('ping6', ['-n', '-c', '2', '-i', '2', '-I', device, 'ff02::1'], wait)
      else if (win) await native('ping.exe', ['-6', '-n', '1', 'ff02::1%' + device], wait)
      else
        echo = await native(
          'ping',
          ['-6', '-n', '-c', '2', '-i', '2', '-I', device, 'ff02::1%' + device],
          wait,
        )
      const listing = mac
        ? await native('ndp', ['-an'], wait)
        : win
          ? await ps(
              'Get-NetNeighbor -AddressFamily IPv6 -InterfaceIndex ' +
                device +
                ' | Where-Object {$_.State -notmatch "Incomplete|Unreachable"} | ForEach-Object {$_.IPAddress + " dev " + $_.InterfaceIndex}',
            )
          : await native('ip', ['-6', 'neigh', 'show', 'dev', device], wait)
      await Promise.all(
        neighbors(listing + '\n' + echo, device, own, !win && !mac).map((host) => check(host, 6)),
      )
    }),
  )
  return diagnose(links, probes)
}
