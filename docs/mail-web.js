// Canal de mensagens no navegador do celular. Faz o mesmo que openMail em src/mail.js, com as ferramentas do navegador.
// Só entra na página fixa (scripts/build-page.js). O QR code traz o código e a chave: #123456789.chave
const mailWeb = (() => {
  const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']
  const MAX_TEXT = 128 * 1024
  const bytes = text => new TextEncoder().encode(text)
  const hex = raw => [...raw].map(b => b.toString(16).padStart(2, '0')).join('')
  const toText = raw => { let s = ''; for (const b of raw) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }
  const fromText = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

  async function hkdf (secret, salt, info, length) {
    const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: bytes(salt), info: bytes(info) }, key, length * 8))
  }
  const aes = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  async function secretRoom (secret) {
    const raw = await hkdf(bytes(secret), 'davi-remoto/sala/1', 'sala', 48)
    return { base: `dr${hex(raw.subarray(0, 16))}`, raw: raw.slice(16, 48), key: await aes(raw.slice(16, 48)) }
  }

  // No Node a marca de autenticação vem antes do texto. No navegador, depois.
  async function seal (key, topic, data) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytes(topic) }, key, bytes(JSON.stringify(data))))
    const raw = new Uint8Array(12 + out.length)
    raw.set(iv)
    raw.set(out.subarray(-16), 12)
    raw.set(out.subarray(0, -16), 28)
    return toText(raw)
  }
  async function unseal (key, topic, text) {
    try {
      const raw = fromText(text)
      const body = new Uint8Array(raw.length - 12)
      body.set(raw.subarray(28))
      body.set(raw.subarray(12, 28), raw.length - 28)
      return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: bytes(topic) }, key, body)))
    } catch { return null }
  }
  const parse = body => { try { return body.length <= MAX_TEXT * 2 ? JSON.parse(body.toString()) : null } catch { return null } }

  // A conversa em si. As contas do navegador são assíncronas, então cada sentido tem uma fila para não trocar a ordem.
  class Line {
    constructor ({ id, key, out, into, client, onMessage, onClose }) {
      Object.assign(this, { id, key, out, into, client, onMessage, onClose, open: true, sent: 0, got: 0, sending: Promise.resolve(), reading: Promise.resolve() })
    }

    put (t, d) {
      if (!this.open) return
      const n = ++this.sent
      this.sending = this.sending.then(async () => {
        this.client.publish(this.out, JSON.stringify({ i: this.id, m: await seal(this.key, this.out, { n, t, d }) }), { qos: 1 })
      }).catch(() => {})
    }

    send (text) { if (text.length <= MAX_TEXT) this.put('m', text) }
    close () { this.put('c'); this.gone() }
    gone () {
      if (!this.open) return
      this.open = false
      this.sending.then(() => this.client.end(false))
      this.onClose()
    }

    receive (sealed) {
      this.reading = this.reading.then(async () => {
        const msg = await unseal(this.key, this.into, sealed)
        if (!msg || !this.open || !(msg.n > this.got)) return
        if (msg.n !== this.got + 1) return this.gone()
        this.got = msg.n
        if (msg.t === 'm') this.onMessage(String(msg.d))
        else if (msg.t === 'p') this.put('q')
        else if (msg.t === 'c') this.gone()
      }).catch(() => {})
    }
  }

  // Procura a sala em todos os servidores e fica com o primeiro que responder. Devolve a conversa ou null.
  async function open (secret, { brokers = BROKERS, timeout = 9000, againMs = 1500, onMessage, onClose }) {
    const room = await secretRoom(secret)
    return new Promise(resolve => {
      let done = false
      const calls = brokers.map(url => {
        const id = hex(crypto.getRandomValues(new Uint8Array(16)))
        const topics = { host: `${room.base}/h`, me: `${room.base}/${id}` }
        const client = mqtt.connect(url, { protocolVersion: 4, clean: true, keepalive: 30, connectTimeout: 8000, reconnectPeriod: 0 })
        const call = { client, line: null, timer: null, dead: false }
        const ask = async () => client.publish(topics.host, JSON.stringify({ i: id, o: await seal(room.key, topics.host, { open: true }) }), { qos: 1 })
        client.on('connect', () => client.subscribe(topics.me, { qos: 1 }, error => {
          if (done || error) return
          ask()
          call.timer = setInterval(ask, againMs)
        }))
        client.on('message', async (_topic, body) => {
          const msg = parse(body)
          if (!msg) return
          if (call.line) return typeof msg.m === 'string' && call.line.receive(msg.m)
          const hello = typeof msg.h === 'string' && await unseal(room.key, topics.me, msg.h)
          if (!hello || done) return
          done = true
          const key = await aes(await hkdf(room.raw, `${id}.${hello.nonce}`, 'conversa', 32))
          call.line = new Line({ id, key, out: topics.host, into: topics.me, client, onMessage, onClose })
          finish(call)
        })
        client.on('error', () => {})
        client.on('close', () => {
          call.dead = true
          clearInterval(call.timer)
          call.line?.gone()
          if (!done && calls.every(c => c.dead)) finish(null)
        })
        return call
      })
      const limit = setTimeout(() => { if (!done) finish(null) }, timeout)
      function finish (won) {
        done = true
        clearTimeout(limit)
        for (const c of calls) { clearInterval(c.timer); if (c !== won) c.client.end(true) }
        resolve(won?.line || null)
      }
    })
  }

  // A mesma cara do canal que o programa oferece na janela dele.
  function asApp (home, brokers) {
    const lines = new Map()
    const closed = new Set()
    let tell = () => {}
    return {
      async open (id, { ticket } = {}) {
        const secret = ticket || home
        const options = { brokers, onMessage: text => tell({ id, type: 'message', text }), onClose: () => { lines.delete(id); tell({ id, type: 'close' }) } }
        const line = secret ? await open(secret, options).catch(() => null) : null
        if (!line || closed.has(id)) { line?.close(); return tell({ id, type: 'close' }) }
        lines.set(id, line)
        tell({ id, type: 'open' })
      },
      send: (id, text) => lines.get(id)?.send(text),
      close: id => { closed.add(id); lines.get(id)?.close() },
      on: fn => { tell = fn }
    }
  }
  return { open, asApp }
})()

if (typeof window !== 'undefined') window.daviMail = mailWeb.asApp(location.hash.match(/\.([\w-]{43})$/)?.[1], window.mailBrokers)
else module.exports = mailWeb
