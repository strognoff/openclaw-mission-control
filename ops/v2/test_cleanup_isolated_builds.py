import importlib.util
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

spec=importlib.util.spec_from_file_location("cleanup",Path(__file__).with_name("cleanup-isolated-builds.py"))
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class GuardTests(unittest.TestCase):
    def test_origin_is_exact(self):
        self.assertTrue(mod.repository_matches("https://github.com/strognoff/openclaw-mission-control.git"))
        self.assertTrue(mod.repository_matches("git@github.com:strognoff/openclaw-mission-control.git"))
        for url in ("https://github.com.evil.example/strognoff/openclaw-mission-control.git",
                    "https://github.com/other/openclaw-mission-control.git",
                    "file:///tmp/strognoff/openclaw-mission-control"):
            self.assertFalse(mod.repository_matches(url))
    def test_active_root_exact_boundary(self):
        root=Path("/tmp/orion-mc-example")
        self.assertTrue(mod.in_use(root,[(str(root)+"/apps","node")]))
        self.assertTrue(mod.in_use(root,[("/tmp","node "+str(root)+"/node_modules/next")]))
        self.assertFalse(mod.in_use(root,[("/tmp/orion-mc-example-other","node")]))
    def test_generated_paths_only(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td)
            subprocess.run(["git","init","-q",td],check=True)
            (root/".gitignore").write_text("node_modules/\n.next/\n")
            (root/"node_modules").mkdir()
            self.assertEqual(mod.safe_generated(root,"node_modules"),root/"node_modules")
            (root/"node_modules/tracked.txt").write_text("tracked")
            subprocess.run(["git","-C",td,"add","-f","node_modules/tracked.txt"],check=True)
            self.assertIsNone(mod.safe_generated(root,"node_modules"))
            (root/"apps/dashboard").mkdir(parents=True)
            (root/"apps/dashboard/.next").symlink_to(root/"node_modules",target_is_directory=True)
            self.assertIsNone(mod.safe_generated(root,"apps/dashboard/.next"))
            self.assertIsNone(mod.safe_generated(root,"missing"))
    def test_age_guard(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td); path=root/"node_modules"; path.mkdir()
            self.assertTrue(mod.recently_built(root,path,time.time(),24))
            past=time.time()-48*3600
            os.utime(path,(past,past)); os.utime(root,(past,past))
            self.assertFalse(mod.recently_built(root,path,time.time(),24))
if __name__ == "__main__": unittest.main()
