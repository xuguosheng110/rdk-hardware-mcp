import os, sys, time, json, glob, signal, select, shutil, subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer
import cv2
import numpy as np
from probe import probe, sample

cv2.setNumThreads(1)


def first(*patterns):
    for pattern in patterns:
        for path in sorted(glob.glob(pattern)):
            if os.path.isfile(path):
                return path
    raise FileNotFoundError(patterns[0])


class Yolo11:
    """Decode the six NHWC heads of the preinstalled NV12 COCO detector."""
    def __init__(self, path):
        import hbm_runtime
        self.rt = hbm_runtime.HB_HBMRuntime(path)
        self.name = self.rt.model_names[0]
        self.inputs = self.rt.input_names[self.name]
        self.outputs = self.rt.output_names[self.name]
        self.quant = self.rt.output_quants[self.name]
        if len(self.outputs) != 6 or len(self.inputs) not in (1,2):
            raise ValueError("Unsupported model layout")

    def pre_process(self, image):
        h,w = image.shape[:2]
        self.scale = 640/max(h,w)
        width,height = round(w*self.scale),round(h*self.scale)
        self.left,self.top = (640-width)//2,(640-height)//2
        canvas = np.full((640,640,3),114,np.uint8)
        canvas[self.top:self.top+height,self.left:self.left+width] = cv2.resize(image,(width,height))
        y,u,v = np.split(cv2.cvtColor(canvas,cv2.COLOR_BGR2YUV_I420).ravel(),[409600,512000])
        chroma = np.stack([u,v],axis=-1)
        if len(self.inputs)==1:
            planes=[np.concatenate([y,chroma.ravel()]).reshape(1,960,640,1)]
        else:
            planes=[y.reshape(1,640,640,1),chroma.reshape(1,320,320,2)]
        return {self.name:dict(zip(self.inputs,planes))}

    def forward(self, inputs):
        return self.rt.run(inputs)[self.name]

    def post_process(self, results, w, h):
        def head(name, channels):
            array = results[name].astype(np.float32,copy=False)
            q = self.quant[name]
            if q.quant_type == 1:
                layout=[1]*array.ndim
                if q.scale.size>1:
                    layout[q.axis]=-1
                array = (array-q.zero_point.reshape(layout))*q.scale.reshape(layout)
            return array.reshape(-1,channels)

        boxes,classes,scores=[],[],[]
        for i,stride in enumerate((8,16,32)):
            logits = head(self.outputs[2*i],80)
            raw = logits.max(axis=1)
            idx = np.flatnonzero(raw >= np.log(.35/.65))
            if not len(idx):
                continue
            cls = logits[idx].argmax(axis=1)
            dist = head(self.outputs[2*i+1],64)[idx].reshape(-1,4,16)
            prob = np.exp(dist-dist.max(axis=2,keepdims=True))
            sides = (prob @ np.arange(16))/prob.sum(axis=2)*stride
            row,col = np.divmod(idx,640//stride)
            centers = (np.column_stack((col,row))+.5)*stride
            xy = (centers-sides[:,:2]-[self.left,self.top])/self.scale
            wh = (sides[:,:2]+sides[:,2:])/self.scale
            boxes.extend(np.column_stack((xy,wh)).tolist())
            classes.extend(cls.tolist())
            scores.extend((1/(1+np.exp(-raw[idx]))).tolist())
        if not boxes:
            return [],[],[]
        shifted = [[x+c*8192,y,bw,bh] for (x,y,bw,bh),c in zip(boxes,classes)]
        keep = np.asarray(cv2.dnn.NMSBoxes(shifted,scores,.35,.45),dtype=int).ravel()
        selected = np.asarray(boxes)[keep]
        selected[:,2:] += selected[:,:2]
        return selected.clip(0,[w,h,w,h]),np.asarray(classes)[keep],np.asarray(scores)[keep]


class Detector:
    def __init__(self):
        self.path = first('/opt/hobot/model/*/basic/yolo11n_detect*640*nv12.hbm',
                          '/app/pydev_demo/*detection_sample/*yolo11/yolo11n_detect*nv12.bin',
                          '/app/model/basic/yolo11n_detect*nv12.*',
                          '/opt/hobot/model/x3/basic/yolov5s_v6_640x640_nv12.bin')
        self.legacy = 'yolov5s_v6' in self.path
        if self.legacy:
            from hobot_dnn import pyeasy_dnn
            self.model = pyeasy_dnn.load(self.path)[0]
            self.api = 'hobot_dnn.pyeasy_dnn'
        else:
            self.model = Yolo11(self.path)
            self.api = 'hbm_runtime.HB_HBMRuntime'

    def infer(self, frame):
        h, w = frame.shape[:2]
        if self.legacy:
            flat = cv2.cvtColor(cv2.resize(frame, (640,640)), cv2.COLOR_BGR2YUV_I420).ravel()
            y, u, v = np.split(flat, [409600,512000])
            tensor = np.concatenate([y,np.column_stack((u,v)).ravel()])
        else:
            tensor = self.model.pre_process(frame)
        start = time.perf_counter()
        out = self.model.forward(tensor)
        ms = (time.perf_counter()-start)*1000
        if self.legacy:
            boxes, ids, scores = decode(out,w,h)
        else:
            boxes, ids, scores = self.model.post_process(out,w,h)
        for box, label, score in zip(boxes, ids, scores):
            x,y,r,b = map(int,box)
            cv2.rectangle(frame,(x,y),(r,b),(0,240,50),2)
            cv2.putText(frame, f'{int(label)} {float(score):.2f}', (x,max(y-6,16)),
                        cv2.FONT_HERSHEY_SIMPLEX,.55,(0,220,40),2)
        cv2.putText(frame,'BPU  %d detections  %.2f ms'%(len(boxes),ms),(8,24),
                    cv2.FONT_HERSHEY_SIMPLEX,.6,(20,180,255),2)
        return ms, len(boxes)


def decode(outputs,w,h):
    anchors = [[(10,13),(16,30),(33,23)],[(30,61),(62,45),(59,119)],[(116,90),(156,198),(373,326)]]
    coords, labels, scores = [], [], []
    for i,t in enumerate(outputs):
        a = t.buffer
        if a.shape[1] == 255:
            a = a.transpose(0,2,3,1)
        a = a.reshape(-1,255).astype(np.float32)
        if len(t.properties.scale_data):
            a *= np.asarray(t.properties.scale_data).reshape(-1)
        stride = 8 << i
        n = 640//stride
        p = 1/(1+np.exp(-np.clip(a.reshape(n,n,3,85),-40,40)))
        for y,x,k in zip(*np.where(p[:,:,:,4]>.35)):
            row = p[y,x,k]
            label = int(row[5:].argmax())
            s = float(row[4]*row[5+label])
            if s<.35:
                continue
            center = (row[:2]*2-.5+[x,y])*stride
            size = (row[2:4]*2)**2*anchors[i][k]
            coords.append([*(center-size/2),*size])
            labels.append(label)
            scores.append(s)
    boxes, ids, conf = [],[],[]
    for j in np.array(cv2.dnn.NMSBoxes(coords,scores,.35,.45)).flatten():
        x,y,bw,bh=coords[j]
        boxes.append([x*w/640,y*h/640,(x+bw)*w/640,(y+bh)*h/640])
        ids.append(labels[j])
        conf.append(scores[j])
    return boxes,ids,conf


def busy(nodes):
    return not shutil.which('fuser') or subprocess.run(['fuser',*nodes],capture_output=True).returncode != 1


def camera(check):
    for dev,kind in check['cameras'].items():
        if busy([dev]):
            continue
        cap = cv2.VideoCapture(dev,cv2.CAP_V4L2)
        if cap.isOpened() and cap.read()[0]:
            return kind, lambda:cap.read()[1], cap.release
        cap.release()
    if check['mipi_sensors'] and check['modules']['hobot_vio']:
        nodes = glob.glob('/dev/*mipi*')+glob.glob('/dev/*vin*')+glob.glob('/dev/vps/*vin*')
        if not nodes or busy(nodes):
            return
        from hobot_vio import libsrcampy
        cam = libsrcampy.Camera()
        def read():
            data = cam.get_img(2,1920,1080)
            if data:
                return cv2.cvtColor(np.frombuffer(data,np.uint8).reshape(1620,1920),cv2.COLOR_YUV2BGR_NV12)
        try:
            cam.open_cam(0,-1,-1,1920,1080)
            if read() is not None:
                return 'MIPI', read, cam.close_cam
        except Exception:
            pass
        cam.close_cam()


class Preview(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type','multipart/x-mixed-replace; boundary=frame')
        self.end_headers()
        self.connection.settimeout(2)
        while not expired():
            img = capture()
            if img is None:
                break
            model.infer(img)
            jpg = cv2.imencode('.jpg',img)[1].tobytes()
            self.wfile.write(b'--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n'%len(jpg)+jpg+b'\r\n')
            time.sleep(.05)


def expired():
    return time.monotonic()>deadline or bool(select.select([sys.stdin],[],[],0)[0])


def main(mode):
    global model, capture, deadline
    signal.signal(signal.SIGTERM,lambda *_:sys.exit(0))
    requested = mode
    source = camera(probe()) if mode!='offline' else None
    if not source and mode=='camera':
        raise RuntimeError('camera unavailable or busy')
    server = None
    if source:
        kind,capture,close=source
        server=HTTPServer(('127.0.0.1',0),Preview)
        server.timeout=.3
        mode='camera'
    else:
        mode='offline'
        kind=first('/app/res/assets/kite.jpg','/app/pydev_demo/*detection_sample/*yolo11/kite.jpg',
                   '/app/pydev_demo/*/kite.jpg','/app/rdk_model_zoo*/samples/vision/ultralytics_yolo/test_data/bus.jpg')
        image=cv2.imread(kind)
        capture=image.copy
    try:
        model=Detector()
        model.infer(capture())
        times, loads=[],[]
        start=time.perf_counter()
        while len(times)<360 and time.perf_counter()-start<2.5:
            frame=capture()
            ms,count=model.infer(frame)
            times.append(ms)
            if len(times)%6==1:
                loads.append(sample())
        seconds=time.perf_counter()-start
        if not cv2.imwrite('result.jpg',frame):
            raise IOError('write failed')
        print('RDK_RESULT '+json.dumps(dict(mode=mode,source=kind,model_path=model.path,runtime=model.api,
                camera_status=('captured' if source else 'not requested' if requested=='offline'
                               else 'no available readable camera'),
                frames=len(times),detections=count,latency_ms=round(sum(times)/len(times),3),
                fps=round(len(times)/seconds,2),elapsed_ms=round(seconds*1000,2),bpu_samples=loads,
                port=server.server_port if server else None)),flush=True)
        if server:
            deadline=time.monotonic()+300
            while not expired():
                server.handle_request()
    finally:
        if source:
            close()
            server.server_close()


if __name__=='__main__':
    main(sys.argv[1])
