import contextlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import build


class DevinBuildTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.vendor = self.tmp / "vendor"
        shutil.copytree(build.VENDOR, self.vendor)
        self.out = self.tmp / "plugin"

    def edit(self, rel: str, old: str, new: str) -> None:
        path = self.vendor / rel
        text = path.read_text()
        self.assertIn(old, text, f"上流の {rel} にこの文がもう無い。テストを今の上流に合わせる")
        path.write_text(text.replace(old, new))

    def run_build(self) -> tuple[str | None, str]:
        err = io.StringIO()
        original = build.VENDOR
        build.VENDOR = self.vendor
        try:
            with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
                build.build(self.out)
            return None, err.getvalue()
        except SystemExit as e:
            return str(e.code), err.getvalue()
        finally:
            build.VENDOR = original

    def assertNotShipped(self, word: str) -> None:
        hits = [
            p.relative_to(self.out)
            for sub in ("skills", "agents")
            for p in (self.out / sub).rglob("*")
            if p.is_file() and p.suffix in build.TEXT_SUFFIXES and word in p.read_text()
        ]
        self.assertEqual(hits, [], f"{word!r} が残った")

    def test_clean_build_creates_devin_manifest_and_strips_cursor_and_claude(self):
        code, _ = self.run_build()
        self.assertIsNone(code)
        manifest_path = self.out / ".devin-plugin" / "plugin.json"
        self.assertTrue(manifest_path.exists())
        manifest = json.loads(manifest_path.read_text())
        self.assertEqual(manifest["name"], "pstack")
        self.assertIn("-devin.", manifest["version"])
        self.assertNotShipped(".cursor/")
        self.assertNotShipped(".claude/")
        self.assertNotShipped(".cursor-plugin/")

    def test_worktree_audit_uses_env_var_instead_of_cursor_or_claude_dir(self):
        code, _ = self.run_build()
        self.assertIsNone(code)
        script = (self.out / "skills" / "poteto-mode" / "scripts" / "worktree-audit.sh").read_text()
        self.assertIn("PSTACK_TRANSCRIPTS_DIR", script)
        self.assertNotIn(".cursor/", script)
        self.assertNotIn(".claude/", script)

    def test_new_model_slugs_normalize_to_default(self):
        self.edit("skills/poteto-mode/SKILL.md", "gemini-4-neon-xhigh", "gemini-4-carbon-high")
        self.edit("skills/poteto-mode/SKILL.md", "claude-fable-5-2-high", "claude-fable-6-0-max-fast")
        code, _ = self.run_build()
        self.assertIsNone(code)
        self.assertNotShipped("gemini-4-carbon")
        self.assertNotShipped("claude-fable-6")

    def test_unhandled_cursor_cloud_environment_fails(self):
        self.edit("skills/swarm/SKILL.md", "and the step 3 model", "and the step 4 model")
        code, err = self.run_build()
        self.assertIsNotNone(code)
        self.assertIn("skills/swarm/SKILL.md", err)
        self.assertIn('environment: "cloud"', err)


class HandWrittenDocs(unittest.TestCase):
    def test_hardcoded_upstream_model_slug_in_devin_md_fails(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        adapter = tmp / "devin.md"
        adapter.write_text(build.ADAPTER.read_text() + "\n| `gemini-4-carbon-high` | `default` |\n")
        original = build.ADAPTER
        build.ADAPTER = adapter
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit):
                build.build(tmp / "plugin")
        finally:
            build.ADAPTER = original
        self.assertIn("gemini-4-carbon-high", err.getvalue())


if __name__ == "__main__":
    unittest.main()
