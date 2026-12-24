// A criptografia de ponta a ponta no navegador. Faz o mesmo que src/mail.js e src/road.js, com as ferramentas dele.
// Numa página sem https o navegador não oferece essas ferramentas, e aí entra soft-crypto.js no lugar.
const seals = (() => {
  const subtle = globalThis.crypto.subtle || globalThis.softCrypto
  const bytes = text => new TextEncoder().encode(text)
  const text = raw => new TextDecoder().decode(raw)
  const hex = raw => [...raw].map(b => b.toString(16).padStart(2, '0')).join('')
  const random = size => crypto.getRandomValues(new Uint8Array(size))
  const toText = raw => { let s = ''; for (const b of raw) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }
  const fromText = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const join = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let at = 0
    for (const p of parts) { out.set(p, at); at += p.length }
    return out
  }

  async function hkdf (secret, salt, info, length) {
    const key = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
    return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: bytes(salt), info: bytes(info) }, key, length * 8))
  }
  const aes = raw => subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const lock = async (key, topic, iv, body) => new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytes(topic) }, key, body))
  const unlock = async (key, topic, iv, body) => new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: bytes(topic) }, key, body))

  // Uma sala: o nome dela e a chave que cifra o começo da conversa.
  const roomFrom = async (base, raw) => ({ base, raw, key: await aes(raw) })
  async function secretRoom (secret) {
    const raw = await hkdf(bytes(secret), 'davi-remoto/sala/1', 'sala', 48)
    return roomFrom(`dr${hex(raw.subarray(0, 16))}`, raw.slice(16, 48))
  }

  // No Node a marca de autenticação vem antes do texto. No navegador, depois.
  async function seal (key, topic, data) {
    const iv = random(12)
    const out = await lock(key, topic, iv, bytes(JSON.stringify(data)))
    return toText(join(iv, out.subarray(-16), out.subarray(0, -16)))
  }
  async function unseal (key, topic, sealed) {
    try {
      const raw = fromText(sealed)
      return JSON.parse(text(await unlock(key, topic, raw.subarray(0, 12), join(raw.subarray(28), raw.subarray(12, 28)))))
    } catch { return null }
  }

  // Chaves que só valem para uma conversa e nunca passam pelo servidor.
  const CURVE = { name: 'ECDH', namedCurve: 'P-256' }
  async function newKeys () {
    const mine = await subtle.generateKey(CURVE, false, ['deriveBits'])
    return {
      pub: toText(new Uint8Array(await subtle.exportKey('raw', mine.publicKey))),
      async shared (theirs) {
        const key = await subtle.importKey('raw', fromText(theirs), CURVE, false, [])
        return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: key }, mine.privateKey, 256))
      }
    }
  }
  // Devolve null se a resposta não prestar. bind só é igual nos dois lados desta conversa, e é o que a conta assina.
  async function talk (room, keys, id, hello) {
    if (typeof hello?.pub !== 'string') return null
    const raw = await hkdf(join(room.raw, await keys.shared(hello.pub)), `${id}.${hello.nonce}`, 'conversa/2', 32)
    return { key: await aes(raw), bind: toText(await hkdf(raw, id, 'prova/1', 32)) }
  }

  // Um WebSocket cifrado, com a mesma cara do comum. Os bytes são os de src/road.js.
  // room é uma promessa da sala. prove(bind) devolve a prova da conta, que vai antes de tudo, ou nada.
  const TEXT = 1
  const IMAGE = 2
  class Road {
    constructor (address, room, { prove } = {}) {
      this.readyState = WebSocket.CONNECTING
      this.sent = this.got = 0
      // As contas do navegador são assíncronas, então cada sentido tem uma fila para não trocar a ordem.
      this.sending = this.reading = Promise.resolve()
      const ws = this.ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws`)
      ws.binaryType = 'arraybuffer'
      const id = hex(random(16))
      const ready = Promise.all([room, newKeys()])
      ws.onopen = async () => {
        try {
          const [{ base, key }, keys] = await ready
          this.out = `${base}/h`
          this.into = `${base}/${id}`
          ws.send(JSON.stringify({ r: base, i: id, o: await seal(key, this.out, { open: true, id, pub: keys.pub }) }))
        } catch { ws.close() }
      }
      ws.onmessage = e => { this.reading = this.reading.then(() => this.talk ? this.read(e.data) : this.greet(e.data, id, ready, prove)).catch(() => ws.close()) }
      ws.onclose = () => { this.reading.then(() => { this.readyState = WebSocket.CLOSED; this.onclose() }) }
    }

    async greet (data, id, ready, prove) {
      const msg = JSON.parse(data)
      if (typeof msg.no === 'string') return this.onmessage({ data: JSON.stringify({ type: 'refused', reason: msg.no }) })
      const [room, keys] = await ready
      this.talk = await talk(room, keys, id, await unseal(room.key, this.into, msg.h))
      if (!this.talk) return this.ws.close()
      this.readyState = WebSocket.OPEN
      const proof = await prove?.(this.talk.bind).catch(() => null)
      if (proof) this.send(JSON.stringify(proof))
      this.onopen()
    }

    async read (data) {
      const raw = new Uint8Array(data)
      const plain = await unlock(this.talk.key, this.into, raw.subarray(0, 12), raw.subarray(12))
      const n = Number(`0x${hex(plain.subarray(1, 7))}`)
      if (n !== this.got + 1) return this.ws.close()
      this.got = n
      const body = plain.subarray(7)
      this.onmessage({ data: plain[0] === IMAGE ? new Blob([body]) : text(body) })
    }

    send (data) {
      if (this.readyState !== WebSocket.OPEN) return
      const n = ++this.sent
      const image = typeof data !== 'string'
      const head = new Uint8Array(7)
      head[0] = image ? IMAGE : TEXT
      head.set(fromHex(n.toString(16).padStart(12, '0')), 1)
      const plain = join(head, image ? data : bytes(data))
      this.sending = this.sending.then(async () => {
        const iv = random(12)
        this.ws.send(join(iv, await lock(this.talk.key, this.out, iv, plain)))
      }).catch(() => {})
    }

    close () { this.sending.then(() => this.ws.close()) }
  }
  const fromHex = text => Uint8Array.from(text.match(/../g), h => parseInt(h, 16))

  return { hex, random, fromText, roomFrom, secretRoom, seal, unseal, newKeys, talk, Road }
})()
if (typeof module !== 'undefined') module.exports = seals
