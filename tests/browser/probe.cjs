const assert = require('node:assert/strict')
const { readFile, mkdtemp, rm } = require('node:fs/promises')
const { createServer } = require('node:http')
const { createServer: createTcpServer } = require('node:net')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright')
const { WebSocketServer } = require('ws')
const checkUdpIce = require('./udp-ice.cjs')

const root = resolve(__dirname, '../..')
const diagnostics = join(root, 'diagnostics')
const extensionDir = join(root, 'dist')

async function waitForRtp(page) {
  await page.waitForFunction(() => {
    const deltas = document.querySelectorAll('[data-stat="deltaReceived"]')
    return deltas.length === 2 && [...deltas].every((cell) => Number(cell.textContent) > 0)
  }, null, { timeout: 15_000 })
}

async function readStats(page) {
  return page.evaluate(() => {
    const readRows = (selector) => [...document.querySelectorAll(selector)].map((row) => {
      return Object.fromEntries([...row.querySelectorAll('[data-stat]')].map((cell) => {
        const value = cell.textContent
        return [cell.dataset.stat, value === '—' ? null : isNaN(Number(value)) ? value : Number(value)]
      }))
    })
    return {
      navigatorOnline: navigator.onLine,
      rtp: readRows('[data-flow]'),
      peers: readRows('[data-peer]'),
      rtcLifecycle: window.rtcLifecycle,
      websocket: {
        status: document.querySelector('#websocket-status').textContent,
        sent: Number(document.querySelector('#websocket-sent').textContent),
        received: Number(document.querySelector('#websocket-received').textContent),
      },
    }
  })
}

async function observe(page, label, duration = 3000) {
  await wait(1600)
  const start = await readStats(page)
  await wait(duration)
  const end = await readStats(page)
  assert.deepEqual(end.rtcLifecycle, start.rtcLifecycle, `${label} replaced the diagnostic peers`)
  const result = {
    label,
    duration,
    navigatorOnline: end.navigatorOnline,
    peers: end.peers,
    rtp: end.rtp.map((row, index) => {
      const deltas = Object.fromEntries(['packetsSent', 'packetsReceived', 'packetsLost', 'bytesSent', 'bytesReceived'].map((metric) => {
        const before = start.rtp[index][metric]
        const after = row[metric]
        return [metric, before === null || after === null ? null : after - before]
      }))
      return { deltas, lastSample: row }
    }),
    websocket: {
      status: end.websocket.status,
      sent: end.websocket.sent - start.websocket.sent,
      received: end.websocket.received - start.websocket.received,
    },
  }
  console.log(JSON.stringify(result))
  return result
}

async function fetchProbe(page) {
  return page.evaluate(async () => {
    try {
      const response = await fetch('/ping', { cache: 'no-store', signal: AbortSignal.timeout(2000) })
      return { status: response.status, body: await response.text() }
    } catch (error) {
      return { error: error.message }
    }
  })
}

async function runInPopup(cdp, targetId, expression) {
  // Playwright exposes browser tabs only. The action popup has its own CDP target.
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false })
  let onResponse
  let timeout
  try {
    const result = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Timed out waiting for the popup')), 7000)
      onResponse = (event) => {
        if (event.sessionId !== sessionId) return
        const response = JSON.parse(event.message)
        if (response.id !== 1) return
        const error = response.error?.message ?? response.result.exceptionDetails?.exception?.description
        if (error) reject(new Error(error))
        else resolve(response.result)
      }
      cdp.on('Target.receivedMessageFromTarget', onResponse)
    })
    await Promise.all([
      result,
      cdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true } }),
      }),
    ])
  } finally {
    clearTimeout(timeout)
    cdp.off('Target.receivedMessageFromTarget', onResponse)
    await cdp.send('Target.closeTarget', { targetId })
  }
}

async function usePopup({ tabId, action, mode, attached, packetLoss, latency, checkControls, udpOnly }) {
  const get = (id) => document.getElementById(id)
  const visible = (id) => get(id).getClientRects().length > 0
  function layout() {
    const elements = document.querySelectorAll(
      'body, header, #mode-picker, #mode-picker label, #packet-options label, .adjustment > *, #reordering, #queue-length',
    )
    const bounds = Array.from(elements, (element) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      return [x, y, width, height].join(',')
    })
    return [innerWidth, innerHeight, ...bounds].join('|')
  }
  let initialLayout
  async function readState() {
    const response = await chrome.runtime.sendMessage({ type: 'get-state', tabId })
    if (!response.ok) throw Error(response.error)
    return response.state
  }
  async function until(condition, description) {
    const deadline = performance.now() + 2500
    while (!await condition()) {
      if (initialLayout && layout() !== initialLayout) throw Error(`Popup layout shifted while waiting for ${description}`)
      if (performance.now() > deadline) throw Error(`Popup did not reach ${description}; debugger=${get('connection')?.textContent}`)
      await new Promise((ready) => setTimeout(ready, 20))
    }
  }
  await until(() => get('mode-picker')?.disabled === false, 'ready')
  const width = document.body.getBoundingClientRect().width
  if (width !== 376) throw Error(`Expected a 376px action popup, got ${width}px`)
  const prepare = get('prepare-webrtc')
  if (action === 'prepare') {
    if (!prepare?.getClientRects().length || prepare.disabled) throw Error('Prepare WebRTC is unavailable in unprepared Normal')
    if (get('udp-only').checked) throw Error('UDP-only should default to off')
    if (udpOnly) get('udp-only').click()
    prepare.click()
  } else if (action) {
    if (!visible('normal-info')) throw Error('Normal must be explained before choosing a mode on a prepared tab')
    const radio = get(`mode-${mode}`)
    if (radio.matches(':disabled')) throw Error(`${mode} is disabled after Prepare`)
    radio.click()
    if (action === 'set-latency') {
      const slider = get('latency')
      slider.value = String(latency)
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      if (get('latency-value').value !== `${latency} ms`) throw Error('Latency readout did not update immediately')
      slider.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (action === 'set-loss') {
      const loss = get('loss')
      if (checkControls) {
        if (document.documentElement.scrollWidth > window.innerWidth) throw Error('Popup content overflows horizontally')
        initialLayout = layout()
        for (const id of ['reordering-hint', 'queue-hint']) {
          const button = document.querySelector(`button[aria-describedby="${id}"]`)
          button.focus()
          if (!visible(id) || layout() !== initialLayout) throw Error(`Opening ${id} must show its description without shifting controls`)
          button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
          if (visible(id) || layout() !== initialLayout) throw Error(`Escape must dismiss ${id} without shifting controls`)
        }
        const reorder = get('reordering')
        const queue = get('queue-length')
        if (!visible('reordering') || !visible('queue-length') || queue.matches(':disabled') || reorder.checked) {
          throw Error('Queue length must be editable with reordering off')
        }
        reorder.click()
        await until(async () => {
          const { options } = await readState()
          return options.packetReordering && options.packetQueueLength === undefined
        }, 'reordering with the default queue')
        reorder.click()
        queue.value = '32'
        queue.dispatchEvent(new Event('input', { bubbles: true }))
        queue.dispatchEvent(new Event('change', { bubbles: true }))
        await until(async () => {
          const { options } = await readState()
          return !options.packetReordering && options.packetQueueLength === 32
        }, 'queue length with reordering off')
      }
      for (const value of checkControls ? [0, 9, 10, 99, 100, packetLoss] : [packetLoss]) {
        loss.value = String(value)
        loss.dispatchEvent(new Event('input', { bubbles: true }))
        if (get('loss-value').value !== `${value}%`) throw Error(`Loss readout did not update immediately to ${value}%`)
        if (checkControls) {
          if (/Applying|Current mode/i.test(document.body.innerText)) throw Error('Redundant mode status is visible')
          if (layout() !== initialLayout) throw Error(`Popup layout shifted at ${value}%`)
          if (value === 0 || value === 9 || value === 10) {
            await until(async () => {
              const { mode, options } = await readState()
              return mode === 'packet-loss' && options.packetLoss === value && options.packetQueueLength === 32
                && options.packetReordering === get('reordering').checked
            }, `confirmed Packet Loss ${value}%`)
            await new Promise((ready) => setTimeout(ready, 80))
            if (layout() !== initialLayout) throw Error(`Popup layout shifted while holding ${value}%`)
            if (value === 0) get('reordering').click()
          }
        }
      }
      loss.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }
  await until(async () => {
    if (!get('error').hidden) throw Error(get('error').textContent)
    const state = await readState()
    const connection = attached ? (state.udpOnly ? 'Prepared · UDP only' : 'Prepared') : 'Not prepared'
    return state.attached === attached && state.mode === mode
      && (action !== 'prepare' || Boolean(state.udpOnly) === udpOnly)
      && (mode !== 'packet-loss' || (state.options.packetLoss === packetLoss && state.options.latency === latency))
      && (!checkControls || (state.options.packetReordering && state.options.packetQueueLength === 32))
      && get(`mode-${mode}`).checked && get('connection').textContent === connection
  }, `${mode}/attached=${attached}`)
  if (checkControls && layout() !== initialLayout) throw Error('Popup layout shifted after committing the settings')
  if (checkControls && (!get('reordering').checked || get('queue-length').value !== '32')) {
    throw Error('The popup lost the selected packet options')
  }
  if (Boolean(prepare.getClientRects().length) !== !attached) throw Error('Wrong Prepare button visibility')
  if (attached && !visible('normal-info')) throw Error(`Normal guidance is missing in ${mode}`)
  if (visible('loss') !== (mode === 'packet-loss') || visible('latency') !== (mode === 'packet-loss')) {
    throw Error('Both sliders must be visible only in Loss & Delay')
  }
  for (const name of ['packet-loss', 'offline']) {
    if (get(`mode-${name}`).matches(':disabled') !== !attached) throw Error(`Wrong ${name} availability`)
  }
  if (mode === 'packet-loss' && get('loss').value !== String(packetLoss)) {
    throw Error('Wrong packet loss slider value')
  }
  if (mode === 'packet-loss' && (get('latency').value !== String(latency) || get('latency-value').value !== `${latency} ms`)) {
    throw Error('Wrong latency slider value')
  }
}

async function main() {
  const [html, script, manifest] = await Promise.all([
    readFile(join(diagnostics, 'index.html')),
    readFile(join(diagnostics, 'diagnostics.js')),
    readFile(join(extensionDir, 'manifest.json'), 'utf8').then(JSON.parse),
  ])
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    switch (new URL(request.url, 'http://localhost').pathname) {
      case '/':
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end(html)
        break
      case '/diagnostics.js':
        response.setHeader('Content-Type', 'application/javascript; charset=utf-8')
        response.end(script)
        break
      case '/ping':
        response.end('network-chaos-ping')
        break
      case '/child':
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end('<!doctype html><title>Child frame</title>')
        break
      default:
        response.writeHead(404).end()
    }
  })
  const echo = new WebSocketServer({ server })
  let wsConnects = 0
  echo.on('connection', (socket) => {
    wsConnects += 1
    socket.on('message', (data, binary) => socket.send(data, { binary }))
  })
  const profile = await mkdtemp(join(tmpdir(), 'network-chaos-browser-'))
  let context
  try {
    await new Promise((ready, reject) => server.listen(0, '127.0.0.1', ready).once('error', reject))
    const { port } = server.address()
    const url = `http://127.0.0.1:${port}/`
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    })
    await context.addInitScript(() => {
      window.rtcLifecycle = { created: 0, closed: 0, documentId: Math.random() }
      const NativePeer = window.RTCPeerConnection
      if (!NativePeer) return
      window.RTCPeerConnection = class extends NativePeer {
        constructor(...args) {
          super(...args)
          window.rtcLifecycle.created++
        }
        close() {
          window.rtcLifecycle.closed++
          super.close()
        }
      }
    })
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 10_000 })
    const { protocol, host } = new URL(worker.url())
    assert.equal(protocol, 'chrome-extension:')
    const popupUrl = `${protocol}//${host}/${manifest.action.default_popup}`
    const filePage = await context.newPage()
    await filePage.goto(pathToFileURL(join(diagnostics, 'index.html')).href)
    assert.ok((await readStats(filePage)).rtp.every((row) => row.packetsReceived === null && row.packetsLost === null))
    await filePage.locator('#start').click()
    await waitForRtp(filePage)
    assert.equal((await readStats(filePage)).rtcLifecycle.created, 2)
    await filePage.locator('#stop').click()
    assert.equal((await readStats(filePage)).rtcLifecycle.closed, 2)
    await filePage.close()

    const otherPage = await context.newPage()
    await otherPage.goto(`${url}?unconditioned`)
    await otherPage.locator('#start').click()
    await waitForRtp(otherPage)
    const page = await context.newPage()
    await page.goto(url)
    await page.bringToFront()
    const cdp = await context.newCDPSession(page)
    const browserCdp = await context.browser().newBrowserCDPSession()
    const { targetInfos: browserTabs } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] })
    const tabTarget = browserTabs.find(target => target.url === url)
    assert.ok(tabTarget, 'Could not find the test tab for the extension toolbar action')
    const tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      return tab?.id
    })
    assert.ok(tabId, 'Could not resolve the focused tab')
    console.log(`Chrome ${await page.evaluate(() => navigator.userAgent)}; extension ${host}`)

    const popups = new Set()
    async function popupState({ action, mode = 'normal', attached, packetLoss, latency = 0, checkControls, udpOnly = false }) {
      await page.bringToFront()
      // Trigger the toolbar action so Chrome grants activeTab just as it does for a user click.
      await browserCdp.send('Extensions.triggerAction', { id: host, targetId: tabTarget.targetId })
      let popup
      const deadline = Date.now() + 5000
      while (!popup && Date.now() < deadline) {
        const { targetInfos } = await cdp.send('Target.getTargets')
        popup = targetInfos.find((target) => target.url === popupUrl && !popups.has(target.targetId))
        if (!popup) await wait(25)
      }
      assert.ok(popup, 'Chrome did not expose the action popup')
      assert.ok(!popups.has(popup.targetId), 'Expected a newly reopened action popup')
      popups.add(popup.targetId)
      await runInPopup(cdp, popup.targetId, `(${usePopup})(${JSON.stringify({ tabId, action, mode, attached, packetLoss, latency, checkControls, udpOnly })})`)
      const badge = await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId)
      const packetBadge = latency && !packetLoss ? 'DLY' : `${packetLoss}%`
      assert.equal(badge, mode === 'packet-loss' ? packetBadge : mode === 'offline' ? 'OFF' : '')
      const hasExtensionSession = await worker.evaluate((tabId) =>
        chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree').then(() => true, () => false), tabId)
      assert.equal(hasExtensionSession, attached, 'Unexpected extension CDP session')
    }
    const setMode = (mode, packetLoss) => popupState({ action: packetLoss === undefined ? 'select' : 'set-loss', mode, packetLoss, attached: true })
    const prepare = (udpOnly = false) => popupState({ action: 'prepare', attached: true, udpOnly })

    await popupState({ attached: false })
    await page.locator('#start').click()
    await waitForRtp(page)
    const cold = await readStats(page)
    await observe(page, 'cold: baseline')
    await prepare(true)
    await popupState({ attached: true })
    await setMode('packet-loss', 100)
    await observe(page, 'cold: Packet Loss 100% after RTP started')
    assert.deepEqual((await readStats(page)).rtcLifecycle, cold.rtcLifecycle)
    await setMode('packet-loss', 0)
    await setMode('normal')
    await page.locator('#stop').click()
    for (const [testPage, onlyUdp] of [[page, true], [otherPage, false]]) {
      let attempts = 0
      const sink = createTcpServer(socket => { attempts++; socket.destroy() })
      try {
        await new Promise((ready, reject) => sink.listen(0, '127.0.0.1', ready).once('error', reject))
        await testPage.evaluate(checkUdpIce, { onlyUdp, tcpPort: sink.address().port })
        assert.equal(attempts > 0, !onlyUdp, `Unexpected TCP connection attempts with UDP-only=${onlyUdp}`)
        console.log(JSON.stringify({ onlyUdp, iceTcpConnectionAttempts: attempts }))
      } finally {
        await new Promise(closed => sink.close(closed))
      }
    }
    const beforePreparedCall = (await readStats(page)).rtcLifecycle

    await popupState({ attached: true })
    await page.evaluate(() => {
      history.pushState(null, '', '?spa')
      location.hash = 'same-document'
    })
    await page.evaluate(async () => {
      const iframe = document.createElement('iframe')
      const load = (path) => new Promise((resolve) => {
        iframe.onload = resolve
        iframe.src = path
      })
      const first = load('/child?initial')
      document.body.append(iframe)
      await first
      await load('/child?navigated')
    })
    await popupState({ attached: true })
    await page.locator('#start').click()
    await waitForRtp(page)
    const prepared = await readStats(page)
    assert.deepEqual(prepared.rtcLifecycle, { ...beforePreparedCall, created: beforePreparedCall.created + 2 })
    assert.ok(prepared.peers.every(peer => peer.protocol === 'udp'), 'UDP-only call selected a different transport')
    await page.locator('#websocket-url').fill(`ws://127.0.0.1:${port}/echo`)
    await page.locator('#websocket-start').click()
    await page.waitForFunction(() => Number(document.querySelector('#websocket-received').textContent) > 0)
    assert.deepEqual(await fetchProbe(page), { status: 200, body: 'network-chaos-ping' })
    function assertRtp(measurement, receiving) {
      assert.ok(measurement.rtp.every(({ deltas }) => receiving
        ? deltas.packetsReceived > 0 && deltas.bytesReceived > 0
        : deltas.packetsSent > 0 && deltas.packetsReceived === 0 && deltas.bytesReceived === 0), measurement.label)
    }
    assertRtp(await observe(page, 'prepared: Normal before call'), true)
    const delayed = { mode: 'packet-loss', attached: true, packetLoss: 0, latency: 100 }
    await popupState({ action: 'set-latency', ...delayed })
    await popupState(delayed)
    // Both peers are in the prepared tab, so each round trip crosses the delay four times.
    await page.waitForFunction(() => [...document.querySelectorAll('[data-stat="rtt"]')]
      .every(cell => Number(cell.textContent) >= 350), null, { timeout: 12_000 })
    assertRtp(await observe(page, 'same call: 100 ms delay without loss'), true)
    const otherRtt = (await readStats(otherPage)).peers.map(peer => peer.rtt)
    console.log(JSON.stringify({ otherRtt }))
    assert.ok(otherRtt.every(rtt => rtt !== null && rtt < 100), 'Latency affected the other tab')
    await popupState({ action: 'set-loss', ...delayed, packetLoss: 25 })
    const mixed = await observe(page, 'same call: 100 ms delay and 25% loss')
    assertRtp(mixed, true)
    assert.ok(mixed.rtp.every(({ deltas }) => deltas.packetsLost > 0))
    await popupState({ action: 'set-latency', ...delayed, latency: 0, packetLoss: 25 })
    for (const loss of [25, 75, 100]) {
      await setMode('packet-loss', loss)
      const measurement = await observe(page, `prepared: Packet Loss ${loss}%`)
      assert.equal(measurement.navigatorOnline, true)
      if (loss === 100) assertRtp(measurement, false)
    }
    await setMode('normal')
    assertRtp(await observe(page, 'same call: Normal keeps the session attached'), true)
    await popupState({ action: 'select', mode: 'packet-loss', packetLoss: 100, attached: true })
    assertRtp(await observe(page, 'same call: Packet Loss 100% after Normal'), false)
    await setMode('packet-loss', 0)
    assertRtp(await observe(page, 'same call: RTP resumes at 0%'), true)

    const unrelatedBefore = await readStats(otherPage)
    await setMode('offline')
    const offlineHttp = await fetchProbe(page)
    const otherHttp = await fetchProbe(otherPage)
    console.log(JSON.stringify({ offlineHttp, otherHttp }))
    assert.ok(offlineHttp.error, 'Offline allowed a fresh HTTP request')
    assert.equal(otherHttp.status, 200)
    const offline = await observe(page, 'prepared: Offline', 8000)
    assert.equal(offline.navigatorOnline, false)
    assertRtp(offline, false)
    const unrelatedAfter = await readStats(otherPage)
    console.log(JSON.stringify({ unrelatedNavigator: unrelatedAfter.navigatorOnline, unrelatedRtpDelta: unrelatedAfter.rtp.map((row, index) => row.packetsReceived - unrelatedBefore.rtp[index].packetsReceived) }))
    assert.ok(unrelatedAfter.rtp.every((row, index) => row.packetsReceived > unrelatedBefore.rtp[index].packetsReceived))
    await setMode('normal')
    const normal = await observe(page, 'prepared: back to Normal', 5000)
    assert.equal(normal.navigatorOnline, true)
    assertRtp(normal, true)
    assert.deepEqual(await fetchProbe(page), { status: 200, body: 'network-chaos-ping' })
    assert.deepEqual((await readStats(page)).rtcLifecycle, prepared.rtcLifecycle)
    assert.equal(wsConnects, 1)

    await setMode('packet-loss', 75)
    assert.equal((await page.reload({ timeout: 10_000 })).status(), 200)
    assert.notEqual((await readStats(page)).rtcLifecycle.documentId, prepared.rtcLifecycle.documentId)
    await popupState({ attached: false })
    await page.evaluate(checkUdpIce, { onlyUdp: false })
    await prepare()

    await setMode('offline')
    assert.ok((await fetchProbe(page)).error, 'Expected the re-prepared tab to go Offline')
    await Promise.all([
      page.waitForEvent('request', {
        predicate: (request) => request.isNavigationRequest() && request.url() === new URL('/child?offline', url).href,
        timeout: 5000,
      }),
      page.evaluate(() => {
        const iframe = document.createElement('iframe')
        iframe.id = 'offline-child'
        iframe.addEventListener('load', () => { iframe.dataset.loaded = 'true' }, { once: true })
        iframe.src = '/child?offline'
        document.body.append(iframe)
      }),
    ])
    await page.locator('#offline-child[data-loaded="true"]').waitFor({ state: 'attached', timeout: 5000 })
    await popupState({ mode: 'offline', attached: true })
    assert.equal(await page.evaluate(() => navigator.onLine), false)
    assert.ok((await fetchProbe(page)).error, 'Child navigation lifted Offline for the parent')

    const offlineReload = await page.reload({ timeout: 10_000 })
    assert.equal(offlineReload.status(), 200)
    console.log(JSON.stringify({ offlineChildCompleted: true, offlineReload: offlineReload.status() }))
    await popupState({ attached: false })
    assert.equal(await page.evaluate(() => navigator.onLine), true)
    await prepare()
    await popupState({ attached: true })
    assert.deepEqual(await fetchProbe(page), { status: 200, body: 'network-chaos-ping' })
    await popupState({ action: 'select', mode: 'packet-loss', packetLoss: 0, attached: true })
    await popupState({ action: 'set-loss', mode: 'packet-loss', attached: true, packetLoss: 37, checkControls: true })
    await popupState({ action: 'set-latency', mode: 'packet-loss', attached: true, packetLoss: 37, latency: 2000 })
  } finally {
    await context?.close()
    for (const socket of echo.clients) socket.terminate()
    await new Promise((closed) => echo.close(closed))
    server.close()
    await rm(profile, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
