# Lantern Chat: offline LAN messaging and file transfer

A small, self-hosted chat room for devices on the same Wi-Fi. The laptop runs one Node process; Android Chrome and other browsers connect directly to it. **No cloud service, third-party API, external font, CDN, or remote script is used.** Do not expose this trusted-network app to the public internet.

## Start (one click after cloning)

1. Install Node.js LTS 20 or newer on the laptop (the only prerequisite).
2. Clone the repo and launch:
   - **Windows:** double-click `start.bat`.
   - **macOS/Linux:** run `sh start.sh` (or `chmod +x start.sh && ./start.sh`).
   The launcher installs dependencies on first use and then starts the server — no other commands needed.
3. Alternatively, manually: `npm install` once, then `npm start`.
4. The terminal prints the available LAN URLs and a QR code. Scan it with Android Camera/Google Lens, or type one of the URLs into Chrome. Keep both devices on the same Wi-Fi.
5. Choose a display name. Optionally require a shared PIN by setting `PASSCODE` before starting.

Default port is 3000. If occupied, the server selects the next free port and prints it. Configuration:

| Variable | Default | Description |
|---|---:|---|
| `PORT` | `3000` | Preferred TCP port; next available port is selected if busy |
| `PASSCODE` | unset | Shared PIN required by clients |
| `MAX_FILE_SIZE` | `10737418240` | Max bytes per file (default 10 GiB) |
| `UPLOADS_DIR` | `./uploads` | File storage directory |
| `DATA_DIR` | `./data` | Message log and optional HTTPS certificate |
| `HTTPS` | unset | Set to `1` for HTTPS and secure-context service worker support |

Windows PowerShell example: `$env:PASSCODE='your-private-pin'; $env:HTTPS='1'; npm start`
macOS/Linux shell example: `PASSCODE='your-private-pin' HTTPS=1 npm start`

The `data/messages.ndjson` history and `uploads/` files persist across restarts. Back up these directories if you need to preserve the room. Keep free disk space available. File data streams directly to disk and is never loaded whole into server memory.

## Firewall and Wi-Fi

Allow inbound TCP on the printed port (usually 3000), on **Private/Home networks only**:

- **Windows:** If Windows labels your home Wi-Fi **Public** (as it does by default on many installs), the firewall can block local devices even though the app opens on the laptop. For a trusted home Wi-Fi only, open **Settings → Network & internet → Wi-Fi → your connected network → Network profile type → Private**. Then open *Windows Defender Firewall with Advanced Security → Inbound Rules → New Rule → Port → TCP → 3000 → Allow the connection → Private profile*. Restrict Remote IP to **Local subnet** if the wizard offers it. Use the actual printed port if not 3000. Do not select Public profile or disable the firewall globally. Alternatively, if using PowerShell as Administrator, run `New-NetFirewallRule -DisplayName 'Lantern Chat TCP 3000 (Private LAN)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private -RemoteAddress LocalSubnet`.
- **macOS:** *System Settings → Network → Firewall → Options* and allow incoming connections for the Node executable, or add a TCP rule with your managed firewall tooling. Do not disable the firewall globally.
- **Linux (UFW):** `sudo ufw allow 3000/tcp` (remove later with `sudo ufw delete allow 3000/tcp`). With firewalld, use `sudo firewall-cmd --add-port=3000/tcp --permanent && sudo firewall-cmd --reload`.

The Wi-Fi router must permit device-to-device LAN traffic. Guest Wi-Fi, AP isolation, client isolation, or VLAN separation can prevent clients reaching the laptop even if both have Wi-Fi. Avoid forwarding this port on the router.

## Android and mDNS

The QR code encodes the single best LAN URL (typically the laptop's Wi‑Fi adapter, e.g. `http://192.168.1.3:3000`), which the server selects by preferring private ranges (192.168.x / 10.x) and Wi‑Fi/Ethernet interface names, while demoting Tailscale/Radmin/VirtualBox/WSL/Hyper-V adapters. If the selection is ever wrong (unusual adapter naming), use one of the printed fallback URLs. mDNS is attempted as a convenience fallback, typically `http://chat.local:3000`; availability depends on the OS/router and some Android configurations do not resolve `.local`. LAN IP addresses can change after reconnecting.

On plain HTTP over a LAN IP, browsers do **not** treat the origin as a secure context, so service workers and installable offline caching are unavailable. Core chat and transfers still work over HTTP while the server is reachable.

## Optional HTTPS and Android trust

Start with `HTTPS=1` (see commands above). On first run the server creates a self-signed key and certificate in `data/https-key.pem` and `data/https-cert.pem`, using Node-compatible JavaScript tooling, then prints `https://` LAN URLs. The certificate is valid for IPs present at first generation plus `chat.local` and `localhost`; if the laptop IP changes, remove the two generated PEM files while the server is stopped and restart HTTPS to regenerate. Protect the private key and do not share it.

Android trust setup varies by version/manufacturer. Copy `data/https-cert.pem` to the phone using a trusted local method, then go to **Settings → Security & privacy → More security settings → Install a certificate → CA certificate** (menu wording varies), select the certificate, and confirm the warning. Android may still warn because a self-signed certificate is not a publicly trusted CA; if Chrome will not accept it, use the printed plain HTTP URL for chat, or use a locally managed CA that you control and install its trust root. Never disable certificate checks or enter sensitive credentials on an untrusted connection. HTTPS makes service workers eligible; after the first successful load, the app shell is cached. API data is not cached, so sending still needs the laptop reachable.

## What the app supports

- Shared real-time room with names, online list, typing indicator, timestamps, delivery acknowledgements and append-only persisted text history. The last 100 messages load first; a *Load older messages* button paginates further back.
- **Streaming video/audio**: media is served with byte-range support and `Content-Disposition: inline`, so the built-in players start playing and seek without waiting for the full download; each video bubble shows a client-generated frame thumbnail (offline, no transcoding). The ⬇ button (and any `?download=1` link) still downloads the file with its original filename. Adaptive streaming (HLS/DASH) and transcoding are intentionally not included — they would require ffmpeg/native tooling, which breaks the zero-dependency offline design.
- **Multi-file messages**: pick (or drag/paste) up to 10 files; an attach tray shows per-file progress, size, and a × cancel button. When every upload finishes, the **Send** button posts **one chat bubble containing all files** (image gallery grid for photos, inline players for audio/video, download cards for everything else) with the typed text attached as an optional caption. Works in both directions; IDs are client-generated so no duplicate bubbles.
- **Emoji picker**: offline, vendored dataset (`public/emojis.js`) with category tabs (smileys, gestures, people, animals, food, activity, travel, objects, symbols, flags), keyword search, and cursor-position insertion. Glyphs render with the device's native emoji font — nothing is downloaded.
- **Animated stickers (GIFs)**: six locally generated animated GIFs in `public/stickers/`, produced by `node scripts/make-stickers.js` with a dependency-free GIF89a/LZW encoder (regenerate/customize any time). Pick them from the 🎟️ tab of the emoji panel. **Note:** live GIF search (Giphy/Tenor) is impossible offline — this bundled set is the offline substitute. Stickers persist in history and can be deleted like messages.
- **RTL / Arabic support**: every bubble and the composer use `dir="auto"`, so Arabic (and other right-to-left) messages align and punctuate correctly while English stays left-to-right; bubble tails and action buttons mirror automatically.
- **Long-press actions (WhatsApp-style)**: hold a message (or right-click on desktop) to open an action sheet — **Copy text**, **Share** (system share sheet when available, otherwise copies), and **Delete for everyone** (your own messages). Scrolling or moving the finger cancels the hold.
- **Edit and delete your own text messages** (⋯ menu on each bubble — hover on desktop, tap on mobile). Changes persist across reloads and update every connected device live. File/sticker messages can be deleted (the uploaded file stays on disk; delete it manually in `uploads/` if needed).
- **Clear chat history** from ⋮ → *Clear chat history* (asks for confirmation, applies to everyone, persists; uploaded files are deleted too).
- **QR pairing**: the terminal QR and the **`/qr` web page** (⋮ → *Pair another device (QR)*) encode only the laptop's primary private-LAN address — the Wi-Fi/Ethernet interface is preferred over VPN, Tailscale, VirtualBox, and WSL adapters. Other detected addresses are printed as fallbacks. (Dependency note: `qrcode` replaced `qrcode-terminal`; it renders both the terminal QR and the on-page SVG with no native code.)
- IndexedDB queue for messages sent while disconnected. Reconnect is automatic. Raw interrupted uploads show retry guidance; select the source file again to restart. (Byte-offset upload resumption is not currently implemented.)
- Upload any file type via streamed raw HTTP request, multiple selections, progress, cancel, drag/drop, and clipboard file paste. Collision-safe UUID disk names preserve original names in metadata. Images preview; audio/video have inline players; other files have download links. Downloads support HTTP byte ranges through Express `sendFile`.
- Responsive mobile-first UI, safe-area padding, dark mode and local PWA shell caching on secure contexts.

The browser posts each file's size and encoded original filename in headers and streams its bytes via XHR. The server validates the byte limit, pipes the request into a uniquely named disk file, then the client sends the resulting metadata over WebSocket. Downloads stream from disk with range support and safe Content-Disposition headers. WebSocket chat messages are stored one JSON record per line in `data/messages.ndjson`, then broadcast to connected clients. On reconnect, queued text is delivered and history remains available.

## Security notes

A passcode is a basic shared-room gate, not individual account authentication. When `PASSCODE` is set, the server also issues per-session tokens on WebSocket connect and requires them on history, file, and upload endpoints (sent as `Authorization: Bearer`, `X-Session-Token`, or `?token=` for media tags), so plain HTTP endpoints are not open to anyone who can reach the port. Use a non-guest private Wi-Fi network, set `PASSCODE` if needed, and keep the app and port off the public internet. Uploaded files are stored as data and are never executed by the app. No MIME/extension allowlist is used. The message log is capped at the most recent 5,000 messages; message sequence numbers persist in `data/seq.json` across restarts. Deleting a message removes its uploaded files; clearing history removes all uploaded files. Restrict access to the laptop account and back up/delete these folders as appropriate. For stronger protection, use trusted TLS and a managed private network.

## Troubleshooting

- **Phone cannot connect:** Verify both devices are on the same non-guest Wi-Fi; use an IPv4 URL printed at startup; allow the active port through the laptop firewall; check that a VPN is not routing LAN traffic away.
- **Devices see Wi-Fi but not each other:** Disable guest/AP/client isolation for this private network or use a router SSID/VLAN that allows local peer traffic.
- **Port changed:** 3000 was in use. Use the actual URL and port printed in the terminal.
- **No QR image in terminal:** Use the printed URL. Some terminal fonts do not render block characters correctly.
- **`chat.local` fails:** mDNS is optional and not universally supported. Use the IP URL.
- **Passcode trouble:** Restart with the intended `PASSCODE`; clear the browser's saved Lantern identity in site storage or use a private tab to re-enter it.
- **Upload fails:** Check free disk space, the server's `MAX_FILE_SIZE`, and the selected file. Re-select a file after connection loss; uploads currently restart rather than resume.
- **HTTPS warning:** The certificate is self-signed. Follow the trust steps above or use HTTP on the trusted home network. Never bypass warnings on a network you do not trust.

## Tests

Run `npm test` (`node --test`). Tests cover filename safety, rate limiting, HTTP streaming upload and download range behavior, and WebSocket message persistence/broadcast. No database or native module is used.
