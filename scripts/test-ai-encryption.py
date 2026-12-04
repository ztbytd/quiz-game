"""Verify private encryption-key initialization without using deployment secrets."""
import base64
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name('configure-ai-encryption.py')


class EncryptionInitialization(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.env = Path(self.directory.name) / 'quiz.env'

    def run_script(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), '--env-file', str(self.env), *args],
                              capture_output=True, text=True)

    def test_initialize_preserves_values_and_is_idempotent(self):
        original = '# private fixture\nADMIN_PASSWORD=fixture-password\nAI_API_KEY=fixture-key\n'
        self.env.write_text(original)
        self.assertEqual(self.run_script().returncode, 0)
        content = self.env.read_text()
        self.assertTrue(content.startswith(original))
        value = content.split('AI_CONFIG_ENCRYPTION_KEY=', 1)[1].strip()
        self.assertEqual(len(base64.b64decode(value, validate=True)), 32)
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.run_script('--check').returncode, 0)
        self.assertEqual(self.env.read_text(), content)

    def test_invalid_key_is_never_replaced(self):
        content = 'AI_CONFIG_ENCRYPTION_KEY=invalid-key\n'
        self.env.write_text(content)
        self.assertNotEqual(self.run_script().returncode, 0)
        self.assertEqual(self.env.read_text(), content)

    def test_duplicate_keys_are_rejected(self):
        content = 'AI_CONFIG_ENCRYPTION_KEY=\nAI_CONFIG_ENCRYPTION_KEY=\n'
        self.env.write_text(content)
        self.assertNotEqual(self.run_script().returncode, 0)
        self.assertEqual(self.env.read_text(), content)

    def test_check_does_not_create_missing_environment(self):
        self.assertNotEqual(self.run_script('--check').returncode, 0)
        self.assertFalse(self.env.exists())


if __name__ == '__main__':
    unittest.main()
