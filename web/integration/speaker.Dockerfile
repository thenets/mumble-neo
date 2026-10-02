# A Chromium with a real audio output, for proving sound actually leaves the app.
#
# Everything else in web/integration runs the browser against Chromium's fake
# audio, which never reaches a device. That is fine for proving a path works and
# useless for proving what the user would hear, because a media element that
# renders nothing and a media element that renders to nothing look identical from
# inside the page. So this image adds the one thing missing: PulseAudio with a
# null sink, whose monitor can be recorded.
#
# Pinned to the same Playwright release as web/node_modules, because Playwright
# refuses to drive a browser build it does not recognise.
#
# Built by speaker-e2e.sh as mn-speaker-<tag>; nothing here is a runtime image.
FROM mcr.microsoft.com/playwright:v1.63.0-noble

# pulseaudio + utils gives us the null sink and parecord. dbus is pulled in
# because PulseAudio logs noisily and exits if its session bus is missing, and
# the exit is what would break the recording rather than any missing feature.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		pulseaudio pulseaudio-utils dbus \
	&& rm -rf /var/lib/apt/lists/*

# Playwright's Node package, installed at the filesystem root so that an ESM
# import from /web/integration resolves it by walking up to /node_modules.
# /usr/lib/node_modules would not: Node's ESM resolver ignores NODE_PATH, and the
# repo's own web/node_modules is a symlink into the developer's checkout that
# does not exist inside a container.
RUN mkdir -p /pwinstall \
	&& cd /pwinstall \
	&& npm init -y >/dev/null \
	&& PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --no-audit --no-fund playwright@1.63.0 \
	&& mv /pwinstall/node_modules /node_modules \
	&& rm -rf /pwinstall