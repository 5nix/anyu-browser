<img src="design/logo/anyu-icon.svg" alt="Anyu" width="64">

[中文](README.md)

# Anyu

[![LINUX DO](https://img.shields.io/badge/LINUX_DO-Community-1b6ef3?style=flat-square)](https://linux.do/)

Anyu is a desktop browser in which every web page request must go through a bundled proxy core, with no direct connection under any failure; the app itself connects directly from your computer only in the three cases listed under [Direct connections](#direct-connections). Unlike a normal browser pointed at a proxy, browsing stays closed until Anyu verifies that the exit country in use right now matches your configuration, and it presents a consistent time zone, language, and optional location matching that exit to websites.

## Download and install

Download builds from the repository's [Releases page](https://github.com/5nix/anyu-browser/releases).

The builds are not code-signed yet, so both macOS and Windows block the first launch.

### macOS

- **Apple silicon**: `Anyu-<version>-mac-arm64.dmg` (or `Anyu-<version>-mac-arm64.zip`)
- **Intel Mac**: `Anyu-<version>-mac-x64.dmg` (or `Anyu-<version>-mac-x64.zip`)

To install and open:

1. Open the `.dmg` and drag `Anyu` to Applications (or extract the `.zip` and move `Anyu.app` to `/Applications`).
2. Because the app is not notarised, opening it the first time is blocked; dismiss the prompt, open **System Settings → Privacy & Security**, and click **Open Anyway**.
3. Alternatively, clear the quarantine attribute in Terminal before opening:

```bash
xattr -dr com.apple.quarantine /Applications/Anyu.app
```

### Windows (x64)

- **Installer**: `Anyu-<version>-win-x64.exe`
- **Portable archive**: `Anyu-<version>-win-x64.zip` (extract and run `Anyu.exe`)

When SmartScreen shows **"Windows protected your PC"**, click **More info** → **Run anyway**.

## First run

On first launch, Anyu opens the setup guide in this order:

1. **Welcome**: Choose the interface language (`中文` / `English`) and click **Get started**.
2. **Connect**: Choose how to connect:
   - **A subscription link or node configuration**: Enter a Clash subscription URL and click **Get nodes** (this fetch visits the URL once directly from this computer, not through a proxy), choose a local Clash YAML file, or paste Clash configuration text.
   - **Proxy software already running on this computer**: Choose `SOCKS5` or `HTTP`, enter the loopback address (such as `127.0.0.1`) and port (commonly `7890` or `10808`), plus optional username and password.
3. **Node and exit country**: If using a subscription or configuration, select a node (you can click **Test speed**), choose the expected **Exit country or region**, and click **Check exit**.
4. **Check exit**: Anyu checks the proxy core, node or local port, and the current exit country. Browsing opens only after the exit matches and shows **Internet allowed**; otherwise it stays closed so you can switch nodes or change the configured country.
5. **Identity**: Based on the verified exit country, Anyu proposes a matching **Time zone**, **Languages for websites** (without changing Anyu's own interface language), and **Location** (deny location requests, or report near the measured city centre within about 5 km). Accept them, click **Adjust**, or keep your current values.
   Without configured coordinates, location requests are denied. After configuring coordinates and restarting, sites must still receive in-app permission and can only receive those coordinates.

6. **Personalise**: Choose appearance (follow system, light, or dark), tab position (top or side), search engine (DuckDuckGo, Google, Bing, or a custom HTTPS template), and optionally import HTML bookmarks, then click **Start browsing** (Anyu restarts automatically if time zone, language, or location changed).

You can run the setup guide again at any time from **Settings → Status and checks → Start setup guide** without losing your settings or nodes.

## Connection modes

You can switch between the three connection modes in **Settings → Proxy → Connection**. Exit checks and the gate apply in all three modes:

| Mode (Settings label) | Traffic path | When to choose it |
| --- | --- | --- |
| Built-in proxy (`system`) | Built-in core dials the selected node following the system network route | When importing a Clash subscription or YAML directly, or alongside host TUN software that does not rewrite destinations (such as Loon) |
| Built-in proxy (bypassing virtual adapters) (`independent`, Windows only) | Built-in core binds outbound sockets to the OS-selected physical uplink adapter, bypassing host TUN | On Windows when another proxy client's TUN with destination-overriding TLS sniffing (such as FlClash) breaks Reality or similar nodes with “Built-in proxy”; stays closed if no usable uplink is found and never falls back to the system route |
| Proxy software on this computer (`external`) | Built-in core forwards all traffic to an HTTP/SOCKS5 port on this computer (`127.0.0.1` / `localhost` / `::1`) | When you want your own local proxy software to manage nodes and protocols |

An honest caveat for **Proxy software on this computer** (`external`): Anyu hands traffic to your own proxy software, so routing rules in that software decide where traffic actually goes. Anyu cannot inspect those rules; it verifies the exit via its built-in trace endpoint and up to 10 HTTPS URLs you add to the **Monitor URL list**, closing if any fails or mismatches, but domains routed directly outside that list are not visible to Anyu.

## Direct connections

Web page requests have no exceptions. The Anyu app itself bypasses the proxy and connects directly from this computer in only these three cases, where the other end can see your real IP address:

- **Update check**: while browsing is closed (including after a core failure or a pause), the update check goes directly to the GitHub Releases API. The automatic check at startup is on by default and can be turned off under **Settings → About**; a manual check behaves the same way.
- **Update download**: only when no proxy is configured at all and you click download, the release files are fetched directly from GitHub and its download hosts. A configured proxy that is merely closed never falls back to a direct download.
- **Subscription fetch**: when the update route is direct (the default when adding a subscription, and always in the setup guide), adding or updating a subscription visits its URL directly.

## Known limitations

- **Early version**: Anyu is still at 0.x; expect rough edges. Installers are unsigned. Unsigned macOS builds cannot use platform biometric or keychain passkeys.
- **Partial fingerprint consistency**:
  - Fonts and WebGL/GPU information still reflect the real machine.
  - Screen colour depth is fixed at 24; screen dimensions, hardware concurrency, and device memory reflect the real machine.
  - The Local Font Access API (`queryLocalFonts`) is denied, but websites can still detect installed fonts—including newly installed fonts—by measuring rendered text or checking `document.fonts`.
  - `window.chrome` only includes what Electron ships and differs from Google Chrome.
  - Under an extreme startup race, a `SharedWorker` can execute initial code before debugger overrides attach.
- **Host TUN sniffing and Reality nodes**: With “Built-in proxy” alongside host TUN clients that enable TLS sniffing with `override-destination` (such as FlClash), Reality node handshakes can fail unless you switch to “Built-in proxy (bypassing virtual adapters)” on Windows or add the node IP to `sniffer.skip-dst-address` in the host client.
- **Subscriptions and exit check**: Subscriptions only parse Clash YAML `proxies:` lists (share links and `proxy-providers` are not supported). Exit checks depend on reaching the built-in trace endpoint (and configured monitor URLs); if unreachable, browsing stays closed. If a node uses a hostname instead of an IP, the core resolves it via `1.1.1.1` / `https://1.1.1.1/dns-query` before connecting.
- **Website notifications** can be changed under Settings → Privacy and site data → Website notifications without a restart. New profiles allow sites to ask by default. Existing choices are preserved. Authorized pages can send notifications while open in the background. Notifications use the Anyu icon and show the domain, title and message by default. Turn off previews to keep message text off the lock screen. The app badge signals background notifications and clears when you return to the relevant tabs. System permissions and desktop support vary. Only the page `Notification` API is supported. Sites relying on service worker notifications or offline push may not deliver alerts.
- **Sessions and profiles**: All tabs share one browser session (per-tab container isolation is not implemented yet). Cookies are encrypted with the OS keychain or DPAPI, so copying a profile folder across different operating systems may not keep signed-in sessions. Account sync is not supported. Changing time zone, language, geolocation, or platform requires restarting Anyu.

## Build from source and contribute

Requires Node 24:

```bash
npm ci
node scripts/fetch-core.mjs
npm start
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for building and contributing, and [Architecture](docs/ARCHITECTURE.md) for the design.

## Community

This project recognizes and links to the [LINUX DO](https://linux.do/) community. Feedback and suggestions are welcome there.

## License

Anyu's own code is licensed under [MPL-2.0](LICENSE). The packages bundle an unmodified [mihomo](https://github.com/MetaCubeX/mihomo/tree/v1.19.35) v1.19.35 (GPL-3.0), run as a separate program; its licence text and source location ship in `proxy-core/LICENSE` and `proxy-core/NOTICE`.
