import { exec, identity, forward, sftp, sync } from './ssh.mjs'
import { fail, quote } from './common.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs/promises'
import probe from './probe.py'
import vision from './vision.py'
export async function metrics(d) {
  const { homeDir, ...info } = await identity(d)
  const r = await exec(d, { command: 'python3 -B -c ' + quote(probe), timeout_s: 12 })
  if (r.exit_code !== 0) return { ...info, diagnostic: 'Python 3 probe unavailable', bpu_percent: null }
  return { ...info, ...JSON.parse(r.stdout.trim().split('\n').at(-1)) }
}
export async function first(d, { mode = 'auto', local_output_dir = '.', preview_port = 8080 }) {
  const started = Date.now(),
    steps = []
  const { model, homeDir } = await identity(d)
  if (!model || model !== d.info.model || !/\b(RDK|Hobot)\b/i.test(model) || !homeDir?.startsWith('/'))
    fail('ERR_BPU_UNAVAILABLE', 'Unrecognized board')
  steps.push({ step: 1, model })
  const check = await metrics(d)
  steps.push({ step: 2, check })
  if (
    !check.bpu_nodes?.length ||
    !check.modules.cv2 ||
    !check.modules.numpy ||
    check.root_free_bytes < 10485760
  )
    fail('ERR_BPU_UNAVAILABLE', 'Check BPU, Python, OpenCV, NumPy and free space', { steps })
  const uid = randomUUID(),
    root = homeDir + '/rdk_first_run',
    dir = root + '/' + uid
  const made = await exec(d, {
    command:
      'umask 077; test ! -L ' + quote(root) + ' && mkdir -p ' + quote(root) + ' && mkdir ' + quote(dir),
  })
  if (made.exit_code !== 0) fail('ERR_PATH', 'Cannot create isolated deployment')
  await sftp(d, async (call) => {
    for (const [file, data] of [
      ['vision.py', vision],
      ['probe.py', probe],
    ])
      await call('writeFile', dir + '/' + file, Buffer.from(data), { flag: 'wx' })
  })
  steps.push({ step: 3, workspace: '~/rdk_first_run/' + uid })
  let job_id, tunnel
  async function stop() {
    if (job_id) {
      await exec(d, { background: 'stop', job_id })
      job_id = undefined
    }
  }
  async function launch(which) {
    const job = await exec(d, {
      command: 'ulimit -c 0 && exec python3 -B -u vision.py ' + which,
      cwd: dir,
      background: 'start',
      timeout_s: 360,
      env: { TMPDIR: dir, OPENBLAS_NUM_THREADS: '1' },
    })
    job_id = job.job_id
    for (let i = 0; i < 180; i++) {
      await sleep(200)
      const r = await exec(d, { job_id, background: 'logs' })
      const line = r.stdout.match(/RDK_RESULT (.*)\n/)
      if (line) return JSON.parse(line[1])
      if (!r.running || i === 179) {
        const diagnostic = r.stderr.trim().split('\n').at(-1)?.slice(0, 240)
        await stop()
        if (which === 'auto') {
          steps[2].camera_retry = 'Auto process failed; retry offline'
          return launch('offline')
        }
        fail('ERR_BPU_UNAVAILABLE', 'Vision run failed', { steps, diagnostic, exit_code: r.exit_code })
      }
    }
  }
  try {
    const data = await launch(mode)
    const report = { model, ...data }
    if (data.mode === 'camera') {
      tunnel = await forward(d, { action: 'start', local_port: preview_port, remote_port: data.port })
      Object.assign(report, {
        preview_url: 'http://127.0.0.1:' + tunnel.local_port + '/',
        local_port: tunnel.local_port,
        job_id,
      })
    } else await stop()
    await fs.mkdir(local_output_dir, { recursive: true })
    report.artifact = path.resolve(local_output_dir, 'rdk-' + uid + '.jpg')
    await sync(d, {
      direction: 'download',
      local_path: report.artifact,
      remote_path: dir + '/result.jpg',
    })
    steps.push(
      { step: 4, frames: data.frames, artifact: report.artifact },
      {
        step: 5,
        next:
          data.mode === 'camera'
            ? 'Stop job and tunnel after preview; preview expires after 5 minutes'
            : 'Inspect the annotated image and BPU samples',
      },
    )
    return { ...report, steps, duration_ms: Date.now() - started }
  } catch (e) {
    if (tunnel) await forward(d, { action: 'stop', local_port: tunnel.local_port })
    await stop()
    throw e
  }
}
