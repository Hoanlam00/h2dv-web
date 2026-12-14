#!/usr/bin/env python3
"""Thêm (hoặc cập nhật) một plugin lên h2dv.site từ form MAU-PLUGIN-MOI.txt.

Cách dùng (chạy ở thư mục gốc repo h2dv-web):
    python3 tools/them_plugin.py <form.txt> --files <thư mục chứa ảnh bìa / video> [--check]

Việc script làm:
  1. Đọc form, kiểm tra đủ trường bắt buộc.
  2. Chép ảnh bìa -> images/<id>-cover.<ext>, video -> videos/huong-dan-<id>.mp4
     (video > 90 MB thì nén lại; không có poster thì cắt 1 khung ở giây thứ 3).
  3. Thêm/thay khối plugin trong index.html (giữa 2 dòng đánh dấu) và thêm vào mảng PLUGINS.
  4. Thêm/thay dòng plugin trong server/worker.js (giá, giới hạn suất, đã bán sẵn, tên file zip).
--check: chỉ kiểm tra và in kết quả, không ghi gì.
"""
import json, re, shutil, subprocess, sys, argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INDEX, WORKER = ROOT / 'index.html', ROOT / 'server' / 'worker.js'

GRADIENTS = [
    'from-emerald-700 via-slate-800 to-teal-800',
    'from-violet-700 via-slate-800 to-fuchsia-800',
    'from-amber-600 via-slate-800 to-orange-800',
    'from-cyan-700 via-slate-800 to-blue-800',
    'from-rose-700 via-slate-800 to-pink-800',
    'from-lime-700 via-slate-800 to-green-800',
]

SCALARS = {
    'Mã plugin': 'id', 'Tên plugin': 'title', 'Gói': 'tier', 'Ngôn ngữ': 'languages',
    'Phong cách': 'style', 'Thời lượng video': 'duration', 'Mô tả ngắn': 'shortDesc',
    'Lệnh kịch bản': 'cmdScript', 'Lệnh dựng video': 'cmdVideo',
    'Giá (đồng)': 'price', 'Giới hạn suất': 'max', 'Đã bán sẵn': 'soldStart', 'Sở hữu': 'ownership',
    'Cần có': 'needNote', 'Tên kênh mẫu': 'sampleName', 'Link kênh mẫu': 'sampleUrl',
    'File plugin (.zip)': 'zip', 'Ảnh bìa': 'cover', 'Video hướng dẫn': 'video',
    'Ảnh poster video': 'poster', 'Ghi chú': 'techNote', 'Màu nền thẻ': 'gradient',
}
LISTS = {
    'QUYỀN LỢI KHI MUA': 'perks', 'ĐẶC ĐIỂM VIDEO': 'videoSpecs', 'CÁC BƯỚC SỬ DỤNG': 'steps',
    'BẠN NHẬN ĐƯỢC': 'deliverables', 'YÊU CẦU': 'requirements',
}
REQUIRED = ['id', 'title', 'shortDesc', 'cmdScript', 'cmdVideo', 'price', 'zip', 'cover']


def die(msg):
    print('LỖI:', msg); sys.exit(1)


def parse(text):
    d, section = {k: [] for k in LISTS.values()}, None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        m = re.match(r'^\[(.+?)\]', line)
        if m:
            section = m.group(1).strip().upper(); continue
        line = re.sub(r'\s+#\s.*$', '', line).strip()          # bỏ ghi chú cuối dòng
        if line.startswith('-'):
            item = line[1:].strip()
            key = LISTS.get(section)
            if key and item:
                if key == 'steps':
                    t, _, desc = item.partition('|')
                    if desc.strip():
                        d['steps'].append({'title': t.strip(), 'desc': desc.strip()})
                else:
                    d[key].append(item)
            continue
        k, sep, v = line.partition(':')
        if sep and k.strip() in SCALARS and v.strip():
            d[SCALARS[k.strip()]] = v.strip()
    return d


def to_int(v, name):
    try:
        return int(str(v).replace('.', '').replace(',', '').replace('đ', '').strip())
    except ValueError:
        die(f'"{name}" phải là số: {v}')


def build(d, files_dir, check):
    miss = [k for k in REQUIRED if not d.get(k)]
    if miss:
        die('form còn thiếu: ' + ', '.join(miss))
    pid = d['id']
    if not re.fullmatch(r'[a-z][a-z0-9_]{1,30}', pid):
        die('Mã plugin chỉ gồm chữ thường không dấu, số, dấu _ (ví dụ: taichinh)')
    price, mx = to_int(d['price'], 'Giá'), to_int(d.get('max', 0), 'Giới hạn suất')
    sold0 = to_int(d.get('soldStart', 0), 'Đã bán sẵn')
    if mx and sold0 > mx:
        die('Đã bán sẵn lớn hơn giới hạn suất')

    files_dir = Path(files_dir) if files_dir else None
    def src(name):
        if not name: return None
        p = Path(name)
        if not p.is_absolute() and files_dir: p = files_dir / name
        if not p.exists(): die(f'không thấy file: {p}')
        return p

    cover_src, video_src, poster_src = src(d['cover']), src(d.get('video')), src(d.get('poster'))
    src(d['zip'])                                            # chỉ kiểm tra có file
    cover = f'images/{pid}-cover{cover_src.suffix.lower()}'
    video = f'videos/huong-dan-{pid}.mp4' if video_src else None
    poster = f'videos/huong-dan-{pid}.jpg' if video_src else None

    langs = [x.strip() for x in d.get('languages', 'Tiếng Việt').split(',') if x.strip()]
    used = set(re.findall(r"gradient: '([^']+)'", INDEX.read_text(encoding='utf-8')))
    grad = d.get('gradient') or next((g for g in GRADIENTS if g not in used), GRADIENTS[0])

    obj = {
        'id': pid, 'title': d['title'], 'tier': d.get('tier') or ('FREE' if price == 0 else 'VIP'),
        'languages': langs, 'style': d.get('style', ''), 'duration': d.get('duration', ''),
        'shortDesc': d['shortDesc'], 'cmdScript': d['cmdScript'], 'cmdVideo': d['cmdVideo'],
        'gradient': grad, 'videoSpecs': d['videoSpecs'], 'steps': d['steps'],
        'deliverables': d['deliverables'], 'requirements': d['requirements'],
        'techNote': d.get('techNote', ''), 'cover': cover, 'price': price,
        'ownership': d.get('ownership', 'sở hữu mãi'),
        'slots': {'total': mx, 'left': max(0, mx - sold0)} if mx else None,
        'orderPrefix': pid.upper(), 'perks': d['perks'],
        'needNote': d.get('needNote', 'Cần tài khoản Claude trả phí và ứng dụng Claude trên máy tính.'),
        'sampleChannel': {'name': d['sampleName'], 'url': d['sampleUrl']} if d.get('sampleUrl') else None,
        'guideVideo': video, 'guidePoster': poster,
    }
    for k in ('videoSpecs', 'steps', 'deliverables', 'requirements', 'perks'):
        if not obj[k]: print(f'  ! cảnh báo: mục {k} đang trống')

    var = 'P_' + pid.upper()
    body = ',\n'.join(f'            {k}: {json.dumps(v, ensure_ascii=False)}' for k, v in obj.items())
    block = (f'        // ==== PLUGIN: {pid} ====\n        const {var} = {{\n{body}\n        }};\n'
             f'        // ==== HẾT PLUGIN: {pid} ====\n')

    html = INDEX.read_text(encoding='utf-8')
    pat = re.compile(rf'        // ==== PLUGIN: {pid} ====\n.*?        // ==== HẾT PLUGIN: {pid} ====\n', re.S)
    if pid == 'quansu':
        die('quansu là plugin mẫu viết tay, sửa trực tiếp trong index.html')
    if pat.search(html):
        html = pat.sub(lambda m: block, html); action = 'cập nhật'
    else:
        anchor = '        // ==== CÁC PLUGIN THÊM BẰNG FORM (tools/them_plugin.py) ====\n'
        if anchor not in html: die('index.html thiếu dòng đánh dấu chỗ thêm plugin')
        html = html.replace(anchor, anchor + block, 1); action = 'thêm mới'
    m = re.search(r'const PLUGINS = \[([^\]]*)\];', html)
    names = [x.strip() for x in m.group(1).split(',') if x.strip()]
    if var not in names: names.append(var)
    html = html[:m.start()] + f'const PLUGINS = [{", ".join(names)}];' + html[m.end():]

    js = WORKER.read_text(encoding='utf-8')
    line = (f"  {pid}: {{ title: {json.dumps(d['title'], ensure_ascii=False)}, price: {price}, max: {mx}, "
            f"soldStart: {sold0}, file: {json.dumps(Path(d['zip']).name)} }},")
    wpat = re.compile(rf'^  {pid}: \{{.*\}},$', re.M)
    js = wpat.sub(lambda m: line, js) if wpat.search(js) else js.replace('const PLUGINS = {\n', 'const PLUGINS = {\n' + line + '\n', 1)

    print(f'Plugin "{d["title"]}" ({pid}) – {action}')
    print(f'  giá {price:,}đ'.replace(',', '.') + (f', {mx} suất, đã bán sẵn {sold0}' if mx else ', không giới hạn suất'))
    print(f'  ảnh bìa -> {cover}' + (f'; video -> {video}' if video else '; không có video hướng dẫn'))
    if check:
        print('(--check: chưa ghi gì)'); return

    (ROOT / 'images').mkdir(exist_ok=True); (ROOT / 'videos').mkdir(exist_ok=True)
    shutil.copyfile(cover_src, ROOT / cover)
    if video_src:
        out = ROOT / video
        if video_src.stat().st_size > 90 * 1024 * 1024:     # GitHub chặn file > 100 MB
            print('  video > 90 MB, đang nén lại…')
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', str(video_src), '-c:v', 'libx264', '-preset', 'veryfast',
                            '-crf', '28', '-vf', 'scale=-2:min(1080\\,ih)', '-c:a', 'aac', '-b:a', '128k',
                            '-movflags', '+faststart', str(out)], check=True)
        else:
            shutil.copyfile(video_src, out)
        if poster_src:
            shutil.copyfile(poster_src, ROOT / poster)
        else:
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-ss', '3', '-i', str(out), '-frames:v', '1',
                            '-vf', 'scale=1280:-2', '-q:v', '3', str(ROOT / poster)], check=True)
    INDEX.write_text(html, encoding='utf-8'); WORKER.write_text(js, encoding='utf-8')
    print('  đã ghi index.html và server/worker.js')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('form'); ap.add_argument('--files'); ap.add_argument('--check', action='store_true')
    a = ap.parse_args()
    build(parse(Path(a.form).read_text(encoding='utf-8')), a.files, a.check)
