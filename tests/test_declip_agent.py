import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from server import declip_agent, feishu_sync, main as srv


class DeclipAgentUnitTests(unittest.TestCase):
    def test_feishu_field_map_detects_reference_images_without_breaking_reference_video(self):
        fields = [
            {'field_name': '上传时间', 'type': 1001},
            {'field_name': '参考视频', 'type': 17},
            {'field_name': '参考图', 'type': 17},
            {'field_name': '原始素材', 'type': 17},
            {'field_name': '剪辑脚本', 'type': 1},
            {'field_name': '是否已剪辑', 'type': 7},
        ]
        fmap = feishu_sync.resolve_field_map(fields)
        self.assertEqual(fmap['reference_video'], '参考视频')
        self.assertEqual(fmap['reference_images'], '参考图')
        self.assertEqual(fmap['source_media'], '原始素材')

    def test_sanitize_bad_segments_merges_pads_and_computes_keep_segments(self):
        raw = [
            {'start': 2.5, 'end': 3.0, 'severity': 'high', 'reason': '产品边缘融化'},
            {'start': 3.2, 'end': 3.6, 'severity': 'high', 'reason': '手指穿入底座'},
            {'start': 6.0, 'end': 6.4, 'severity': 'low', 'reason': '轻微运动模糊'},
        ]
        res = declip_agent.sanitize_bad_segments(raw, duration=12.0, pad=0.1, merge_gap=0.4, min_severity='high')
        self.assertFalse(res['aborted'])
        # 2.4-3.1 and 3.1-3.7 merge into 2.4-3.7; low severity is ignored
        self.assertEqual(len(res['bad_segments']), 1)
        self.assertAlmostEqual(res['bad_segments'][0]['start'], 2.4, places=2)
        self.assertAlmostEqual(res['bad_segments'][0]['end'], 3.7, places=2)
        self.assertEqual(res['keep_segments'], [(0.0, 2.4), (3.7, 12.0)])

    def test_sanitize_bad_segments_aborts_when_removal_ratio_too_high(self):
        raw = [
            {'start': 1.0, 'end': 6.0, 'severity': 'high', 'reason': '大面积穿模'},
        ]
        res = declip_agent.sanitize_bad_segments(raw, duration=10.0, max_remove_ratio=0.38)
        self.assertTrue(res['aborted'])
        self.assertIn('熔断', res['abort_reason'])

    def test_real_ffmpeg_extract_sheets_and_clean_cut(self):
        ffmpeg = str(Path(r'D:\video-studio\node_modules\ffmpeg-static\ffmpeg.exe'))
        if not Path(ffmpeg).is_file():
            self.skipTest('ffmpeg-static not present')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = root / 'sample.mp4'
            # Generate a 4-second synthetic test video with audio
            subprocess.run(
                [
                    ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=4',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
                    str(sample),
                ],
                check=True,
            )
            sheets, guide = declip_agent.extract_timestamped_sheets(
                video_path=sample,
                duration=4.0,
                work_dir=root / 'work',
                ffmpeg=ffmpeg,
                fps=2.0,
            )
            self.assertGreaterEqual(len(sheets), 1)
            self.assertTrue(sheets[0].is_file())
            self.assertIn('fps', guide)

            out_mp4 = root / 'cleaned.mp4'
            declip_agent.cut_video_cleanly(
                video_path=sample,
                keep_segments=[(0.0, 1.2), (2.2, 4.0)],
                output_path=out_mp4,
                ffmpeg=ffmpeg,
                has_audio=True,
            )
            self.assertTrue(out_mp4.is_file())
            self.assertGreater(out_mp4.stat().st_size, 1000)

    def test_declip_video_end_to_end_with_mocked_antigravity(self):
        ffmpeg = str(Path(r'D:\video-studio\node_modules\ffmpeg-static\ffmpeg.exe'))
        if not Path(ffmpeg).is_file():
            self.skipTest('ffmpeg-static not present')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = root / 'ai.mp4'
            ref_img = root / 'ref.jpg'
            subprocess.run(
                [
                    ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=5',
                    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=5',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
                    str(sample),
                ],
                check=True,
            )
            subprocess.run(
                [
                    ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'color=c=red:s=200x200:d=1',
                    '-frames:v', '1', str(ref_img),
                ],
                check=True,
            )
            fake_agy_json = (
                '{"bad_segments":[{"start":2.0,"end":2.6,"severity":"high","reason":"产品穿模"}],'
                '"summary":"2.0-2.6秒出现穿模"}'
            )
            out_mp4 = root / 'out.mp4'
            with mock.patch.object(declip_agent.script_agent, 'discover_antigravity_binary', return_value='agy'), \
                 mock.patch.object(declip_agent.script_agent, '_run_antigravity', return_value=fake_agy_json):
                res = declip_agent.declip_video(
                    video_path=sample,
                    duration=5.0,
                    has_audio=True,
                    reference_image_paths=[ref_img],
                    output_path=out_mp4,
                    ffmpeg=ffmpeg,
                )
            self.assertTrue(res['modified'])
            self.assertFalse(res['aborted'])
            self.assertTrue(out_mp4.is_file())
            self.assertEqual(len(res['bad_segments']), 1)


if __name__ == '__main__':
    unittest.main()
