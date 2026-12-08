// Runs in the page with real Chrome peer connections, both with and without the toolbar opt-in.
module.exports = async function checkUdpIce({ onlyUdp, tcpPort }) {
  const udpTurn = 'turn:127.0.0.1:9?transport=udp'
  const tcpTurn = 'turn:127.0.0.1:9?transport=tcp'
  const tlsTurn = 'turns:127.0.0.1:9'
  const config = { iceServers: [{ urls: [udpTurn, tcpTurn, tlsTurn], username: 'test', credential: 'test' }] }
  const offerer = new RTCPeerConnection(config)
  const answerer = new RTCPeerConnection()
  const tcp = 'candidate:701 1 TCP 1518280447 127.0.0.1 9 typ host tcptype passive'
  const udp = 'candidate:702 1 UDP 2122260223 127.0.0.1 9 typ host'
  function check(condition, message) {
    if (!condition) throw Error(`UDP-only=${onlyUdp}: ${message}`)
  }
  try {
    for (const [peer, servers] of [[offerer, config.iceServers], [answerer, [{ ...config.iceServers[0], urls: tcpTurn }]]]) {
      if (peer === answerer) peer.setConfiguration({ iceServers: servers })
      const urls = peer.getConfiguration().iceServers.flatMap(server => server.urls)
      check(urls.includes(tcpTurn) === !onlyUdp, 'TURN/TCP policy')
      check(urls.includes(tlsTurn) === (!onlyUdp && peer === offerer), 'TURN/TLS policy')
      check(urls.includes(udpTurn) === (peer === offerer), 'TURN/UDP policy')
      peer.setConfiguration({ iceServers: [] })
    }

    const seen = []
    offerer.onicecandidate = event => seen.push(event.candidate?.protocol ?? null)
    for (const raw of [tcp, udp, null]) {
      const candidate = raw && new RTCIceCandidate({ candidate: raw, sdpMid: '0' })
      offerer.dispatchEvent(new RTCPeerConnectionIceEvent('icecandidate', { candidate }))
    }
    check(JSON.stringify(seen) === JSON.stringify(onlyUdp ? ['udp', null] : ['tcp', 'udp', null]), 'local trickle events')

    offerer.createDataChannel('ice policy')
    for (const restart of [false, true]) {
      if (restart) offerer.restartIce()
      const offer = await offerer.createOffer()
      await offerer.setLocalDescription(offer)
      const mixed = new RTCSessionDescription({ type: 'offer', sdp: offer.sdp + `a=${tcp}\r\na=${udp}\r\n` })
      await answerer.setRemoteDescription(mixed)
      const remote = () => answerer.remoteDescription.sdp
      check(remote().includes('a=candidate:701 ') === !onlyUdp && remote().includes('a=candidate:702 '), 'remote SDP')
      const trickleTcp = tcp.replace('701', '703').replace(' 9 typ', ' 19 typ')
      const trickleUdp = udp.replace('702', '704').replace(' 9 typ', ' 21 typ')
      await answerer.addIceCandidate({ candidate: 'a=' + trickleTcp, sdpMid: '0' })
      await answerer.addIceCandidate(new RTCIceCandidate({ candidate: trickleUdp, sdpMid: '0' }))
      check(remote().includes('a=candidate:703 ') === !onlyUdp && remote().includes('a=candidate:704 '), 'remote trickle')
      await answerer.addIceCandidate(null)
      await answerer.setLocalDescription(await answerer.createAnswer())
      await offerer.setRemoteDescription(answerer.localDescription)
      if (onlyUdp) {
        for (const sdp of [offerer.localDescription.sdp, offerer.currentLocalDescription.sdp, (await offerer.createOffer()).sdp]) {
          check(!/^a=candidate:.*\sTCP\s/im.test(sdp), 'local SDP')
        }
      }
    }
    if (tcpPort) {
      offerer.restartIce()
      const offer = await offerer.createOffer()
      await offerer.setLocalDescription(offer)
      const passive = tcp.replace(' 9 typ', ` ${tcpPort} typ`)
      const noCandidates = offer.sdp.replace(/^a=candidate:[^\r\n]*\r?\n/gm, '')
      await answerer.setRemoteDescription({ type: 'offer', sdp: noCandidates + `a=${passive}\r\n` })
      await answerer.setLocalDescription(await answerer.createAnswer())
      check(answerer.remoteDescription.sdp.includes('a=candidate:701 ') === !onlyUdp, 'TCP-only offer')
      // Give ICE time to attempt the passive TCP route on the loopback listener.
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
  } finally {
    offerer.close()
    answerer.close()
  }
}
