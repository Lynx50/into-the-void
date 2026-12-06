import importlib.util
import io
import tarfile
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('check-secret-files.py'))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

class SecretFileTests(unittest.TestCase):
    def test_current_credential_signatures_and_private_keys_are_blocked(self):
        for body in [('npg' + '_' + 'a' * 16), ('sk' + '-proj-' + 'a' * 25), ('gh' + 'p_' + 'a' * 30), ('-----BEGIN ' + 'PRIVATE KEY-----')]:
            self.assertTrue(guard.sensitive('note.txt', body.encode()))

    def test_credential_in_filename_and_dotenv_are_blocked(self):
        self.assertTrue(guard.sensitive('npg' + '_' + 'a' * 16 + '.txt', b''))
        self.assertTrue(guard.sensitive('.env', b'anything'))
        self.assertTrue(guard.sensitive('.env.production', b'anything'))

    def test_examples_and_public_firebase_config_are_allowed(self):
        self.assertFalse(guard.sensitive('.env.example', b'DATABASE_URL=postgresql://postgres:postgres@localhost/postgres'))
        self.assertFalse(guard.sensitive('google-services.json', b'{"api_key":"public-client-configuration"}'))

    def test_archived_credentials_are_blocked_without_extraction(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'source.tar.gz'
            with tarfile.open(path, 'w:gz') as archive:
                value = ('npg' + '_' + 'a' * 16).encode()
                info = tarfile.TarInfo('nested/note.txt')
                info.size = len(value)
                archive.addfile(info, io.BytesIO(value))
            self.assertTrue(guard.has_secret(path))

if __name__ == '__main__':
    unittest.main()
