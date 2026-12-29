"""Strict HTTP response comparison for the local Go/Rust parity fixture."""

import base64
import gzip
import hashlib
import http.client
import json
import re
import socket
import ssl
import sys
from http import HTTPStatus
from pathlib import Path
from urllib.parse import urlsplit


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fetch(port, path, method, headers):
    # The parity launcher owns these loopback servers and their fresh certs.
    with socket.create_connection(('127.0.0.1', port), timeout=5) as tcp:
        with ssl._create_unverified_context().wrap_socket(tcp, server_hostname='localhost') as tls:
            lines = [f'{method} {path} HTTP/1.1']
            names = {name.lower() for name, _ in headers}
            if 'host' not in names:
                lines.append(f'Host: 127.0.0.1:{port}')
            if 'connection' not in names:
                lines.append('Connection: close')
            lines.extend(f'{name}: {value}' for name, value in headers)
            tls.sendall(('\r\n'.join(lines) + '\r\n\r\n').encode('ascii'))
            with http.client.HTTPResponse(tls, method=method) as response:
                response.begin()
                status = response.status
                fields = [(name.lower(), value.strip()) for name, value in response.getheaders()]
                if status == HTTPStatus.SWITCHING_PROTOCOLS:
                    return status, fields, b''
                if method == 'HEAD' or status in (204, 304):
                    require(response.fp.read(1) == b'', f'{method} {status} sent an unexpected body')
                    return status, fields, b''
                return status, fields, response.read()


def header(fields, name):
    values = [value for key, value in fields if key == name]
    require(len(values) <= 1, f'duplicate {name} header')
    return values[0] if values else None


def check_length(fields, body, payload):
    length = header(fields, 'content-length')
    coding = header(fields, 'transfer-encoding')
    require(not coding or coding.lower() == 'chunked', f'unsupported transfer coding {coding}')
    require(length is None or re.fullmatch(r'[0-9]+', length), f'invalid length {length}')
    require(length is None or coding is None, 'ambiguous response length')
    if length is not None and payload:
        require(int(length) == len(body), f'content-length {length} != {len(body)}')


def digest(body):
    return len(body), hashlib.sha256(body).hexdigest()


def ranges(value, size):
    require(value is not None and value.startswith('bytes='), '206 without a byte-range request')
    requested = []
    for span in value[6:].split(','):
        first, last = span.strip().split('-', 1)
        if first:
            start = int(first)
            if start >= size:
                continue
            end = min(int(last), size - 1) if last else size - 1
        else:
            tail = int(last)
            if tail == 0:
                continue
            start, end = max(size - tail, 0), size - 1
        require(0 <= start <= end, f'invalid requested span {span}')
        requested.append((start, end))
    require(requested and sum(end - start + 1 for start, end in requested) <= size,
            '206 for an empty or oversized set of ranges')
    return requested


def byte_range(fields, start, end, size):
    wanted = f'bytes {start}-{end}/{size}'
    require(header(fields, 'content-range') == wanted, f'expected Content-Range {wanted}')


def multipart(body, boundary, requested, full, media):
    # Consume the exact payload length from each header block. Splitting on a
    # boundary-looking byte sequence inside a range would hide payload changes.
    marker = b'--' + boundary.encode('ascii')
    remaining = body
    for start, end in requested:
        lead = marker + b'\r\n'
        require(remaining.startswith(lead), 'multipart delimiter does not match its header')
        block, sep, remaining = remaining[len(lead):].partition(b'\r\n\r\n')
        require(bool(sep), 'missing multipart header terminator')
        fields = []
        for line in block.decode('ascii').split('\r\n'):
            name, value = line.split(':', 1)
            fields.append((name.lower(), value.strip()))
        require(sorted(name for name, _ in fields) == ['content-range', 'content-type'],
                'unexpected multipart headers')
        require(header(fields, 'content-type') == media, 'wrong multipart part type')
        byte_range(fields, start, end, len(full))
        payload = full[start:end + 1] + b'\r\n'
        require(remaining.startswith(payload), 'multipart part bytes or CRLF differ from the representation')
        remaining = remaining[len(payload):]
    require(remaining == marker + b'--\r\n', 'missing or malformed multipart closing delimiter')


def normalized(status, fields, body, method, port, path, request, full=None):
    response = dict(fields)
    coding = header(fields, 'content-encoding')
    media = header(fields, 'content-type')
    alternatives = header(fields, 'alt-svc')
    omit = {'date', 'connection'}
    payload = method != 'HEAD' and status not in (101, 204, 304)
    check_length(fields, body, payload)
    if alternatives is not None:
        require(alternatives == f'h3=":{port}"; ma=86400', f'wrong advertised HTTP/3 port: {alternatives}')
        response['alt-svc'] = 'h3=":PORT"; ma=86400'

    if status == 101:
        require(path == '/neo/v1/ws' and response.get('upgrade', '').lower() == 'websocket',
                'unexpected protocol upgrade')
        require(response.get('connection', '').lower() == 'upgrade', 'missing Connection: upgrade')
        require(response.get('sec-websocket-accept') == 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
                'bad WebSocket accept for the fixture key')

    if status == 206:
        require(full is not None, 'range response without the same server’s full representation')
        contents, full_type, full_encoding = full
        require(coding == full_encoding, 'range response changed its representation encoding')
        requested = ranges(request.get('range'), len(contents))
        if len(requested) == 1:
            start, end = requested[0]
            byte_range(fields, start, end, len(contents))
            require(media == full_type, 'wrong single-range media type')
            require(header(fields, 'content-length') == str(end - start + 1), 'wrong range length')
            if payload:
                require(body == contents[start:end + 1], 'single-range bytes differ from the representation')
            if coding == 'gzip':
                response['content-range'] = f'bytes {start}-{end}/GZIP'
        else:
            boundary = re.fullmatch(r'multipart/byteranges; boundary=([0-9a-f]{60})', media or '')
            require(boundary is not None, 'missing or malformed multipart boundary header')
            response['content-type'] = 'multipart/byteranges; boundary=BOUNDARY'
            if payload:
                multipart(body, boundary[1], requested, contents, full_type)
            if coding == 'gzip':
                omit.add('content-length')
        body_value = tuple((start, end, digest(contents[start:end + 1]) if coding != 'gzip' else None)
                           for start, end in requested)
    elif coding == 'gzip':
        omit.add('content-length')
        body_value = digest(gzip.decompress(body)) if payload else None
    elif payload and status == 200 and urlsplit(path).path == '/api/v1/info':
        info = json.loads(body)
        require(info.get('backend') in ('go', 'rust'), 'missing or invalid backend')
        transport = info['webtransport']
        expected = f'https://{request.get("host", f"127.0.0.1:{port}")}/neo/v1'
        require(transport.get('url') == expected, f'wrong WebTransport URL: {transport.get("url")}')
        for cert in transport['certHashes']:
            require(len(base64.b64decode(cert, validate=True)) == 32, 'invalid certificate hash')
        if 'host' not in request:
            body = body.replace(f'"url":"{expected}"'.encode(), b'"url":"https://127.0.0.1:PORT/neo/v1"', 1)
        body = re.sub(rb'("certHashes":\[)([^\]]*?)(\])',
                      lambda m: m[1] + b','.join([b'"HASH"'] * len(transport['certHashes'])) + m[3], body, count=1)
        body = re.sub(rb'("certNotAfter":)"[^"\r\n]+"', rb'\1"TIME"', body, count=1)
        body = re.sub(rb'("backend":)"(?:go|rust)"', rb'\1"IMPLEMENTATION"', body, count=1)
        omit.add('content-length')
        body_value = digest(body)
    elif payload and status == 200 and path == '/healthz':
        # The two processes start separately. The build stamps are verified
        # separately and are the only other fields allowed to differ here.
        body_value = digest(re.sub(rb'("uptime_s":)[0-9]+', rb'\g<1>0', body, count=1))
    else:
        if method == 'HEAD' and urlsplit(path).path == '/api/v1/info':
            omit.add('content-length')
        body_value = digest(body) if payload else None

    comparable = sorted((name, response[name] if name in ('alt-svc', 'content-type', 'content-range') else value)
                        for name, value in fields if name not in omit)
    return status, comparable, body_value


def request_args(args):
    method, headers = 'GET', []
    args = iter(args)
    for arg in args:
        if arg == '-I':
            method = 'HEAD'
        elif arg == '-X':
            method = next(args)
        elif arg == '-H':
            name, value = next(args).split(':', 1)
            headers.append((name, value.strip()))
        else:
            raise ValueError(f'unknown parity argument {arg}')
    return method, headers


def compare_case(name, path, args, ports, fixture):
    method, headers = request_args(args)
    request = {key.lower(): value for key, value in headers}
    answers = []
    for port in ports:
        status, fields, body = fetch(port, path, method, headers)
        full = None
        if status == 206:
            plain_headers = [(key, value) for key, value in headers
                             if key.lower() not in ('range', 'if-range')]
            whole_status, whole_fields, whole_body = fetch(port, path, 'GET', plain_headers)
            require(whole_status == 200, f'full representation returned {whole_status}')
            check_length(whole_fields, whole_body, True)
            encoding = header(whole_fields, 'content-encoding')
            expected = (fixture / path.lstrip('/')).read_bytes()
            require((gzip.decompress(whole_body) if encoding == 'gzip' else whole_body) == expected,
                    'full representation differs from the fixture')
            full = whole_body, header(whole_fields, 'content-type'), encoding
        if name == 'relay-upgrade':
            require(status == 101, f'WebSocket upgrade returned {status}')
        if name in ('range-gz', 'range-multi-gz'):
            require(status == 206 and header(fields, 'content-encoding') == 'gzip',
                    'compressed range request did not receive a gzip 206')
        answers.append(normalized(status, fields, body, method, port, path, request, full))
    require(answers[0] == answers[1], f'reference {answers[0]!r}\n candidate {answers[1]!r}')


def main():
    fixture, ref, cand, *cases = sys.argv[1:]
    ports = int(ref), int(cand)
    require(bool(cases), 'no HTTP parity cases selected')
    failures = 0
    for case in cases:
        name, path, *args = case.split('|')
        try:
            compare_case(name, path, args, ports, Path(fixture))
        except (ValueError, OSError, http.client.HTTPException) as exc:
            print(f'FAIL  {name}: {exc}', flush=True)
            failures += 1
        else:
            print(f'PASS  {name}', flush=True)
    print(f'web-parity: {len(cases) - failures} passed, {failures} failed')
    return bool(failures)


if __name__ == '__main__':
    sys.exit(main())
