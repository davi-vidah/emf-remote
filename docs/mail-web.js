// Canal de mensagens no navegador do celular. Faz o mesmo que openMail em src/mail.js, com as ferramentas do navegador (seal.js).
// Só entra na página fixa (scripts/build-page.js). O QR code traz o código e a chave: #123456789.chave
// Às vezes traz também o endereço reserva do computador: #123456789.chave.nome
const mailWeb = (() => {
  const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']
  const MAX_TEXT = 128 * 1024
  const { hex, random, secretRoom, seal, unseal, newKeys, talk } = seals
  const parse = body => { try { return body.length <= MAX_TEXT * 2 ? JSON.parse(body.toString()) : null } catch { return null } }

  // A conversa em si. As contas do navegador são assíncronas, então cada sentido tem uma fila para não trocar a ordem.
  class Line {
    constructor ({ id, key, bind, out, into, client, onMessage, onClose }) {
      Object.assign(this, { id, key, bind, out, into, client, onMessage, onClose, open: true, sent: 0, got: 0, sending: Promise.resolve(), reading: Promise.resolve() })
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

  // secret: o segredo, ou a sala já pronta (no app do celular ela sai do código).
  // Procura a sala em todos os servidores e fica com o primeiro que responder. Devolve a conversa ou null.
  async function open (secret, { brokers = BROKERS, timeout = 9000, againMs = 1500, onMessage, onClose }) {
    const room = typeof secret === 'string' ? await secretRoom(secret) : await secret
    const keys = await newKeys()
    return new Promise(resolve => {
      let done = false
      const calls = brokers.map(url => {
        const id = hex(random(16))
        const topics = { host: `${room.base}/h`, me: `${room.base}/${id}` }
        const client = mqtt.connect(url, { protocolVersion: 4, clean: true, keepalive: 30, connectTimeout: 8000, reconnectPeriod: 0, timerVariant: 'native' })
        const call = { client, line: null, timer: null, dead: false }
        const ask = async () => client.publish(topics.host, JSON.stringify({ i: id, o: await seal(room.key, topics.host, { open: true, id, pub: keys.pub, at: Date.now() }) }), { qos: 1 })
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
          const chat = hello && !done && await talk(room, keys, id, hello).catch(() => null)
          if (!chat || done) return
          done = true
          call.line = new Line({ id, key: chat.key, bind: chat.bind, out: topics.host, into: topics.me, client, onMessage, onClose })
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
  // room: a sala já pronta, no lugar do segredo. prove(bind): a prova da conta, que vai antes de tudo.
  function asApp (home, brokers, prove) {
    const lines = new Map()
    const closed = new Set()
    let tell = () => {}
    return {
      async open (id, { ticket, room } = {}) {
        const secret = ticket || room || home
        const options = { brokers, onMessage: text => tell({ id, type: 'message', text }), onClose: () => { lines.delete(id); tell({ id, type: 'close' }) } }
        const line = secret ? await open(secret, options).catch(() => null) : null
        if (!line || closed.has(id)) { line?.close(); return tell({ id, type: 'close' }) }
        lines.set(id, line)
        const proof = !ticket && await prove?.(line.bind).catch(() => null)
        if (proof) line.send(JSON.stringify(proof))
        if (!line.open) return
        tell({ id, type: 'open' })
      },
      send: (id, text) => lines.get(id)?.send(text),
      close: id => { closed.add(id); lines.get(id)?.close() },
      on: fn => { tell = fn }
    }
  }
  return { open, asApp }
})()

if (typeof window !== 'undefined') window.daviMail = mailWeb.asApp(location.hash.match(/^#\d{9}\.([\w-]{43})(\.|$)/)?.[1], window.mailBrokers)
else module.exports = mailWeb
