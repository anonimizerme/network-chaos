# Network Chaos

Simulate packet loss and delay during a WebRTC call, or test how your app behaves offline. Network Chaos applies your settings to the Chrome tab you choose.

## Installation

### Install from the Chrome Web Store

Open [Network Chaos in the Chrome Web Store](https://chromewebstore.google.com/detail/network-chaos/diigkhlaldjapoonaebdaflaodjcjifl), click **Add to Chrome**, then confirm with **Add extension**.

### Install from a release ZIP

1. Download `network-chaos-<version>-chrome.zip` from **Assets** on the [latest release](https://github.com/anonimizerme/network-chaos/releases/latest).
2. Extract the ZIP to a permanent folder. Chrome loads the extension from this folder, so keep it in place while the extension is installed.
3. Open `chrome://extensions` and turn on **Developer mode** in the upper-right corner.
4. Click **Load unpacked** and select the extracted folder that contains `manifest.json` at its top level. **Network Chaos** will appear in the extensions list.

### Build from source

With Node.js 22.13 or later in the 22.x series, or Node.js 24 or later, run these commands from the project root.

```sh
npm ci
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the generated `dist/` folder.

### Update an unpacked copy

Extract the new release ZIP into the same folder, replacing the old files. For a local build, run `npm run build` again. Then click **Reload** (⟳) on the Network Chaos card at `chrome://extensions`. If the popup detects an older background worker, you can click **Reload extension** in the popup instead. Reloading the extension ends its active emulation sessions. To resume testing, reopen Network Chaos on the test tab and click **Prepare tab** again.

## Usage

![Network Chaos demo. Anya prepares her tab, adds 400 ms of delay with no loss, raises packet loss to 100% and selects Normal to restore the video.](docs/network-chaos.gif)

### Test a call

1. **Before either participant starts the call**, open Network Chaos in the tab you want to test. For a [UDP-only test](#udp-only-calls), select **Use only UDP ICE candidates** now.
2. Click **Prepare tab** and wait for **Prepared** or **Prepared · UDP only**. The tab stays in **Normal**. WebRTC connections created before preparation may bypass loss and delay.
3. Start the call and choose **Loss & Delay**. Both sliders start at zero. Try **400 ms** of latency with **0%** packet loss, then increase packet loss while keeping the delay fixed.
4. Choose **Normal** to remove both effects. The tab stays prepared. Select **Loss & Delay** again to reuse your last settings on the same call.

Closing the popup or switching tabs leaves the test running in the original tab. Reloading the page or navigating to a new document resets the test. If Chrome disconnects the debugger, the popup shows the reason and offers **Prepare tab** again.

### Loss & Delay

| Control | Effect |
| --- | --- |
| **Packet loss** | Requests 0–100% loss for WebRTC packets. Leave it at 0% to test delay alone. |
| **Latency per direction** | Adds 0–2000 ms in 10 ms steps to both outgoing and incoming WebRTC UDP packets. HTTP requests in this tab can also slow down. |
| **Packet reordering** | Allows WebRTC packets to arrive out of order. |
| **Queue length** | Limits the packet queue. A full queue can cause additional drops. Leave it blank for **Auto** or enter `0` for no limit. |

With one participant in the prepared tab, **100 ms** of latency adds about **200 ms** to the round-trip time (RTT). On the [diagnostics page](./diagnostics/index.html), both peers share the tab, so the same setting adds about **400 ms**. The sliders leave bandwidth unrestricted.

### UDP-only calls

Select **Use only UDP ICE candidates** before preparing the tab to prevent TCP fallback during a test. The extension filters TCP candidates during negotiation and ICE restarts and removes TCP/TLS TURN URLs. If UDP becomes unusable, media can freeze or the call can disconnect. **Normal** keeps the UDP filter active. Reload the page to allow TCP again.

The filter applies to new peer connections created through the main document’s WebRTC constructor. Existing connections, embedded frames and apps that cached the original constructor before preparation can bypass it.

### Offline

After preparing the tab, choose **Offline** to block supported network requests and set `navigator.onLine` to `false`. Child frames and existing WebSocket or WebRTC connections may still exchange data. Choose **Normal** to restore connectivity.

### WebTransport

The **Packet loss** slider targets WebRTC. In local HTTP/3 echo tests on Chrome 147 and 156, existing and new WebTransport sessions exchanged datagrams and bidirectional stream data even at 100% packet loss. They also continued to work in **Offline** while a fresh HTTP request from the same page failed. The Chrome 147 test used the extension, and the Chrome 156 test used its Chrome DevTools Protocol commands directly.

[Chromium 159 changed how WebTransport handles offline emulation](https://github.com/chromium/chromium/commit/3feba4b13d1d81becddcb8912d1288d2db0eae64). In builds with this change, click **Prepare tab** before opening the session. Switching to **Offline** then closes that session and blocks new connections until you leave **Offline**.

## Development

Run `npm run dev` to reload the extension as you edit. Use `npm test` for unit tests, `npm run typecheck` for type checks, and `npm run zip` to create a ZIP in `.output/`.

To run the browser test, build the extension, run `npx playwright install chromium`, then run `npm run test:browser`. For manual testing, see the [diagnostics page](./diagnostics/index.html) and [test scenarios and results](./diagnostics/README.md).

To publish from GitHub, open [Actions → Release Chrome extension](https://github.com/anonimizerme/network-chaos/actions/workflows/release.yml), click **Run workflow**, select the branch, and confirm. After the checks and build pass, the workflow tags the selected commit with the version from `package.json` (for example, `v1.0.0`) and publishes the ZIP in GitHub Releases. Bump the package version before publishing the next release.

You can also trigger the same release by pushing a matching tag.
