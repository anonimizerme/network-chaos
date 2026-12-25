# Network Chaos privacy policy

Network Chaos simulates network conditions in a Chrome tab you choose. Clicking **Prepare tab** connects the extension to that tab through Chrome’s debugger. The extension uses Chrome’s navigation events to detect when the test page changes and reset the network settings.

During a test, Network Chaos keeps the selected mode, packet loss percentage, latency, packet reordering setting, queue length, and temporary tab and document identifiers in Chrome’s session storage. If you select UDP-only ICE, the extension uses the scripting and activeTab permissions to filter ICE candidates and TURN server settings locally in the selected document. It stores the document identifier to restore that option after a background worker restart. Closing the tab clears its test settings. Restarting Chrome clears session storage.

The extension does not record call audio or video, page content, browsing history, or the contents of network requests. It has no analytics and sends no test data to the developer or third parties.

Network Chaos uses information from Chrome APIs only to run the network test you request. This use complies with the Chrome Web Store User Data Policy, including its [Limited Use requirements](https://developer.chrome.com/docs/webstore/program-policies/limited-use).
