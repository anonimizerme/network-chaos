// Runs in the prepared document's main world so the page uses the filtered constructor.
(() => {
  'use strict'
  const key = Symbol.for('network-chaos.udp-ice')
  if (window[key]) return true

  const OriginalPeer = window.RTCPeerConnection
  let enabled = true
  function nonUdp(candidate) {
    if (!enabled) return false
    const protocol = /^\s*(?:a=)?candidate:\S+\s+\d+\s+(\S+)/i.exec(candidate)?.[1]
    return protocol !== undefined && protocol.toLowerCase() !== 'udp'
  }

  function description(value) {
    if (!enabled || !value?.sdp) return value
    const sdp = value.sdp.replace(/^a=(candidate:[^\r\n]*)(?:\r?\n|$)/gim,
      (line, candidate) => nonUdp(candidate) ? '' : line)
    if (sdp === value.sdp) return value
    const filtered = { type: value.type, sdp }
    return value instanceof RTCSessionDescription ? new RTCSessionDescription(filtered) : filtered
  }

  function configuration(config) {
    if (!enabled || config?.iceServers == null) return config
    const iceServers = Array.from(config.iceServers).flatMap(server => {
      const source = server.urls ?? server.url
      if (source == null) return [server]
      const urls = (typeof source === 'string' ? [source] : Array.from(source)).map(url => String(url).trim())
      // A relay candidate can advertise UDP while its browser-to-TURN hop uses TCP.
      const udp = urls.filter(url => !/^turns?:/i.test(url) || /^turn:[^?]+(?:\?transport=udp)?$/i.test(url))
      return udp.length ? [{ ...server, urls: udp }] : []
    })
    return { ...config, iceServers }
  }

  class UdpPeer extends OriginalPeer {
    constructor(config, ...args) {
      super(configuration(config), ...args)
      this.addEventListener('icecandidate', event => {
        if (nonUdp(event.candidate?.candidate)) event.stopImmediatePropagation()
      }, true)
    }

    setConfiguration(config) { return super.setConfiguration(configuration(config)) }
    setRemoteDescription(sdp, ...args) { return super.setRemoteDescription(description(sdp), ...args) }

    addIceCandidate(candidate, ...args) {
      if (!nonUdp(candidate?.candidate)) return super.addIceCandidate(candidate, ...args)
      return Promise.resolve().then(() => { args[0]?.() })
    }

    get localDescription() { return description(super.localDescription) }
    get currentLocalDescription() { return description(super.currentLocalDescription) }
    get pendingLocalDescription() { return description(super.pendingLocalDescription) }
  }

  // Offers and answers can already contain candidates on an ICE restart or renegotiation.
  for (const method of ['createOffer', 'createAnswer']) {
    Object.defineProperty(UdpPeer.prototype, method, {
      configurable: true, writable: true,
      value: function (...args) {
        const callback = args[0]
        if (typeof callback === 'function') {
          args[0] = offer => callback(description(offer))
          return OriginalPeer.prototype[method].apply(this, args)
        }
        return OriginalPeer.prototype[method].apply(this, args).then(description)
      },
    })
  }

  const aliases = ['RTCPeerConnection', 'webkitRTCPeerConnection'].filter(name => window[name] === OriginalPeer)
  function restore() {
    enabled = false
    for (const name of aliases) {
      if (window[name] === UdpPeer) window[name] = OriginalPeer
    }
    window.removeEventListener('pagehide', restore)
    delete window[key]
  }
  window[key] = restore
  window.addEventListener('pagehide', restore, { once: true })
  for (const name of aliases) window[name] = UdpPeer
  return true
})()
