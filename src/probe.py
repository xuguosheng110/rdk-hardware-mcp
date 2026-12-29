import glob, json, os, re, shutil, time, subprocess, importlib.util
from pathlib import Path


def read(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return ''


def cpu():
    parts = list(map(int, read('/proc/stat').splitlines()[0].split()[1:9]))
    return sum(parts), sum(parts[3:5])


def sample():
    paths = sorted(glob.glob('/sys/devices/system/bpu/bpu*/ratio'))
    paths = paths or ['/sys/devices/system/bpu/ratio'] + glob.glob('/sys/class/bpu/*/ratio')
    data = {p: float(read(p).rstrip('%')) for p in paths if re.fullmatch(r'\d+(\.\d+)?%?', read(p))}
    if data:
        return data
    if shutil.which('hrut_somstatus'):
        try:
            proc = subprocess.run(['hrut_somstatus'], capture_output=True, timeout=1, text=True)
            for k, v in re.findall(r'(BPU\s*\d*).*?([\d.]+)%', proc.stdout, re.I):
                data['hrut_somstatus/' + k] = float(v)
        except subprocess.TimeoutExpired:
            pass
    return data or None


def probe():
    total, idle = cpu()
    time.sleep(.2)
    t, i = cpu()
    mem = dict(re.findall(r'(\w+):\s+(\d+)', read('/proc/meminfo')))
    thermal = {p: int(read(p))/1000 for p in glob.glob('/sys/class/thermal/thermal_zone*/temp')
               if read(p).lstrip('-').isdigit()}
    cameras = {}
    for p in sorted(glob.glob('/sys/class/video4linux/video*')):
        name = read(p+'/name')
        bus = os.path.realpath(p)
        if '/usb' in bus or 'usb' in name.lower() or 'uvc' in bus:
            cameras['/dev/'+os.path.basename(p)] = 'USB'
        elif re.search('camera|csi|mipi', name, re.I):
            cameras['/dev/'+os.path.basename(p)] = 'MIPI'
    sensors = sorted({read(p) for p in glob.glob('/sys/bus/i2c/devices/*/name')
                      if re.match(r'(imx|ov|gc|sc|os)\d', read(p), re.I)})
    return dict(load=os.getloadavg(), cpu_percent=round(100*(1-(i-idle)/(t-total)), 2) if t>total else None,
                ram_total_kib=int(mem['MemTotal']), ram_used_kib=int(mem['MemTotal'])-int(mem['MemAvailable']),
                thermal_c=thermal or None, root_free_bytes=shutil.disk_usage('/').free,
                bpu_percent=sample(), bpu_nodes=glob.glob('/dev/bpu*'), bpu_driver=os.path.isdir('/sys/devices/system/bpu'),
                python=os.sys.version.split()[0], modules={m:importlib.util.find_spec(m) is not None
                for m in ['hobot_dnn','hbm_runtime','cv2','numpy','hobot_vio']},
                hrt_model_exec=shutil.which('hrt_model_exec'), tros=glob.glob('/opt/tros/**/setup.bash',recursive=False)
                +glob.glob('/opt/tros/setup.bash'), cameras=cameras, mipi_sensors=sensors)


if __name__ == '__main__':
    print(json.dumps(probe()))
