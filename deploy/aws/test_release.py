import io
import json
from pathlib import Path
import tempfile
import unittest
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
        for p in (patch.object(release,'STATE',self.root),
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

    def test_rejects_foreign_digest_and_noncommit_input(self):
        with self.assertRaises(ValueError):
            release.pinned('another/image@sha256:'+'a'*64)
        with self.assertRaises(ValueError):
            release.main('main', 'a'*32)
