# Pebble Vikunja Plugin

A native Pebble Index / Pebble mobile app (`v2.0.0+`) plugin for sending voice reminders and rich tasks directly to [Vikunja](https://vikunja.io/) (Vikunja Cloud or self-hosted).

## Features

- **Standard Reminders Destination (`create_reminder`):** Works with Pebble Index's built-in reminders (including offline/local-model capture) with `reminders/configured` and `reminders/list`.
- **Rich & Recurring Tasks (`create_vikunja_task`):** Composable action exposed to the Index cloud assistant supporting any combination of:
  - **Recurrence:** Fixed intervals (*"every 3 days at 10:00"*, *"every other Sunday"*) and monthly calendar repeats (*"1st of every month"*), counted from either the due date or completion date.
  - **Projects:** Place tasks by project name (e.g., *"in Pets"*, *"in Cleaning & Maintenance"*).
  - **Labels / Tags:** Attach existing labels (with an optional setting to auto-create missing labels).
  - **Assignees & Nicknames:** Pull users from your Vikunja projects in plugin settings and add local spoken nicknames (e.g., *"assign to Cayla"*, *"assign to me"*).
  - **Priority & Notes:** Set priority (`0`–`5`) and extra task description text.
- **Voice Task Queries (`list_vikunja_tasks`):** Ask what's due or list tasks filtered by project, search text, due date range, label, or priority.
- **Voice Task Completion (`complete_vikunja_task`):** Mark open tasks done by ID or title (with safe ambiguity checks).
- **Direct Phone-to-Vikunja Connection:** Connects straight to `/api/v1/` across Vikunja `v0.24.x`–`v2.x` with no bridge server required; stores your API token in `Pebble.secureStorage`.

## Vikunja API Token Setup

1. Open your Vikunja web app and go to **Settings → API Tokens → Create a token**.
2. Choose permissions:
   - **Recommended:** Select the **Task Management** preset (already includes Tasks, Labels, Task Labels, Task Assignees, and Projects: Read All). Add **Projects → Projectusers** if you want assignee discovery.
   - **Minimal (capture-only without labels/assignees):** Enable only **Projects → Read all** and **Tasks → Create** (covers simple reminders, projects, priority, notes, and recurrence).
3. Copy the `tk_...` token immediately and paste it into the Vikunja plugin settings page in the Pebble mobile app.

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
5. Tap the Vikunja plugin's settings icon, enter your Vikunja URL and API token, tap **Test & load projects** (and **Load users from Vikunja** if you want to add assignee nicknames), then tap **Save settings**.
6. In **Index 01 / Reminders settings**, select **Vikunja** as your reminder destination and dictate a test reminder (e.g., *"Remind me every three days at 10am to water the lawn, tag it housework, and assign it to Cayla"*).

## Self-Hosting & Troubleshooting

- **Reverse proxies & SSO:** Ensure `/api/v1/*` passes the `Authorization` header through to Vikunja and is not intercepted by interactive SSO login walls (e.g., Authelia/Authentik forward-auth).
- **HTTPS certificates:** Public/custom HTTPS instances must present a certificate trusted by Android/iOS (e.g., Let's Encrypt or Tailscale HTTPS). Self-signed certificates without an OS-installed root CA will fail with a network error.
- **CORS:** If your mobile WebView enforces CORS on plugin requests, ensure Vikunja has `cors.enable: true` (default in most installs).
- **401 Unauthorized / 403 Forbidden:** Verify the token hasn't expired and has the required permissions (e.g., **Full Access** or **Task Management** + **Projects: Read All**).
- **Permission blocked:** Re-open the Vikunja plugin's Permissions screen in the Pebble mobile app and confirm **Internet** (or **Local Network**) is enabled.

## Attribution & License

- `scripts/pack-plugin-pbw.py` is adapted from [`coredevices/pebble-apps`](https://github.com/coredevices/pebble-apps).
- This is an unofficial community integration and is not affiliated with or endorsed by Vikunja. "Vikunja" is a trademark of its respective owner.
- Licensed under the [MIT License](LICENSE).
