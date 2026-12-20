# Pebble Vikunja Plugin

A native Pebble Index / Pebble mobile app (`v2.0.0+`) plugin for sending voice reminders and to-dos directly to a self-hosted [Vikunja](https://vikunja.io/) instance.

## Features

- Registers Vikunja as a native Pebble Index **Reminders** destination (`reminders/configured`, `reminders/list`, `create_reminder`).
- Connects directly from the Pebble mobile app to your Vikunja server's `/api/v1/` REST API (works across Vikunja `v0.24.x`–`v2.x` with no bridge server required).
- Supports custom HTTPS instances (e.g., `https://todo.example.com`) and optional local-network HTTP instances (`localhost`, RFC1918 LAN IPs, `.local`/`.lan`/`.home`/`.internal`, and Tailscale `100.64.0.0/10` / `*.ts.net`).
- Stores your Vikunja API token in `Pebble.secureStorage` and prevents accidental cross-origin token reuse when editing the server URL.
- Includes connection testing, dynamic Vikunja project discovery, default project selection (falling back to Inbox), auto-reminder toggle, and default priority.

## Vikunja API Token Setup

1. Open your Vikunja web app and go to **Settings → API Tokens**.
2. Click **Create a token**.
3. Enable the minimum permissions required for v1:
   - **Projects:** `Read All`
   - **Tasks:** `Create`
   *(Optional: add **Tasks:** `Read All`, `Read One`, `Update` if you plan to reuse the token for future list/complete actions.)*
4. Copy the `tk_...` token immediately and paste it into the Vikunja plugin settings page in the Pebble mobile app.

## Building & Sideloading

### 1. Run Unit Tests
Requires Node.js 20+ (zero npm dependencies):

```bash
npm test
```

### 2. Build the `.pbw` Package
Packages `appinfo.json`, `src/plugin/index.js`, and `src/config.html` into `build/pebble-vikunja-plugin.pbw` (no Pebble C SDK required):

```bash
npm run build
```

### 3. Sideload & Configure in the Pebble Mobile App (`v2.0.0+`)
1. Transfer `build/pebble-vikunja-plugin.pbw` to your phone (Tailscale Taildrop, Syncthing, AirDrop, Files, email, or USB).
2. In the **Pebble** app, open **Settings** and enable **Show Debug Options**.
3. Go to the **Apps** tab, tap the **Sideload App** (upload-file) icon in the top-right bar, and select `pebble-vikunja-plugin.pbw`.
4. Approve the **Internet** permission prompt (and **Local Network** if using a LAN HTTP server), then switch to **Apps → Plugins → Vikunja**.
5. Tap the Vikunja plugin's settings icon, enter your Vikunja URL and API token, tap **Test & load projects**, choose a default project if desired, and tap **Save settings**.
6. In **Index 01 / Reminders settings**, select **Vikunja** as your reminder destination and dictate a test reminder (e.g., *"Remind me tomorrow at 9am to test Vikunja"*).

## Self-Hosting & Troubleshooting

- **Reverse proxies & SSO:** Ensure `/api/v1/*` passes the `Authorization` header through to Vikunja and is not intercepted by interactive SSO login walls (e.g., Authelia/Authentik forward-auth).
- **HTTPS certificates:** Public/custom HTTPS instances must present a certificate trusted by Android/iOS (e.g., Let's Encrypt or Tailscale HTTPS). Self-signed certificates without an OS-installed root CA will fail with a network error.
- **CORS:** If your mobile WebView enforces CORS on plugin requests, ensure Vikunja has `cors.enable: true` (default in most installs).
- **401 Unauthorized / 403 Forbidden:** Verify the token hasn't expired and has **Projects: Read All** and **Tasks: Create** enabled.
- **Permission blocked:** Re-open the Vikunja plugin's Permissions screen in the Pebble mobile app and confirm **Internet** (or **Local Network**) is enabled.

## Attribution & License

- `scripts/pack-plugin-pbw.py` is adapted from [`coredevices/pebble-apps`](https://github.com/coredevices/pebble-apps).
- This is an unofficial community integration and is not affiliated with or endorsed by Vikunja. "Vikunja" is a trademark of its respective owner.
- Licensed under the [MIT License](LICENSE).
