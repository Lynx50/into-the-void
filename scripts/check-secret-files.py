"""Reject common credential material without printing credentials or secret filenames."""
import io
import re
import subprocess
import tarfile
import zipfile
from pathlib import Path

MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
PATTERNS = [
    re.compile(rb'npg_[A-Za-z0-9]{12,}'),
    re.compile(rb'sk-(?:proj-|live_|test_)[A-Za-z0-9_-]{20,}'),
    re.compile(rb'gh[pousr]_[A-Za-z0-9]{25,}'),
    re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----'),
]

def sensitive(name, body):
    path = Path(name)
    if path.name.startswith('.env') and path.name not in ('.env.example', '.env.sample', '.env.template'):
        return True
    return any(pattern.search(name.encode()) or pattern.search(body) for pattern in PATTERNS)

def has_secret(path):
    body = path.read_bytes()
    if sensitive(path.name, body):
        return True
    members = []
    if zipfile.is_zipfile(io.BytesIO(body)):
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            if sum(item.file_size for item in archive.infolist()) > MAX_ARCHIVE_BYTES:
                return True
            members = [(item.filename, archive.read(item)) for item in archive.infolist() if not item.is_dir()]
    elif path.name.endswith(('.tar.gz', '.tgz', '.tar')):
        with tarfile.open(fileobj=io.BytesIO(body)) as archive:
            total = 0
            for item in archive:
                if not item.isfile():
                    continue
                total += item.size
                if total > MAX_ARCHIVE_BYTES:
                    return True
                members.append((item.name, archive.extractfile(item).read()))
    return any(sensitive(name, data) for name, data in members)

def main():
    files = subprocess.check_output(['git', 'ls-files', '-z']).decode().split('\0')
    count = 0
    for name in filter(None, files):
        path = Path(name)
        if path.is_file():
            try:
                count += bool(has_secret(path))
            except (OSError, tarfile.TarError, zipfile.BadZipFile):
                count += 1
    if count:
        print(f'BLOCKED: {count} tracked file(s) contain credential material or an uninspectable archive. No values or filenames printed.')
        return 1
    print('PASS: tracked files and supported archives contain none of the blocked credential patterns.')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
