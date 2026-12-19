"""Check the vendored third-party code against THIRD_PARTY.json.

python3 tools/check-vendored.py              re-hash every recorded file; fail on a changed, missing or unrecorded one
python3 tools/check-vendored.py --registry   also download each npm registry tarball recorded as an item's artefact,
                                             check its integrity and compare it file by file with the vendored copy

Standard library only. The only requests go to the artefact URLs in THIRD_PARTY.json, on registry.npmjs.org.
"""
import base64
import hashlib
import io
import json
import os
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = 'https://registry.npmjs.org/'


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_files(item):
    base = ROOT / item['path']
    recorded = item['files_sha256']
    problems = []
    for name, digest in sorted({**recorded, **item.get('derived_files', {})}.items()):
        path = (base / name) if name in recorded else (ROOT / name)
        if not path.is_file():
            problems.append(f'{path.relative_to(ROOT)}: missing')
        elif sha256(path) != digest:
            problems.append(f'{path.relative_to(ROOT)}: SHA-256 differs from THIRD_PARTY.json')
    present = {p.relative_to(base).as_posix() for p in base.rglob('*') if p.is_file()}
    problems += [f'{item["path"]}/{name}: not recorded in THIRD_PARTY.json' for name in sorted(present - set(recorded))]
    return problems


def check_registry(item):
    with urllib.request.urlopen(item['artefact'], timeout=60) as response:
        tgz = response.read()
    algorithm, _, expected = item['artefact_integrity'].partition('-')
    if algorithm != 'sha512' or base64.b64encode(hashlib.sha512(tgz).digest()).decode() != expected:
        return [f'{item["name"]}: {item["artefact"]} does not have the recorded integrity']
    upstream = {}
    with tarfile.open(fileobj=io.BytesIO(tgz), mode='r:gz') as tar:
        for member in tar.getmembers():
            if member.isfile() and member.name.startswith('package/'):
                upstream[member.name[len('package/'):]] = tar.extractfile(member).read()
    vendored = set(item['files_sha256']) - set(item.get('local_files', {}))
    problems = []
    for name in sorted(set(upstream) | vendored):
        if name not in upstream:
            problems.append(f'{item["name"]}: {name} is vendored but not in the registry tarball')
        elif name not in vendored:
            problems.append(f'{item["name"]}: {name} is in the registry tarball but not vendored')
        elif (ROOT / item['path'] / name).read_bytes() != upstream[name]:
            problems.append(f'{item["name"]}: {name} differs from the registry tarball')
    return problems


def main():
    registry = '--registry' in sys.argv[1:]
    problems = []
    for item in json.loads((ROOT / 'THIRD_PARTY.json').read_text())['items']:
        problems += check_files(item)
        line = f'{item["name"]} {item["version"]}: {len(item["files_sha256"])} files re-hashed'
        if registry and item.get('artefact', '').startswith(REGISTRY):
            problems += check_registry(item)
            line += ', compared with the registry tarball'
        print(line)
    for problem in problems:
        print(f'::error::{problem}' if os.environ.get('GITHUB_ACTIONS') else problem, file=sys.stderr)
    sys.exit(1 if problems else 0)


main()
