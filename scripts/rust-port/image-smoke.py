#!/usr/bin/env python3
"""Verify a local production image and stop its isolated server on exit."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import ssl
import subprocess
import tarfile
import time
import urllib.request
import uuid


PROGRAM = '/usr/local/bin/mumble-neo'
NOTICE_DIR = '/usr/share/doc/mumble-neo'
ROOT = Path(__file__).resolve().parents[2]
DOCKER = os.environ.get('DOCKER', 'docker')


def docker(*args):
    return subprocess.check_output([DOCKER, *args], timeout=35)


def copied(container, path):
    data = docker('cp', f'{container}:{path}', '-')
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        member = archive.getmember(Path(path).name)
        return archive.extractfile(member).read()


def start(container):
    since = f'{time.time_ns() / 1_000_000_000:.9f}'
    with subprocess.Popen([DOCKER, 'events', '--since', since, '--filter', f'container={container}',
                           '--filter', 'event=health_status: healthy', '--format', '{{.Action}}'],
                          stdout=subprocess.PIPE) as events:
        try:
            docker('start', container)
            ready, _, _ = select.select([events.stdout], [], [], 35)
            if not ready or events.stdout.readline().strip() != b'health_status: healthy':
                raise RuntimeError('container did not report healthy')
        finally:
            events.terminate()


def smoke(image, version, commit):
    meta = json.loads(docker('image', 'inspect', image))[0]
    config = meta['Config']
    version_line = f'mumble-neo {version} ({commit})'
    assert config['Labels']['org.opencontainers.image.version'] == version
    assert config['Labels']['org.opencontainers.image.revision'] == commit
    assert config['Entrypoint'] == [PROGRAM] and config['User'] == '65532:65532'
    assert {'8443/tcp', '8443/udp', '64738/tcp', '64738/udp'} <= config['ExposedPorts'].keys()
    print(f"{image} {meta['Id']} {meta['Os']}/{meta['Architecture']}", flush=True)

    container = f'neo-image-smoke-{uuid.uuid4().hex}'
    created = False
    try:
        with socket.socket() as tcp, socket.socket(type=socket.SOCK_DGRAM) as udp:
            tcp.bind(('127.0.0.1', 0))
            port = tcp.getsockname()[1]
            udp.bind(('127.0.0.1', port))
        docker('create', '--name', container, '--health-interval', '1s',
               '-p', f'127.0.0.1:{port}:8443/tcp', '-p', f'127.0.0.1:{port}:8443/udp', image)
        created = True
        start(container)

        def get(path):
            context = ssl._create_unverified_context()  # isolated loopback development certificate
            with urllib.request.urlopen(f'https://127.0.0.1:{port}/{path}', context=context, timeout=5) as response:
                return response.read()

        def probe():
            docker('exec', container, PROGRAM, '-healthcheck')
            assert json.loads(get('healthz'))['store_ok']
            info = json.loads(get('api/v1/info'))
            assert info['version'] == version and info.get('ui'), info

        probe()
        index = get('')
        scripts = re.findall(rb'<script[^>]+src="(/assets/[^"\s]+\.js)"', index)
        assert scripts, 'embedded UI entry script is missing from index.html'
        for entry in scripts:
            assert get(entry.decode().lstrip('/')), entry
        notices = get('THIRD_PARTY_NOTICES.txt')
        for filename in ('THIRD_PARTY_NOTICES.txt', 'RUST_NOTICES.txt'):
            shipped = copied(container, f'{NOTICE_DIR}/{filename}')
            assert shipped == (ROOT / 'licenses' / 'server' / filename).read_bytes(), filename
            assert shipped in notices, filename
        docker('exec', container, PROGRAM, 'admin', 'users', '-data-dir', '/data')
        assert docker('exec', container, PROGRAM, '-version').decode().strip() == version_line
        assert b'--enable-libvpx' in docker('exec', container, 'ffmpeg', '-version')
        assert b'FFmpeg' in copied(container, '/usr/share/doc/ffmpeg/LICENSE.md')
        binary = copied(container, PROGRAM)
        assert binary.startswith(b'\x7fELF') and b'Go build ID' not in binary
        print(f'{version_line}, executable SHA-256 {hashlib.sha256(binary).hexdigest()}')

        before = copied(container, '/data/tls/dev-cert.pem')
        docker('stop', '--timeout', '10', container)
        assert docker('inspect', '--format', '{{.State.ExitCode}}', container).strip() == b'0'
        start(container)
        probe()
        assert before == copied(container, '/data/tls/dev-cert.pem')
        print('Image health, embedded UI and notices, FFmpeg, and mounted data after restart passed.')
    except Exception:
        if created:
            # Keep the locally generated bootstrap credential out of logs.
            logs = docker('logs', container).decode(errors='replace')
            print('\n'.join(line for line in logs.splitlines() if 'bootstrap' not in line.lower()))
        raise
    finally:
        if created:
            docker('rm', '--force', '--volumes', container)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image')
    parser.add_argument('version')
    parser.add_argument('commit')
    args = parser.parse_args()

    def terminate(signum, frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    smoke(args.image, args.version, args.commit)
