# Go server baselines

What the Go server costs today, so the Rust server can be compared with it.
Measured on 2026-12-28 at commit `f6b9fe61`, on one Apple-silicon Mac
(macOS, Docker in colima, linux/arm64 VM). Each figure is three runs.

## Voice scenario: startup, CPU, memory

`SERVER_BIN=server/bin/mumble-neo scripts/rust-port/baseline.sh` (default
`RUNS=3 TALKERS=4 LISTENERS=4 DURATION=30s`). The binary is `make server`
(`CGO_ENABLED=0`, `-trimpath`, not stripped; 61,629,922 bytes). Each run
starts a fresh process with an empty data dir and
`-mumble-classic=false`, then runs `server/test/voicebench` (4 talkers, 4
listeners, 30 s). Column meanings are in the header of `baseline.sh`.

| Run | startup_ms | idle_rss_mb | cpu_s | cpu_pct | peak_rss_mb | frames sent | frames received |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 212 | 29.1 | 2.23 | 7.2 | 39.0 | 5983 | 41881 |
| 2 | 95 | 29.2 | 2.18 | 7.1 | 39.5 | 5984 | 41888 |
| 3 | 97 | 29.2 | 2.18 | 7.1 | 38.9 | 5984 | 41888 |

Reading it: startup is about 95 ms warm (run 1 paid for a cold file cache,
212 ms); idle resident set 29 MB; under 4 talkers and 4 listeners the server
uses about 7 % of one core and peaks near 39 MB. Use runs 2 and 3 as the
steady figures and run 1 as the cold one.

## Image size

`docker buildx build --platform linux/<arch> --load` of the `Dockerfile`
default target (distroless runtime, the Go binary stripped with `-s -w`, a
static ffmpeg, licence files). "Size" is `docker image inspect` `Size`, the
uncompressed content of the layers.

| Architecture | Run 1 | Run 2 | Run 3 | Size |
| --- | ---: | ---: | ---: | --- |
| linux/arm64 | 62,943,165 | 62,943,165 | 62,943,165 | 62.9 MB |
| linux/amd64 | 63,855,568 | 63,855,568 | 63,855,568 | 63.9 MB |

(The three runs are equal because runs 2 and 3 reuse the layer cache of run 1;
the first build of each architecture was a cold build. `docker images` shows
161 MB of "disk usage" for the arm64 image: that is the local image store's
unpacked figure, not the image size.)

### Caveat: the amd64 build on an arm64 host

The Dockerfile's cross-build of ffmpeg installs `gcc-$triplet`, which for
amd64 is `gcc-x86_64-linux-gnu`; Debian names that package
`gcc-x86-64-linux-gnu`, so `docker buildx build --platform linux/amd64` fails
on an arm64 build host with `E: Unable to locate package
gcc-x86_64-linux-gnu` (exit 100). It works on an amd64 host, where no cross
compiler is installed. The amd64 figures above were measured with a throwaway
copy of the Dockerfile in which only that package name was changed; the repo's
`Dockerfile` is untouched. The ffmpeg output does not depend on it.

## Not recorded here

- Compressed (registry) size: nothing was pushed or published.
- Rust figures: no Rust binary exists yet.
