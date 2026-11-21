package org.thenets.mumbleneo.core

import org.json.JSONObject

/**
 * The page side of window.neoDesktop: a document-start script that the
 * WebView runs only on the chosen server's origin
 * (WebViewCompat.addDocumentStartJavaScript with that origin as the only
 * rule), in the top frame only. It talks to the app over the channel object
 * WebViewCompat.addWebMessageListener injects on that same origin only
 * (window.neoAndroidBridge), which hands the app the sender's origin and
 * frame with every message; MainActivity checks both again.
 *
 * It also saves files: a click on <a download> whose URL is blob:, data: or
 * this origin (the photo viewer's Save, a local recording, a chat
 * attachment) is fetched here, inside the page, where the server's
 * certificate is already trusted and blob: URLs resolve, and handed to the
 * app as base64 to write into Downloads. Android's DownloadManager can fetch
 * neither a blob: URL nor anything behind a self-signed certificate.
 */
object BridgeScript {
    fun source(version: String): String = TEMPLATE
        .replace("__VERSION__", JSONObject.quote(version))
        .replace("__CHANNEL__", Bridge.CHANNEL)

    /** A script for evaluateJavascript: fetch `url` in the page and save it as `name` (DownloadListener's fallback). */
    fun saveUrl(url: String, name: String): String =
        "window.__neoAndroidSave && window.__neoAndroidSave(${JSONObject.quote(url)}, ${JSONObject.quote(name)});"

    /**
     * A script for evaluateJavascript when the app goes to the background:
     * the page's onBackground callbacks run (the web client turns the camera
     * off; voice goes on). Nothing on a page without the bridge.
     */
    const val BACKGROUND = "window.__neoAndroidBackground && window.__neoAndroidBackground();"

    private val TEMPLATE = """
(() => {
  'use strict';
  if (window !== window.top || 'neoDesktop' in window) return;
  const channel = () => globalThis.__CHANNEL__;
  const post = (msg) => {
    const ch = channel();
    if (!ch) return false;
    try { ch.postMessage(JSON.stringify(msg)); return true; } catch (e) { return false; }
  };
  let seq = 0;
  const waiting = new Map();
  let listening = false;
  const listen = () => {
    const ch = channel();
    if (listening || !ch) return;
    listening = true;
    ch.addEventListener('message', (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      const done = m && waiting.get(m.id);
      if (done) { waiting.delete(m.id); done(m.result); }
    });
  };
  const ask = (m, a) => new Promise((resolve) => {
    listen();
    const id = ++seq;
    waiting.set(id, resolve);
    if (!post({ id, m, a })) { waiting.delete(id); resolve({ ok: false, error: 'The app is not reachable from this page.' }); return; }
    setTimeout(() => { if (waiting.delete(id)) resolve({ ok: false, error: 'The app gave no answer.' }); }, 5000);
  });
  const background = new Set();
  const bridge = Object.freeze({
    version: __VERSION__,
    platform: 'android',
    onPushToTalk(cb) {
      if (typeof cb !== 'function') throw new TypeError('onPushToTalk takes a function');
      // No global hotkeys on Android: it never fires.
      return () => {};
    },
    setPushToTalkKey(accelerator) {
      return ask('pttKey', accelerator === undefined ? null : accelerator);
    },
    setBadge(count) { post({ m: 'badge', a: Number(count) || 0 }); },
    setStatus(s) {
      post({ m: 'status', a: {
        connected: Boolean(s && s.connected), muted: Boolean(s && s.muted),
        deafened: Boolean(s && s.deafened), talking: Boolean(s && s.talking),
      } });
    },
    switchServer() { post({ m: 'switchServer' }); },
    onBackground(cb) {
      if (typeof cb !== 'function') throw new TypeError('onBackground takes a function');
      background.add(cb);
      return () => { background.delete(cb); };
    },
  });
  // The app went behind (MainActivity.onStop): the page turns the camera off.
  const wentBehind = () => {
    for (const cb of [...background]) { try { cb(); } catch (e) { /* the next one still runs */ } }
  };
  Object.defineProperty(window, '__neoAndroidBackground', { value: wentBehind, enumerable: false, configurable: false, writable: false });
  Object.defineProperty(window, 'neoDesktop', { value: bridge, enumerable: false, configurable: false, writable: false });

  // --- saving files ---
  const MAX = 64 * 1024 * 1024;
  const save = (href, name) => {
    fetch(href, { credentials: 'same-origin' })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.blob(); })
      .then((b) => {
        if (b.size > MAX) throw new Error('too large');
        return new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve([b, String(fr.result)]);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(b);
        });
      })
      .then(([b, url]) => post({ m: 'save', a: { name, type: b.type || '', data: url.slice(url.indexOf(',') + 1) } }),
            () => post({ m: 'save', a: { name, error: true } }));
  };
  Object.defineProperty(window, '__neoAndroidSave', { value: save, enumerable: false, configurable: false, writable: false });
  const fileName = (a, u) => a.getAttribute('download') || decodeURIComponent((u.pathname.split('/').pop() || ''));
  window.addEventListener('click', (e) => {
    const t = e.target;
    const a = t && t.closest ? t.closest('a[href]') : null;
    if (!a) return;
    let u;
    try { u = new URL(a.href, location.href); } catch (err) { return; }
    const local = u.protocol === 'blob:' || u.protocol === 'data:' || u.origin === location.origin;
    if (!local) return;
    if (a.hasAttribute('download')) {
      e.preventDefault();
      save(u.href, fileName(a, u));
    } else if (a.target === '_blank') {
      // "Open original", an attachment link: there is no second window
      // here, no other app can read this page's blob: URLs, and the system
      // browser does not trust the server's self-signed certificate. Save it
      // instead.
      e.preventDefault();
      save(u.href, fileName(a, u));
    }
  }, true);
})();
""".trimIndent()
}
