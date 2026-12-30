import tempfile
import unittest
from pathlib import Path

from server import main as srv


class JianyingStageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self._orig_data = srv.DATA
        self._orig_media = srv.MEDIA
        self._orig_jobs = srv.JOBS_DIR
        self._orig_stage = srv.JIANYING_STAGE
        self._orig_queue_file = srv.JIANYING_QUEUE_FILE
        srv.DATA = self.root
        srv.MEDIA = self.root / 'media'
        srv.JOBS_DIR = self.root / 'jobs'
        srv.JIANYING_STAGE = self.root / 'jianying-stage'
        srv.JIANYING_QUEUE_FILE = self.root / 'jianying-queue.json'
        srv.MEDIA.mkdir(parents=True, exist_ok=True)
        srv.JOBS_DIR.mkdir(parents=True, exist_ok=True)
        self._orig_media_map = dict(srv.media)
        self._orig_jobs_map = dict(srv.jobs)
        srv.media.clear()
        srv.jobs.clear()

    def tearDown(self):
        srv.DATA = self._orig_data
        srv.MEDIA = self._orig_media
        srv.JOBS_DIR = self._orig_jobs
        srv.JIANYING_STAGE = self._orig_stage
        srv.JIANYING_QUEUE_FILE = self._orig_queue_file
        srv.media.clear()
        srv.media.update(self._orig_media_map)
        srv.jobs.clear()
        srv.jobs.update(self._orig_jobs_map)
        self.tmp.cleanup()

    def test_prepare_attachments_preserves_extensions(self):
        mid = 'a' * 32
        (srv.MEDIA / mid).write_bytes(b'fake-video-bytes')
        srv.media[mid] = {'id': mid, 'name': '开场镜头.mp4', 'type': 'video', 'mime_type': 'video/mp4'}

        jid = 'b' * 32
        (srv.JOBS_DIR / jid).mkdir(parents=True, exist_ok=True)
        (srv.JOBS_DIR / jid / 'result.mp4').write_bytes(b'fake-mix-bytes')
        srv.jobs[jid] = {'id': jid, 'status': 'done', 'output_filename': '成片A.mp4'}

        res = srv.prepare_jianying_attachments({'media_ids': [mid], 'job_ids': [jid]})
        atts = res['attachments']
        self.assertEqual(len(atts), 2)
        self.assertEqual(atts[0]['name'], '开场镜头.mp4')
        self.assertTrue(Path(atts[0]['path']).is_file())
        self.assertTrue(atts[0]['path'].endswith('开场镜头.mp4'))
        self.assertEqual(atts[1]['name'], '成片A.mp4')
        self.assertTrue(Path(atts[1]['path']).is_file())

    def test_prepare_attachments_enforces_limit_of_10(self):
        ids = [f'{i:032x}' for i in range(11)]
        with self.assertRaises(srv.RequestError):
            srv.prepare_jianying_attachments({'media_ids': ids})

    def test_import_local_media_rejects_relative_or_missing_path(self):
        with self.assertRaises(srv.RequestError):
            srv.import_local_media_file({'path': 'relative/file.mp4'})
        with self.assertRaises(srv.RequestError):
            srv.import_local_media_file({'path': str(self.root / 'missing.mp4')})

    def test_jianying_queue_persistence_roundtrip(self):
        initial = srv.load_jianying_queue()
        self.assertTrue(initial['config']['skip_llm_on_sync'])
        self.assertTrue(initial['config']['auto_enqueue_on_sync'])
        self.assertEqual(initial['items'], [])

        saved = srv.save_jianying_queue({
            'config': {'resolution': '2K', 'auto_start_on_sync': False},
            'items': [{'id': 'q_1', 'name': '飞书任务1', 'status': 'queued', 'media_ids': ['a' * 32]}],
        })
        self.assertEqual(saved['config']['resolution'], '2K')
        self.assertFalse(saved['config']['auto_start_on_sync'])
        self.assertEqual(len(saved['items']), 1)

        reloaded = srv.load_jianying_queue()
        self.assertEqual(reloaded['config']['resolution'], '2K')
        self.assertEqual(reloaded['items'][0]['name'], '飞书任务1')


if __name__ == '__main__':
    unittest.main()
