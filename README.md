# RDK Hardware MCP

一个在开发机运行的 MCP 服务。通过串口或 SSH 连接 RDK，在板端执行命令、传输文件、读取指标、转发预览，并用板载模型完成首次 BPU 目标检测。

## 启动

使用 Node.js 22 或更高版本。取出 `dist/rdk-hardware-mcp.mjs` 即可运行，发布时请一并保留第三方许可声明。默认使用 stdio，标准输出只发送 JSON-RPC。

```sh
node dist/rdk-hardware-mcp.mjs
# 可选，在可信单用户环境启用本地 HTTP
node dist/rdk-hardware-mcp.mjs --http --port 8787
```

stdio 客户端配置示例，按客户端工作目录调整文件位置。

```json
{
  "mcpServers": {
    "rdk-hardware": {
      "command": "node",
      "args": ["dist/rdk-hardware-mcp.mjs"]
    }
  }
}
```

包的命令入口为 `rdk-hardware-mcp`。HTTP 客户端连接 `http://127.0.0.1:8787/mcp`。采用 Streamable HTTP 的无状态 JSON 响应模式，POST 请求发送 `Content-Type: application/json`。通知返回 202，GET 流未启用。仅允许准确的回环 Host，存在 Origin 时要求同源。

## 从发现到检测

1. 先用 `rdk_discover_devices`，按需指定 `channels`。仅查已保存设备时传 `{"channels":["profiles"]}`。SSH 端口可达不能证明已认证。
2. 使用 `rdk_ssh_connect`。首次信任前通过独立渠道核对目标，优先使用密钥。密码登录时只传环境变量名，例如 `{"host":"rdk.local","username":"sunrise","auth_method":"env","password_env":"RDK_BOARD_PASS"}`。从客户端进程的环境注入值。
3. 将返回的 `device_id` 传给 `rdk_device_metrics`。核对型号、系统、内存以及 BPU 节点。返回的连接和任务句柄仅在当前服务进程有效。
4. 调用 `rdk_first_run`，例如 `{"device_id":"<handle>","mode":"offline","local_output_dir":"./results"}`。默认 auto 会尝试摄像头，使用前须取得拍摄许可。无可用帧时自动使用板端样图。camera 强制相机模式，失败时报告诊断。
5. 查看返回的五步报告、JPEG 和预览地址。预览结束后先用 `rdk_port_forward` 的 stop 关闭本机端口，再用 `rdk_ssh_exec` 的 stop 停止对应 job。远端预览最多运行约五分钟。

### 接口

用 `tools/list` 获取完整输入 schema。工具错误在 `isError`、`structuredContent.code` 和文本 JSON 中返回。

|工具|用途与关键参数|
|---|---|
|rdk_discover_devices|serial、usb、wifi、profiles 四通道，可选 timeout_ms 和已获授权的私网 IPv4 /24 至 /32 subnet。仅在识别出的活动 USB 直连网卡上探测，IPv4 目标须有同接口路由。IPv6 链路本地地址须保留 %接口 作用域。|
|rdk_serial_exec|port、baudrate、command、wake、capture_ms、timeout_ms、expect_login。默认只读并保留启动日志。确认空闲且不在引导或密码提示时可省略 command 并传 wake:true 发送单个回车。中英文末尾提示分别返回 login_prompt、password_prompt。，默认 115200 波特、采集 3 秒。|
|rdk_wifi_configure|device_id、channel、scan_only 或 ssid 加 password_env / password_ref。串口模式使用已登录的端口路径作为 device_id，引用可写 env:变量名。|
|rdk_flash_list_targets|只返回能识别的外置介质。|
|rdk_flash_write_image|原始镜像 image_url_or_path、sha256、target_disk，两阶段确认。dry_run 也需要确认，默认 eject。详见 [安全规则](SECURITY.md)。|
|rdk_ssh_connect|host、port、username、auth_method、private_key_path、password_env、alias、install_pubkey。默认端口 22，默认关闭安装公钥。|
|rdk_ssh_exec|command、cwd、env、source_tros、timeout_s。后台 start 返回 job_id，logs 和 stop 只需指定对应任务。每路最多保留最近约 1 MiB 文本。|
|rdk_sync_files|direction 取 upload 或 download，local_path、remote_path 指向具体文件或目录。ignore 额外排除精确名称。|
|rdk_port_forward|action 取 start、list 或 stop。remote_host 默认回环，remote_port 为目标。local_port 被占用时默认顺延，auto_fallback 可关闭。|
|rdk_device_metrics|读取系统版本、CPU 采样、内存、根分区、温度、BPU 和摄像头线索。缺失值保留 null 或明确诊断。|
|rdk_first_run|mode、local_output_dir、preview_port。默认预览端口 8080。模型运行在板端，开发机只负责部署、取回与转发。|

### 板端依赖与指标

需要 Linux、Bash、SSH/SFTP 和 Python 3。检测还需要 NumPy、OpenCV、BPU 驱动及匹配的官方运行时、模型和样图。脚本部署到 `~/rdk_first_run/<随机目录>`，无远端下载或安装。X3 使用 pyeasy_dnn 和 YOLOv5s v6，X5 及 S 系列使用 hbm_runtime 和 640 像素 NV12 YOLO11n detect。查找范围包括 `/opt/hobot/model`、`/app/pydev_demo`、`/app/model/basic`。其他模型布局、仅有命令行运行时或没有样图时可能无法完成检测。

USB 和 V4L2 通过 OpenCV 取帧，MIPI 还会参考内核传感器信息并尝试 hobot_vio。占用检查依赖 fuser，传感器条目本身不能证明摄像头存在。标注数字是 COCO 类别序号和置信度。预热后统计模型调用平均耗时 latency_ms，fps 以实际处理帧数除以采集、预处理、推理、后处理及采样总时间。duration_ms 还包含部署和回传。bpu_samples 是设备级读数，可能包含其他负载。

## 远端知识查询

独立的只读客户端固定访问 <https://rdk.d-robotics.cc/mcp>，仅在显式调用时发出请求。不会自动把本机日志、资产或板端结果发往知识服务。

```sh
node dist/rdk-hardware-mcp.mjs --knowledge-check
node dist/rdk-hardware-mcp.mjs --knowledge search_docs '{"query":"RDK X5 BPU","limit":2}'
```

支持 get_status、list_manuals、list_toc、search_docs、get_page、search_skills、get_skill。模块导出 `knowledge()`，握手后可读 `client.tools` 获取远端当前 schema，并以同名方法传入对象。技能检索只返回目录候选。

## 平台和验证

|开发机|本机适配|验证范围|
|---|---|---|
|macOS arm64|diskutil、ioreg、python3、networksetup、ndp、ping6、dns-sd|真实 MCP、六板 SSH/SFTP/转发与 BPU，磁盘只读枚举和根盘拒绝|
|Linux x64 / arm64|lsblk、findmnt、python3、ip、ping、avahi-browse、eject|磁盘筛选模拟，开发机未实测|
|Windows x64|PowerShell、Get-Disk、SerialPort、Get-NetAdapter|磁盘筛选模拟，开发机未实测|

```sh
npm ci --registry=https://registry.npmmirror.com
npm test
npm run build
```

项目禁用安装脚本和可选原生依赖。构建使用 esbuild-wasm，移除 ssh2 原生加速路径，Ed25519 支持检测使用临时密钥。测试会复制单文件到空目录并启动 stdio 和短时回环 HTTP，端口监听权限必须可用。自动化不会写入或弹出真实磁盘。

实板验证仅用于授权环境。手动准备仓外 `~/.rdk-mcp/local-verify.json`，权限 0600。内容为数组，每项提供 alias、host、username、password_env、expected_model、fingerprint，可选 port。fingerprint 为经独立核对的 SHA256 主机公钥指纹。为每个别名提供独立的输出目录或使用空目录。运行 `node scripts/live.mjs ../private-results`，可在目录后追加别名限定范围。工具会建立连接、在指定临时目录写自有测试文件、尝试摄像头并保存本机证据。仅在设备空闲且获准拍摄时运行。请勿将结果目录加入仓库。

## 故障定位

- ERR_USB_SUBNET_MISMATCH 仅说明 IPv4 网段不符。优先检查 probes 中已连通的 IPv6 条目。suggestions 只展示静态地址示例，核对板端网段、地址冲突与网络授权后再决定是否手动应用。
- ERR_DRIVER_MISSING 或 ERR_SERIAL_OPEN_FAILED 时检查线缆、USB 网络驱动、串口占用和系统权限。
- ERR_SSH_AUTH_FAILED 时核对用户名、环境引用、密钥和主机指纹。ERR_SSH_UNREACHABLE 时检查目标和端口。
- ERR_PORT_BUSY 时换本机端口，或允许自动顺延。
- ERR_BPU_UNAVAILABLE 时查看失败步骤、Python 包、模型和样图，必要时明确选择 offline。
- 存储与命令拦截见 [SECURITY.md](SECURITY.md)。工作流说明位于 [skills](skills)。
