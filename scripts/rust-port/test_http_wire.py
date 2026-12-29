import gzip
import http.client
import io
from pathlib import Path
import unittest
from unittest.mock import patch

from http_wire import compare_case, normalized


class WireComparisonTests(unittest.TestCase):
    def test_info_requires_a_backend_and_compares_other_fields(self):
        def answer(backend, name='instance'):
            body = ('{"name":"%s","backend":"%s","webtransport":'
                    '{"url":"https://127.0.0.1:12345/neo/v1","certHashes":[]}}'
                    % (name, backend)).encode()
            fields = [('content-length', str(len(body)))]
            return normalized(200, fields, body, 'GET', 12345, '/api/v1/info', {})

        self.assertEqual(answer('go'), answer('rust'))
        self.assertNotEqual(answer('go'), answer('rust', 'other'))
        with self.assertRaisesRegex(ValueError, 'invalid backend'):
            answer('unknown')

    def test_body_hash_does_not_normalize_dynamic_looking_content(self):
        left = b'f' * 60 + b' https://127.0.0.1:12345 {"uptime_s":1}'
        right = b'e' * 60 + b' https://127.0.0.1:12346 {"uptime_s":2}'
        fields = [('content-length', str(len(left)))]
        self.assertNotEqual(normalized(200, fields, left, 'GET', 12345, '/asset', {}),
                            normalized(200, fields, right, 'GET', 12346, '/asset', {}))

    def test_request_failure_cannot_be_reported_as_equal(self):
        for error in (OSError('connection refused'), http.client.IncompleteRead(b'a', 2)):
            with self.subTest(error=error), patch('http_wire.fetch', side_effect=error):
                with self.assertRaises(type(error)):
                    compare_case('root', '/', [], (1, 2), Path('.'))

    def test_http_reader_rejects_a_truncated_body(self):
        class Socket:
            def makefile(self, mode):
                return io.BytesIO(b'HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\na')

        with http.client.HTTPResponse(Socket()) as response:
            response.begin()
            with self.assertRaises(http.client.IncompleteRead):
                response.read()

    def test_gzip_range_bytes_and_total_are_checked(self):
        compressed = gzip.compress(b'payload' * 300, mtime=0)
        fields = [('content-encoding', 'gzip'), ('content-type', 'text/plain'),
                  ('content-length', '5'), ('content-range', f'bytes 1-5/{len(compressed)}')]
        args = ('GET', 50, '/asset', {'range': 'bytes=1-5'}, (compressed, 'text/plain', 'gzip'))
        normalized(206, fields, compressed[1:6], *args)
        with self.assertRaisesRegex(ValueError, 'range bytes'):
            normalized(206, fields, b'12345', *args)
        with self.assertRaisesRegex(ValueError, 'Content-Range'):
            normalized(206, fields[:-1] + [('content-range', 'bytes 1-5/5')], compressed[1:6], *args)

    def test_gzip_compressors_may_differ_for_the_same_content(self):
        original = b'payload' * 300
        a, b = [gzip.compress(original, compresslevel=level, mtime=0) for level in (1, 9)]
        self.assertNotEqual(a, b)
        def answer(data):
            fields = [('content-encoding', 'gzip'), ('content-length', str(len(data)))]
            return normalized(200, fields, data, 'GET', 50, '/asset', {})

        self.assertEqual(answer(a), answer(b))
        with self.assertRaises(OSError):
            answer(b'not gzip')

    def test_multipart_uses_matching_boundary_ranges_payload_and_crlf(self):
        full = b'0123456789'
        boundary = 'ab' * 30
        marker = boundary.encode()
        part = b'\r\nContent-Range: bytes %d-%d/10\r\nContent-Type: text/plain\r\n\r\n'
        good = (b'--' + marker + part % (0, 1) + b'01\r\n'
                + b'--' + marker + part % (6, 7) + b'67\r\n'
                + b'--' + marker + b'--\r\n')

        def answer(data):
            fields = [('content-type', f'multipart/byteranges; boundary={boundary}'),
                      ('content-length', str(len(data)))]
            return normalized(206, fields, data, 'GET', 50, '/asset',
                              {'range': 'bytes=0-1,6-7'}, (full, 'text/plain', None))

        answer(good)
        for corrupt in (good.replace(marker, b'c' * 60, 1), good[:-4],
                        good.replace(b'1/10', b'1/11', 1), good.replace(b'67\r\n', b'76\r\n', 1)):
            with self.subTest(corrupt=corrupt), self.assertRaises(ValueError):
                answer(corrupt)


if __name__ == '__main__':
    unittest.main()
