import Ajv from 'ajv'
import { fail } from './common.mjs'
const string = { type: 'string', minLength: 1, maxLength: 32768, pattern: '^[^\\u0000]*$' }
const choice = (...values) => ({ type: 'string', enum: values })
const list = (items) => ({ type: 'array', items, uniqueItems: true })
const bool = { type: 'boolean' }
const int = (minimum = 1, maximum = 65535) => ({ type: 'integer', minimum, maximum })
const def = (schema, value) => ({ ...schema, default: value })
const port = int(),
  device_id = string,
  command = string,
  password_env = { ...string, pattern: '^[A-Za-z_]\\w*$' },
  timeout_ms = int(1, 120000)
const ajv = new Ajv({ useDefaults: true, ownProperties: true })
const validators = new Map()
function tool(suffix, description, properties, required = []) {
  const name = 'rdk_' + suffix
  const inputSchema = { type: 'object', additionalProperties: false, properties, required }
  validators.set(name, ajv.compile(inputSchema))
  return { name, description, inputSchema }
}
export const tools = [
  tool(
    'discover_devices',
    'Discover local serial ports, USB networking, mDNS and saved profiles. Only supply an authorized local CIDR.',
    { channels: list(choice('serial', 'usb', 'wifi', 'profiles')), subnet: string, timeout_ms },
  ),
  tool(
    'serial_exec',
    'Read console or send one command. Only set wake to send a single CR on an idle console without a command. Use a discovered serial device.',
    {
      port: string,
      baudrate: def(int(50, 4000000), 115200),
      command,
      capture_ms: def(int(1, 120000), 3000),
      timeout_ms: def(timeout_ms, 8000),
      expect_login: bool,
      wake: bool,
    },
    ['port'],
  ),
  tool(
    'wifi_configure',
    'Scan or join WiFi using a password reference (environment variable name). Confirm network changes first.',
    {
      device_id,
      ssid: string,
      password_ref: string,
      password_env,
      channel: def(choice('ssh', 'serial'), 'ssh'),
      scan_only: bool,
    },
    ['device_id'],
  ),
  tool('flash_list_targets', 'List positively identified external media only.', {}),
  tool(
    'flash_write_image',
    'Verify raw image. Present summary and obtain explicit approval before repeating with confirmation. Use dry_run for checks.',
    {
      image_url_or_path: string,
      sha256: { ...string, pattern: '^[A-Fa-f0-9]{64}$' },
      target_disk: string,
      confirm_token: string,
      dry_run: bool,
      eject: def(bool, true),
    },
    ['image_url_or_path', 'sha256', 'target_disk'],
  ),
  tool(
    'ssh_connect',
    'Connect with a key or environment reference. Installing a public key requires separate consent.',
    {
      host: string,
      port: def(port, 22),
      username: string,
      auth_method: choice('key', 'password', 'env'),
      private_key_path: string,
      password_env,
      alias: string,
      install_pubkey: def(bool, false),
    },
    ['host'],
  ),
  tool(
    'ssh_exec',
    'Run a trusted board command or manage this session’s jobs. Logs and stop require job_id.',
    {
      device_id,
      command,
      cwd: string,
      env: {
        type: 'object',
        propertyNames: { pattern: '^[A-Za-z_]\\w*$' },
        additionalProperties: string,
      },
      source_tros: def(bool, false),
      timeout_s: def(int(1, 86400), 60),
      background: def(choice('none', 'start', 'logs', 'stop'), 'none'),
      job_id: string,
    },
    ['device_id'],
  ),
  tool(
    'sync_files',
    'Transfer one file or a directory over SFTP. Existing files may be replaced.',
    {
      device_id,
      direction: choice('upload', 'download'),
      local_path: string,
      remote_path: string,
      ignore: list(string),
    },
    ['device_id', 'direction', 'local_path', 'remote_path'],
  ),
  tool(
    'port_forward',
    'Start, stop or list loopback SSH forwards. Stop by local_port.',
    {
      device_id,
      action: choice('start', 'stop', 'list'),
      local_port: port,
      remote_host: def(string, '127.0.0.1'),
      remote_port: port,
      auto_fallback: def(bool, true),
    },
    ['device_id', 'action'],
  ),
  tool(
    'device_metrics',
    'Read board, CPU, memory, BPU, storage and thermal samples.',
    { device_id },
    ['device_id'],
  ),
  tool(
    'first_run',
    'Check the board and run BPU detection. Auto tries a camera before offline sample. Stop preview using job_id and local_port.',
    {
      device_id,
      mode: def(choice('auto', 'camera', 'offline'), 'auto'),
      local_output_dir: string,
      preview_port: def(port, 8080),
    },
    ['device_id'],
  ),
]
export function validate(name, args) {
  if (!validators.get(name)?.(args)) fail('ERR_ARGUMENT', 'Unknown tool or invalid arguments')
  if (
    name === 'rdk_wifi_configure' &&
    !args.scan_only &&
    (!args.ssid || !!args.password_ref === !!args.password_env)
  )
    fail('ERR_ARGUMENT', 'Supply SSID and one secret reference')
  if (
    name === 'rdk_ssh_exec' &&
    (['logs', 'stop'].includes(args.background) ? !args.job_id : !args.command)
  )
    fail('ERR_ARGUMENT', 'Missing job ID or command')
  return args
}
