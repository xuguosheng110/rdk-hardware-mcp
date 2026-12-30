import { XMLParser } from 'fast-xml-parser'
import { createHash } from 'node:crypto'
import { runFile, fail } from './common.mjs'
import fs from 'node:fs/promises'

async function run(exe, ...args) {
  return (await runFile(exe, args, { timeout: 30000, maxBuffer: 4194304 })).stdout
}
export function plist(xml) {
  const root = new XMLParser({ preserveOrder: true, parseTagValue: false })
    .parse(xml)
    .find((x) => x.plist).plist[0]
  function read(node) {
    if (node.dict) {
      const v = {}
      for (let i = 0; i < node.dict.length; i += 2) v[read(node.dict[i])] = read(node.dict[i + 1])
      return v
    }
    if (node.array) return node.array.map(read)
    if (node.true) return true
    if (node.false) return false
    return Object.values(node)[0]?.[0]?.['#text']
  }
  return read(root)
}
function summary(target_disk, model, size, id) {
  if (!id || !model || !Number.isSafeInteger(+size) || +size <= 0) return null
  return {
    target_disk,
    model,
    size: +size,
    identity: createHash('sha256')
      .update(JSON.stringify([target_disk, model, size, id]))
      .digest('hex'),
  }
}
const mounted = (p) => p && !/^\/(?:media|run\/media|Volumes)\//.test(p)
export function linuxTargets(disks, root) {
  const tree = (d) => [d, ...(d.children ?? []).flatMap(tree)]
  if (
    !/^\/dev\/[\w.-]+$/.test(root) ||
    !disks.some((d) => tree(d).some((n) => n.path === root && n.mountpoints?.includes('/')))
  )
    return []
  return disks
    .flatMap((d) => {
      if (
        !/^\/dev\/(sd[a-z]+|mmcblk\d+)$/.test(d.path) ||
        d.type !== 'disk' ||
        ![true, 1].includes(d.rm) ||
        ![false, 0].includes(d.ro) ||
        !d.serial?.trim() ||
        disks.filter((x) => x.serial === d.serial).length !== 1
      )
        return []
      if (
        tree(d).some(
          (n) =>
            !['disk', 'part'].includes(n.type) ||
            n.path === root ||
            !Array.isArray(n.mountpoints) ||
            n.mountpoints.some(mounted),
        )
      )
        return []
      return [summary(d.path, d.model, d.size, d.serial)]
    })
    .filter(Boolean)
}
export function winTargets(disks) {
  if (!disks.some((d) => d.IsSystem === true) || !disks.some((d) => d.IsBoot === true)) return []
  return disks
    .filter(
      (d) =>
        d.BusType === 'USB' &&
        d.IsSystem === false &&
        d.IsBoot === false &&
        d.IsReadOnly === false &&
        d.IsOffline === false &&
        d.Safe === true &&
        Number.isInteger(d.Number) &&
        d.Number >= 0 &&
        d.SerialNumber?.trim() &&
        d.UniqueId &&
        disks.filter((x) => x.UniqueId === d.UniqueId).length === 1,
    )
    .map((d) =>
      summary('\\\\.\\PhysicalDrive' + d.Number, d.FriendlyName, d.Size, [
        d.UniqueId,
        d.SerialNumber,
      ]),
    )
    .filter(Boolean)
}
export function macTarget(d, root) {
  if (
    !/^disk\d+$/.test(d.DeviceIdentifier) ||
    d.DeviceNode !== '/dev/' + d.DeviceIdentifier ||
    d.Internal !== false ||
    d.WholeDisk !== true ||
    d.RemovableMedia !== true ||
    d.VirtualOrPhysical !== 'Physical' ||
    d.Writable !== true ||
    d.Ejectable !== true ||
    !d.DeviceTreePath ||
    !d.instance ||
    !root?.ParentWholeDisk ||
    root.Internal !== true ||
    root.ParentWholeDisk === d.DeviceIdentifier
  )
    return null
  return summary(d.DeviceNode, d.MediaName, d.TotalSize ?? d.Size, [d.DeviceTreePath, d.instance])
}
const ps = (script) =>
  run(
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "$ErrorActionPreference='Stop';" + script,
  )
const diskutil = async (...args) => plist(await run('diskutil', ...args))
async function linuxDisks() {
  return JSON.parse(
    await run(
      'lsblk',
      '-J',
      '-b',
      '-p',
      '-o',
      'NAME,PATH,TYPE,RM,TRAN,SIZE,MODEL,SERIAL,MOUNTPOINTS,RO',
    ),
  ).blockdevices
}
export async function enumerate() {
  try {
    switch (process.platform) {
      case 'linux':
        return linuxTargets(await linuxDisks(), (await run('findmnt', '-no', 'SOURCE', '/')).trim())
      case 'darwin': {
        const root = await diskutil('info', '-plist', '/')
        const list = await diskutil('list', '-plist', 'external')
        const media = plist(await run('ioreg', '-a', '-r', '-c', 'IOMedia'))
        const result = []
        for (const item of list.AllDisksAndPartitions) {
          if (
            !/^disk\d+$/.test(item.DeviceIdentifier) ||
            item.Partitions?.some((x) => mounted(x.MountPoint))
          )
            continue
          const d = await diskutil('info', '-plist', item.DeviceIdentifier)
          const matches = media.filter(
            (m) => m.Whole === true && m['BSD Name'] === item.DeviceIdentifier,
          )
          if (matches.length !== 1) continue
          d.instance = matches[0].IORegistryEntryID
          const disk = macTarget(d, root)
          if (disk) result.push(disk)
        }
        return result
      }
      case 'win32':
        return winTargets(
          [].concat(
            JSON.parse(
              await ps(
                "Get-Disk | Select-Object Number,FriendlyName,Size,SerialNumber,UniqueId,IsSystem,IsBoot,IsOffline,IsReadOnly,@{n='BusType';e={$_.BusType.ToString()}},@{n='Safe';e={@(Get-Partition -DiskNumber $_.Number | Where-Object { $_.IsSystem -or $_.IsBoot -or $_.DriveLetter -or $_.AccessPaths.Count -gt 1 }).Count -eq 0}} | ConvertTo-Json -Compress",
              ),
            ),
          ),
        )
    }
  } catch {
    return []
  }
  return []
}
export async function prepare(target) {
  if (process.platform === 'darwin') await run('diskutil', 'unmountDisk', target)
  if (process.platform === 'linux') {
    const disk = (await linuxDisks()).find((d) => d.path === target)
    if (!disk) fail('ERR_SYSTEM_DISK_BLOCKED', 'Disk detached')
    if ([disk, ...(disk.children ?? [])].some((n) => n.mountpoints.some(Boolean)))
      fail('ERR_MOUNTED', 'Unmount removable partitions before writing')
  }
}
export async function openDisk(target) {
  const h = await fs.open(
    target,
    fs.constants.O_WRONLY | (fs.constants.O_EXCL ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  )
  try {
    if (process.platform !== 'win32') {
      const [a, b] = await Promise.all([h.stat(), fs.lstat(target)])
      if (!a.isBlockDevice() || a.rdev !== b.rdev || a.ino !== b.ino)
        fail('ERR_SYSTEM_DISK_BLOCKED', 'Device changed')
    }
    return h
  } catch (e) {
    await h.close()
    throw e
  }
}
export async function eject(target) {
  if (process.platform === 'darwin') return run('diskutil', 'eject', target)
  if (process.platform === 'linux') return run('eject', target)
  const i = Number(target.match(/\d+$/)[0])
  return ps(
    "$id=(Get-CimInstance Win32_DiskDrive -Filter 'Index=" +
      i +
      "').PNPDeviceID; $api=Add-Type -Name Media -Namespace Rdk -PassThru -MemberDefinition '[DllImport(\"cfgmgr32.dll\", CharSet=CharSet.Unicode)] public static extern int CM_Locate_DevNodeW(out uint n,string id,uint f); [DllImport(\"cfgmgr32.dll\", CharSet=CharSet.Unicode)] public static extern int CM_Request_Device_EjectW(uint n,IntPtr v,IntPtr s,uint l,uint f);'; [uint32]$n=0; if(!$id -or $api::CM_Locate_DevNodeW([ref]$n,$id,0) -or $api::CM_Request_Device_EjectW($n,[IntPtr]::Zero,[IntPtr]::Zero,0,0)){throw 'Eject failed'}",
  )
}
