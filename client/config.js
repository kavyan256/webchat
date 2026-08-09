// Runtime config for the client. Edit this to point at your homeserver.
// Loaded before main.js (no build step — it's just a static file served by Cloudflare).
window.STEAMCHAT_CONFIG = {
  // The Cloudflare Tunnel public hostname for your Go server.
  // Leave blank to auto-use the same host that served the page.
  serverHost: 'chat.kavyan.dev',

  // Port the Go server listens on when you're testing off-Cloudflare (see below).
  devServerPort: 8080,
};

// Build the WebSocket URL for the server.
//
// When the page is served from anywhere other than Cloudflare — localhost, or the
// laptop's tailnet address while you're SSHed in with no browser on the host — talk
// to the Go server on that same host instead of the public hostname. That makes
// local testing zero-config and leaves the deployed site untouched.
window.STEAMCHAT_WS_URL = (() => {
  const h = location.hostname;
  const isDevHost =
    h === 'localhost' ||
    h === '127.0.0.1' ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || // Tailscale CGNAT range
    /^192\.168\./.test(h) ||
    /^10\./.test(h);

  // ?port=8090 points a dev page at a server on another port, so you can try a
  // build without disturbing whatever is serving on the usual one.
  const portOverride = new URLSearchParams(location.search).get('port');
  const devPort = portOverride || window.STEAMCHAT_CONFIG.devServerPort;

  const host = isDevHost
    ? `${h}:${devPort}`
    : window.STEAMCHAT_CONFIG.serverHost || location.host;

  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${host}/ws`;
})();
