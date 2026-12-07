import io
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import release


class ApplicationReleaseTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.sha = 'b' * 40
        self.old = release.REGISTRY + '@sha256:' + 'a' * 64
        self.new = release.REGISTRY + '@sha256:' + 'b' * 64
        for p in (patch.object(release.shutil,'disk_usage',return_value=SimpleNamespace(free=6*1024**3)),
                  patch.object(release,'STATE',self.root),
                  patch.object(release.urllib.request,'urlopen',side_effect=lambda *a,**k:io.BytesIO(json.dumps({'object':{'sha':self.sha}}).encode())),
                  patch.object(release,'active_image',return_value=self.old),
                  patch.object(release,'command',return_value='sha256:'+'b'*64)):
            p.start()
            self.addCleanup(p.stop)

    def test_rolls_back_after_mainnet_failure(self):
        calls = []
        def install(target,image,allow_legacy=False):
            calls.append((target[0],image))
            if target[0]=='tempo-mainnet' and image==self.new:
                raise RuntimeError('mainnet unavailable')
        with patch.object(release,'install',side_effect=install),patch.object(release,'healthy',return_value=False):
            with self.assertRaisesRegex(RuntimeError,'mainnet unavailable'):
                release.release(self.sha)
        self.assertEqual(calls,[(network,image) for image in (self.new,self.old) for network,_,_ in release.NETWORKS])
        self.assertFalse((self.root/'pending.json').exists())

    def test_recovers_interrupted_change_before_ignoring_stale_commit(self):
        release.save(self.root/'pending.json',{n:self.old for n,_,_ in release.NETWORKS})
        with patch.object(release,'install') as install,patch.object(release,'healthy',return_value=False):
            self.assertEqual(release.release('c'*40),'superseded')
        self.assertEqual(install.call_count,2)
        self.assertFalse((self.root/'pending.json').exists())

    def test_low_disk_evicts_only_unused_registry_copies_before_changing_containers(self):
        images = [release.REGISTRY + '@sha256:' + char * 64 for char in '12345678']
        removed = []

        def run(*args):
            if args[:3] == ('docker', 'image', 'ls'):
                return '\n'.join(images)
            if args[:2] == ('docker', 'ps'):
                return 'existing-container'
            if args[:2] == ('docker', 'inspect'):
                return images[6]
            if args[:3] == ('aws', 'ecr', 'batch-get-image'):
                digest = next(arg.split('=')[1] for arg in args if arg.startswith('imageDigest='))
                return 'None' if digest == images[7].split('@')[1] else digest
            if args[:3] == ('docker', 'image', 'rm'):
                removed.append(args[3])
                return ''
            self.fail(args)

        with patch.object(release,'command',side_effect=run), patch.object(release.shutil,'disk_usage',
                side_effect=[SimpleNamespace(free=0), SimpleNamespace(free=5*1024**3)]):
            release.free_image_space({images[5]})
        self.assertEqual(removed, [images[4]])

    def test_rejects_foreign_digest_and_noncommit_input(self):
        with self.assertRaises(ValueError):
            release.pinned('another/image@sha256:'+'a'*64)
        with self.assertRaises(ValueError):
            release.main('main', 'a'*32)
