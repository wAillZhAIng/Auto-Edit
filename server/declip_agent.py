"""Automatic AI video clipping/artifact detection (via local Antigravity CLI) and precise FFmpeg excision."""
from __future__ import annotations

import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    from PIL import Image, ImageDraw
except Exception:
    Image = None
    ImageDraw = None

if __package__:
    from . import script_agent
else:
    import script_agent


class DeclipError(ValueError):
    """User-facing error raised during automatic clipping detection or excision."""


DECLIP_JSON_SCHEMA = {
    'type': 'object',
    'additionalProperties': False,
    'required': ['bad_segments', 'summary'],
    'properties': {
        'bad_segments': {
            'type': 'array',
            'items': {
                'type': 'object',
                'additionalProperties': False,
                'required': ['start', 'end', 'severity', 'reason'],
                'properties': {
                    'start': {'type': 'number', 'minimum': 0},
                    'end': {'type': 'number', 'minimum': 0},
                    'severity': {'type': 'string', 'enum': ['high', 'medium', 'low']},
                    'reason': {'type': 'string', 'maxLength': 200},
                },
            },
        },
        'summary': {'type': 'string', 'maxLength': 400},
    },
}

SEVERITY_RANK = {'low': 1, 'medium': 2, 'high': 3}


def _creation_flags() -> int:
    return getattr(subprocess, 'CREATE_NO_WINDOW', 0) if sys.platform == 'win32' else 0


def _fmt_sec(sec: float) -> str:
    sec = max(0.0, float(sec))
    m = int(sec // 60)
    s = sec - m * 60
    return f'{m:02d}:{s:05.2f}'


def _stage_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def extract_timestamped_sheets(
    *,
    video_path: Path,
    duration: float,
    work_dir: Path,
    ffmpeg: str,
    fps: float | None = None,
) -> tuple[list[Path], str]:
    """Extract evenly spaced video frames and pack them into 4x4 timestamped contact sheets."""
    dur = max(0.5, float(duration or 0.0))
    if fps is None:
        # Short clips get 3 fps (0.33s precision), medium get 2 fps (0.5s), longer clips capped around ~64 frames
        if dur <= 12.0:
            fps = 3.0
        elif dur <= 32.0:
            fps = 2.0
        else:
            fps = max(0.5, min(2.0, 64.0 / dur))

    frames_dir = work_dir / 'frames'
    frames_dir.mkdir(parents=True, exist_ok=True)
    pattern = str(frames_dir / 'frame_%04d.jpg')

    cmd = [
        ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
        '-i', str(video_path),
        '-vf', f'fps={fps:.4f},scale=360:-2',
        '-q:v', '4',
        pattern,
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=120,
            creationflags=_creation_flags(),
        )
    except FileNotFoundError:
        raise DeclipError('找不到 FFmpeg，无法进行抽帧穿模检测。') from None
    except subprocess.TimeoutExpired:
        raise DeclipError('视频抽帧超时。') from None

    if proc.returncode != 0:
        err = proc.stderr.decode('utf-8', errors='replace').strip()[-400:]
        raise DeclipError(f'视频抽帧失败：{err or "未知错误"}')

    frame_files = sorted(frames_dir.glob('frame_*.jpg'))
    if not frame_files:
        raise DeclipError('未能从视频中抽取到有效帧。')

    # Frame k (0-indexed) corresponds approximately to (k + 0.5) / fps capped by duration
    frame_times = [min(dur, round((idx + 0.5) / fps, 2)) for idx in range(len(frame_files))]
    sheets_dir = work_dir / 'sheets'
    sheets_dir.mkdir(parents=True, exist_ok=True)
    sheet_paths: list[Path] = []
    grid_lines: list[str] = [f'抽帧频率：{fps:.2f} fps（共 {len(frame_files)} 帧，视频总时长 {dur:.2f} 秒）']

    if Image is not None and ImageDraw is not None:
        cols, rows = 4, 4
        per_sheet = cols * rows
        num_sheets = math.ceil(len(frame_files) / per_sheet)
        for s_idx in range(num_sheets):
            batch_files = frame_files[s_idx * per_sheet:(s_idx + 1) * per_sheet]
            batch_times = frame_times[s_idx * per_sheet:(s_idx + 1) * per_sheet]
            with Image.open(batch_files[0]) as first_im:
                cw, ch = first_im.size
            actual_rows = math.ceil(len(batch_files) / cols)
            canvas = Image.new('RGB', (cw * cols, ch * actual_rows), (16, 18, 22))
            draw = ImageDraw.Draw(canvas)
            cell_descs = []
            for local_i, (fpath, ts) in enumerate(zip(batch_files, batch_times)):
                r = local_i // cols
                c = local_i % cols
                x0, y0 = c * cw, r * ch
                with Image.open(fpath) as im:
                    if im.size != (cw, ch):
                        im = im.resize((cw, ch))
                    canvas.paste(im, (x0, y0))
                stamp = f'{_fmt_sec(ts)} ({ts:.2f}s)'
                draw.rectangle([x0 + 4, y0 + 4, x0 + 148, y0 + 24], fill=(0, 0, 0))
                draw.text((x0 + 8, y0 + 8), stamp, fill=(255, 255, 120))
                cell_descs.append(f'({r+1}行{c+1}列={ts:.2f}s)')
            out_sheet = sheets_dir / f'sheet_{s_idx + 1:02d}.jpg'
            canvas.save(out_sheet, format='JPEG', quality=85)
            sheet_paths.append(out_sheet)
            grid_lines.append(f'- {out_sheet.name}（从左到右、从上到下）：' + ' '.join(cell_descs))
    else:
        # Fallback without Pillow: pass individual sampled frames directly (capped at 24 frames)
        step = max(1, math.ceil(len(frame_files) / 24))
        for idx in range(0, len(frame_files), step):
            out_f = sheets_dir / f'frame_{frame_times[idx]:06.2f}s.jpg'
            shutil.copy2(frame_files[idx], out_f)
            sheet_paths.append(out_f)
            grid_lines.append(f'- {out_f.name} = {frame_times[idx]:.2f}s')

    return sheet_paths, '\n'.join(grid_lines)


def sanitize_bad_segments(
    raw_segments: list[dict],
    duration: float,
    *,
    pad: float = 0.10,
    merge_gap: float = 0.40,
    max_remove_ratio: float = 0.38,
    min_keep_seconds: float = 2.0,
    min_severity: str = 'high',
) -> dict:
    """Validate, filter, pad, merge clipping intervals and compute safe keep intervals."""
    dur = max(0.0, float(duration or 0.0))
    if dur <= 0.2:
        return {
            'bad_segments': [],
            'keep_segments': [(0.0, dur)] if dur > 0 else [],
            'removed_seconds': 0.0,
            'removed_ratio': 0.0,
            'aborted': False,
            'abort_reason': '',
        }

    min_rank = SEVERITY_RANK.get(str(min_severity or 'high').lower(), 3)
    filtered: list[dict] = []
    for seg in (raw_segments or []):
        if not isinstance(seg, dict):
            continue
        sev = str(seg.get('severity') or 'low').lower()
        if SEVERITY_RANK.get(sev, 0) < min_rank:
            continue
        try:
            s = float(seg.get('start', 0.0))
            e = float(seg.get('end', 0.0))
        except (TypeError, ValueError):
            continue
        if e <= s:
            # Single-point frame detection: expand around that moment
            s, e = s - 0.15, s + 0.15
        s = max(0.0, round(s - pad, 3))
        e = min(dur, round(e + pad, 3))
        if e - s < 0.05:
            continue
        filtered.append({
            'start': s,
            'end': e,
            'severity': sev,
            'reason': str(seg.get('reason') or '产品穿模/变形').strip()[:160],
        })

    filtered.sort(key=lambda x: (x['start'], x['end']))
    merged: list[dict] = []
    for seg in filtered:
        if not merged or seg['start'] > merged[-1]['end'] + merge_gap:
            merged.append(dict(seg))
        else:
            prev = merged[-1]
            prev['end'] = max(prev['end'], seg['end'])
            if SEVERITY_RANK.get(seg['severity'], 0) > SEVERITY_RANK.get(prev['severity'], 0):
                prev['severity'] = seg['severity']
            if seg['reason'] and seg['reason'] not in prev['reason']:
                prev['reason'] = (prev['reason'] + '；' + seg['reason'])[:180]

    removed_seconds = round(sum(seg['end'] - seg['start'] for seg in merged), 3)
    removed_ratio = round(removed_seconds / dur, 4) if dur > 0 else 0.0
    remaining = dur - removed_seconds

    aborted = False
    abort_reason = ''
    if merged and (removed_ratio > max_remove_ratio or remaining < min_keep_seconds):
        aborted = True
        abort_reason = (
            f'检测到穿模占比过高（{removed_ratio * 100:.1f}%，共 {removed_seconds:.2f}s / {dur:.2f}s），'
            '已触发防误删熔断保护，建议重新生成该 AI 视频或人工复核。'
        )

    keep_segments: list[tuple[float, float]] = []
    if not aborted:
        cursor = 0.0
        for seg in merged:
            if seg['start'] - cursor >= 0.12:
                keep_segments.append((round(cursor, 3), round(seg['start'], 3)))
            cursor = max(cursor, seg['end'])
        if dur - cursor >= 0.12:
            keep_segments.append((round(cursor, 3), round(dur, 3)))
        if not keep_segments and not merged:
            keep_segments = [(0.0, round(dur, 3))]

    return {
        'bad_segments': merged,
        'keep_segments': keep_segments,
        'removed_seconds': removed_seconds,
        'removed_ratio': removed_ratio,
        'aborted': aborted,
        'abort_reason': abort_reason,
    }


def _extract_json_dict(raw_text: str) -> dict:
    text = (raw_text or '').strip()
    text = re.sub(r'^```(?:json)?\s*', '', text)
    text = re.sub(r'\s*```$', '', text)
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r'\{[\s\S]*\}', text)
        if not m:
            raise DeclipError(f'Antigravity 未返回有效 JSON 质检结果：{text[:240]}')
        parsed = json.loads(m.group(0))
    if not isinstance(parsed, dict):
        raise DeclipError('Antigravity 返回的质检结果不是 JSON 对象。')
    return parsed


def detect_clipping_with_antigravity(
    *,
    video_path: Path,
    duration: float,
    reference_image_paths: list[Path],
    work_dir: Path,
    ffmpeg: str,
    antigravity_path: str = '',
    agent_model: str = '',
    timeout: int = 240,
) -> dict:
    """Use local Antigravity CLI to compare timestamped video frames against clean reference product images."""
    agy_bin = script_agent.discover_antigravity_binary(antigravity_path)
    if not agy_bin:
        raise DeclipError('未检测到本机 Antigravity CLI (agy)，请先安装或在「⚙ AI 设置」中配置路径。')

    refs_dir = work_dir / 'reference_images'
    refs_dir.mkdir(parents=True, exist_ok=True)
    staged_refs: list[Path] = []
    for idx, rpath in enumerate(reference_image_paths[:6], 1):
        if not rpath.is_file():
            continue
        ext = rpath.suffix or '.jpg'
        dst = refs_dir / f'ref_{idx:02d}{ext}'
        _stage_copy(rpath, dst)
        staged_refs.append(dst)

    if not staged_refs:
        raise DeclipError('没有可用的真实产品参考图文件。')

    sheet_paths, grid_guide = extract_timestamped_sheets(
        video_path=video_path,
        duration=duration,
        work_dir=work_dir,
        ffmpeg=ffmpeg,
    )

    schema_file = work_dir / 'declip_schema.json'
    schema_file.write_text(json.dumps(DECLIP_JSON_SCHEMA, ensure_ascii=False, indent=2), encoding='utf-8')

    ref_list_str = '\n'.join(f'- {p.relative_to(work_dir).as_posix()}' for p in staged_refs)
    sheet_list_str = '\n'.join(f'- {p.relative_to(work_dir).as_posix()}' for p in sheet_paths)

    prompt = (
        '你是一名极其严谨的 AI 视频产品一致性视觉质检专家。\n'
        '你的任务是对比【真实无穿模产品参考图】与【待质检 AI 视频的带时间戳抽帧拼图】，找出所有出现明显产品穿模或结构崩坏的时间区间。\n\n'
        f'【真实无穿模产品参考图（共 {len(staged_refs)} 张，请全部读取）】\n{ref_list_str}\n\n'
        f'【待质检视频抽帧拼图（共 {len(sheet_paths)} 张，每格左上角标有精确秒数，请全部逐格仔细检查）】\n{sheet_list_str}\n\n'
        f'【帧时间对照表】\n{grid_guide}\n\n'
        '【判定标准（宁可不误删正常画面，但必须抓出明确穿模）】\n'
        '- high（必须切除）：产品明显穿模/肢体穿入产品内部、产品形状/部件严重变形融化、核心部件凭空多出或消失、产品严重闪变错位、画面崩坏撕裂。\n'
        '- medium（较明显异常）：产品局部细节短暂扭曲或比例明显失真。\n'
        '- low（轻微瑕疵，不要误报为 high）：正常的快速运动模糊、光线反光变化、景深虚化、视角自然遮挡。\n'
        '- 如果整条视频产品外观正常、没有穿模，请返回空的 bad_segments: []。\n'
        '- start 和 end 必须使用精确秒数（浮点数，范围 0 到 '
        f'{duration:.2f}），严格依据拼图格子左上角的时间戳确定起止点。\n'
        '请只输出符合 JSON Schema 的严格 JSON。'
    )

    try:
        raw = script_agent._run_antigravity(
            binary=agy_bin,
            prompt=prompt,
            work_dir=work_dir,
            output_schema=schema_file,
            model=agent_model,
            timeout=timeout,
        )
    except script_agent.AgentError as exc:
        raise DeclipError(str(exc)) from exc

    parsed = _extract_json_dict(raw)
    return {
        'bad_segments': parsed.get('bad_segments') if isinstance(parsed.get('bad_segments'), list) else [],
        'summary': str(parsed.get('summary') or '').strip(),
    }


def cut_video_cleanly(
    *,
    video_path: Path,
    keep_segments: list[tuple[float, float]],
    output_path: Path,
    ffmpeg: str,
    has_audio: bool = True,
) -> Path:
    """Precisely keep good intervals and seamlessly concatenate them via FFmpeg."""
    if not keep_segments:
        raise DeclipError('没有可保留的视频区间，无法裁剪。')

    output_path.parent.mkdir(parents=True, exist_ok=True)
    filter_parts: list[str] = []
    concat_inputs: list[str] = []

    for idx, (start, end) in enumerate(keep_segments):
        filter_parts.append(
            f'[0:v]trim=start={start:.3f}:end={end:.3f},setpts=PTS-STARTPTS[v{idx}]'
        )
        concat_inputs.append(f'[v{idx}]')
        if has_audio:
            seg_dur = max(0.05, end - start)
            fade_d = min(0.025, seg_dur / 4.0)
            af = f'[0:a]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS'
            if fade_d >= 0.005:
                fade_out_st = max(0.0, seg_dur - fade_d)
                af += f',afade=t=in:st=0:d={fade_d:.3f},afade=t=out:st={fade_out_st:.3f}:d={fade_d:.3f}'
            af += f'[a{idx}]'
            filter_parts.append(af)
            concat_inputs.append(f'[a{idx}]')

    n = len(keep_segments)
    if has_audio:
        filter_parts.append(f'{"".join(concat_inputs)}concat=n={n}:v=1:a=1[outv][outa]')
    else:
        filter_parts.append(f'{"".join(concat_inputs)}concat=n={n}:v=1:a=0[outv]')

    cmd = [
        ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
        '-i', str(video_path),
        '-filter_complex', ';'.join(filter_parts),
        '-map', '[outv]',
    ]
    if has_audio:
        cmd += ['-map', '[outa]', '-c:a', 'aac', '-b:a', '192k']
    cmd += [
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '18',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        str(output_path),
    ]

    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=240,
            creationflags=_creation_flags(),
        )
    except FileNotFoundError:
        raise DeclipError('找不到 FFmpeg，无法执行精准裁剪。') from None
    except subprocess.TimeoutExpired:
        raise DeclipError('FFmpeg 切除穿模片段超时。') from None

    if proc.returncode != 0 or not output_path.is_file() or output_path.stat().st_size == 0:
        err = proc.stderr.decode('utf-8', errors='replace').strip()[-500:]
        raise DeclipError(f'FFmpeg 裁剪拼接失败：{err or "未知错误"}')

    return output_path


def declip_video(
    *,
    video_path: Path,
    duration: float,
    has_audio: bool,
    reference_image_paths: list[Path],
    output_path: Path,
    ffmpeg: str,
    antigravity_path: str = '',
    agent_model: str = '',
    min_severity: str = 'high',
) -> dict:
    """End-to-end automatic clipping detection (local Antigravity) + FFmpeg excision."""
    with tempfile.TemporaryDirectory(prefix='vf-declip-') as tmp:
        work_dir = Path(tmp)
        detected = detect_clipping_with_antigravity(
            video_path=video_path,
            duration=duration,
            reference_image_paths=reference_image_paths,
            work_dir=work_dir,
            ffmpeg=ffmpeg,
            antigravity_path=antigravity_path,
            agent_model=agent_model,
        )
        sanitized = sanitize_bad_segments(
            detected['bad_segments'],
            duration,
            min_severity=min_severity,
        )
        if sanitized['aborted']:
            return {
                'modified': False,
                'aborted': True,
                'abort_reason': sanitized['abort_reason'],
                'bad_segments': sanitized['bad_segments'],
                'removed_seconds': sanitized['removed_seconds'],
                'summary': detected['summary'],
            }
        if not sanitized['bad_segments']:
            return {
                'modified': False,
                'aborted': False,
                'abort_reason': '',
                'bad_segments': [],
                'removed_seconds': 0.0,
                'summary': detected['summary'] or '未检测到明显产品穿模，保留完整原视频。',
            }

        cut_video_cleanly(
            video_path=video_path,
            keep_segments=sanitized['keep_segments'],
            output_path=output_path,
            ffmpeg=ffmpeg,
            has_audio=has_audio,
        )
        return {
            'modified': True,
            'aborted': False,
            'abort_reason': '',
            'bad_segments': sanitized['bad_segments'],
            'keep_segments': sanitized['keep_segments'],
            'removed_seconds': sanitized['removed_seconds'],
            'output_path': str(output_path),
            'summary': detected['summary'],
        }
