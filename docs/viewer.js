const $ = id => document.getElementById(id)
const ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }]
const ON_PHONE = /EMFRemoteApp/.test(navigator.userAgent) // aberto pelo app do celular
const HAS_MOUSE = !ON_PHONE && matchMedia('(pointer: fine)').matches // no celular, só o botão Teclado abre o teclado
const IN_APP = ON_PHONE || /Electron/.test(navigator.userAgent) // aberto pelo programa em outro computador, ou pelo app
const MAIL = window.daviMail // o canal de mensagens. Só não existe na página que o computador entrega na rede local
// O QR code traz o código, a chave da conversa e às vezes o endereço reserva: #123456789.chave.nome
const [, KEY_IN_QR, PLACE] = location.hash.match(/^#\d{9}\.([\w-]{43})(?:\.([a-z0-9-]{1,63}))?$/) || []
const DIRECT_TIMEOUT = MAIL ? 15000 : 8000
const GIVE_UP = 10 * 60000 // o mesmo prazo que o outro lado guarda a sessão
const ROAD = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$|^http:\/\/[\d.]+:\d+$/
const REASONS = {
  code: 'Código errado. Confira no computador.',
  room: IN_APP ? 'Código errado. Confira no computador.' : 'Este QR code já trocou. Aponte a câmera para o que está no computador agora.',
  wait: 'Muitas tentativas. Por segurança, espere 10 minutos e tente de novo.',
  password: 'Senha errada.',
  locked: 'Muitas senhas erradas. Espere 15 minutos e tente de novo.',
  'direct-off': 'O acesso direto está desligado nesse computador.',
  account: ON_PHONE ? 'Esse computador só aceita contas liberadas. Entre com a sua conta na parte "Conta". Se já entrou, peça para liberarem o seu e-mail lá.' : IN_APP ? 'Esse computador só aceita contas Google liberadas. Entre com a sua conta na tela inicial do EMF Remote. Se já entrou, peça para liberarem o seu e-mail lá.' : 'Esse computador só aceita contas Google liberadas, pelo programa EMF Remote.',
  untrusted: 'O outro computador não confia mais neste. Entre com o código dele.',
  over: 'A conexão acabou. Entre de novo com o código que está no computador.',
  busy: 'O computador já está em uso por outro aparelho.',
  denied: 'O pedido foi recusado no computador.',
  timeout: 'Ninguém respondeu no computador. Tente de novo.'
}

let ws = null
let pc = null
let channel = null
let relay = false
let directTimer = null
let candidates = []
let secret = null // o que serve para voltar sozinho depois de uma queda: a senha ou o passe da sessão. Só na memória da página
let retry = null
let attempts = 0
let phoneNotes = null // só no app do celular: { waiting, trust }, os avisos de quem entrou sem a conta
let lastResort = null // só no app do celular: outro jeito de achar o computador, se o canal de mensagens não achar
let lastSeen = 0
let lostAt = 0
let ticket = null // o passe para voltar à mesma sessão
let spare = null // canal novo sendo testado enquanto a imagem segue pelo caminho direto
// Endereço do outro computador, para quando não dá para ir direto. onlyRoad: ele é o único caminho conhecido.
let home = MAIL ? PLACE && `https://${PLACE}.trycloudflare.com` : location.origin
let onlyRoad = !!home
let road = home
let needRoad = false
let roadTries = 0

const digits = s => s.replace(/\D/g, '').slice(0, 9)
const pretty = s => digits(s).replace(/(\d{3})(?=\d)/g, '$1 ')
const status = text => { $('status').textContent = text }

$('code').value = pretty(location.hash)
$('code').oninput = () => { $('code').value = pretty($('code').value) }
$('share').hidden = ON_PHONE || !/Android/i.test(navigator.userAgent)
document.body.classList.toggle('mouse', HAS_MOUSE)
$('b-mic').hidden = IN_APP && !ON_PHONE
if (HAS_MOUSE) $('b-keyboard').hidden = $('b-drag').hidden = true
// O app conecta no endereço do computador na internet. A página fixa precisa perguntar qual é.
function askRoad () {
  const line = new MailLine({})
  line.onopen = () => line.send(JSON.stringify({ type: 'where' }))
  line.onmessage = e => {
    const msg = JSON.parse(e.data)
    if (msg.type === 'road' && usable(msg.address)) road = msg.address
    line.close()
  }
  line.onclose = () => {}
}
$('open-app').onclick = () => {
  const code = digits($('code').value)
  if (code.length !== 9) { $('app-status').textContent = 'Digite acima o código que aparece no computador.'; return }
  if (MAIL && !road) {
    askRoad()
    $('app-status').textContent = 'O computador ainda está preparando o endereço para o app. Tente de novo em alguns segundos.'
    return
  }
  const q = new URLSearchParams({ u: road, c: code, k: KEY_IN_QR })
  // O nome do pacote garante que nenhum outro app atenda o link.
  // Se o app não estiver instalado, o navegador volta para esta página com ?app=falta.
  const back = encodeURIComponent(`${location.origin}${location.pathname}?app=falta${location.hash}`)
  location.href = `intent://connect?${q}#Intent;scheme=davi;package=app.davi.remoto;S.browser_fallback_url=${back};end`
}
if (new URLSearchParams(location.search).get('app') === 'falta') {
  $('app-status').textContent = 'O app EMF Remote não está instalado neste celular. Toque em "Baixar o app", abra o arquivo baixado e confirme a instalação.'
}

let myName = null // o programa diz o nome do computador
let wantTrust = false
function deviceName () {
  if (myName) return myName
  const ua = navigator.userAgent
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua)) return 'iPad'
  if (/Android/.test(ua)) return 'Celular Android'
  if (/Mac/.test(ua)) return 'Mac'
  return 'Computador'
}

// ---------- Conexão ----------
$('form').onsubmit = e => {
  e.preventDefault()
  const direct = !$('password').hidden
  const code = digits($('code').value)
  if (direct && !$('password').value) return status('Digite a senha.')
  if (!direct && code.length !== 9) return status('O código tem 9 números.')
  $('connect').disabled = true
  status('Conectando…')
  connect(direct ? { password: $('password').value } : { code })
}

$('use-password').onclick = () => {
  const direct = $('password').hidden
  for (const [id, on] of [['password', direct], ['code', !direct]]) {
    $(id).hidden = !on
    document.querySelector(`label[for=${id}]`).hidden = !on
  }
  $('use-password').textContent = direct ? 'Entrar com o código' : 'Entrar com a senha de acesso direto'
  status('')
  $(direct ? 'password' : 'code').focus()
}

// Uma linha do canal de mensagens, com a mesma cara de um WebSocket.
let lines = 0
const mailLines = new Map()
class MailLine {
  constructor (credential) {
    this.id = ++lines
    this.readyState = WebSocket.CONNECTING
    mailLines.set(this.id, this)
    MAIL.open(this.id, { ticket: credential.ticket, code: credential.code })
  }

  send (text) { if (this.readyState === WebSocket.OPEN) MAIL.send(this.id, text) }
  close () { MAIL.close(this.id) }
}
MAIL?.on(({ id, type, text }) => {
  const line = mailLines.get(id)
  if (!line) return
  if (type === 'open') { line.readyState = WebSocket.OPEN; line.onopen() }
  if (type === 'message') line.onmessage({ data: text })
  if (type === 'close') { line.readyState = WebSocket.CLOSED; mailLines.delete(id); line.onclose() }
})
const byMail = () => ws instanceof MailLine
// Uma página https não pode falar com um endereço http.
const usable = address => ROAD.test(address) && (location.protocol !== 'https:' || address.startsWith('https:'))
if (MAIL && !IN_APP && !$('share').hidden) askRoad()
if (!IN_APP && !KEY_IN_QR) {
  $('form').hidden = $('share').hidden = true
  $('form').insertAdjacentHTML('afterend', '<p>Abra o EMF Remote no computador, clique em "Usar o celular para controlar este computador" e aponte a câmera para o QR code.</p>')
}

// A sala da conversa: de onde sai a chave que cifra tudo. No programa quem sabe fazer essa conta é ele.
const roomOf = MAIL?.room
  ? credential => MAIL.room(credential).then(({ base, key }) => seals.roomFrom(base, seals.fromText(key)))
  : ({ ticket }) => seals.secretRoom(ticket || KEY_IN_QR)
// O endereço na internet entra quando a rede não deixa ir direto, ou de vez em quando se o canal não responde.
function openLine (credential) {
  const useRoad = road && (onlyRoad || needRoad ? attempts % 2 === 0 : attempts % 3 === 2)
  if (MAIL && !useRoad) return new MailLine(credential)
  return new seals.Road(road, roomOf(credential), { prove: credential.ticket ? null : MAIL?.prove })
}

// Queda de rede: tenta de novo até voltar, até o prazo acabar ou até a pessoa sair.
function reconnect () {
  clearTimeout(retry)
  lostAt ||= Date.now()
  if (Date.now() - lostAt > GIVE_UP) return finish('A conexão caiu e não voltou. Entre de novo com o código que está no outro computador.')
  drop()
  $('loading').textContent = 'A conexão caiu. Tentando de novo…'
  $('loading').hidden = false
  retry = setTimeout(() => connect(secret), Math.min(15000, 1000 * 2 ** attempts++))
}

// Com a imagem indo direto, perder o canal de mensagens não interrompe nada. Ele volta por trás.
const linked = () => byMail() && pc?.connectionState === 'connected'
function keepLine () {
  if (!spare && ticket) connect({ ticket, keep: true }, true)
}

// O computador dá sinal a cada 15 segundos. Sem sinal, a conexão morreu sem avisar.
setInterval(() => {
  if (!secret || !ws) return
  const quiet = Date.now() - lastSeen > 40000
  if (linked()) { if (quiet || ws.readyState !== WebSocket.OPEN) keepLine(); return }
  if (!quiet) return
  const dead = ws
  reconnect()
  dead.close()
}, 5000)

// background: só repõe o canal, sem mexer na imagem que está passando.
function connect (credential, background = false) {
  let heard = false // o outro computador já respondeu alguma coisa
  let stop = false // o outro lado encerrou ou recusou: não insistir
  let message = IN_APP ? 'Não consegui falar com o computador. Veja se o programa está aberto.' : 'Não consegui falar com o computador. O QR code já trocou, ou o programa está fechado. Aponte a câmera de novo.'
  const mine = background ? new MailLine(credential) : openLine(credential)
  if (background) spare = mine
  else { ws = mine; lastSeen = Date.now() }
  mine.onopen = () => mine.send(JSON.stringify({ type: 'join', role: 'viewer', ...credential, name: deviceName() }))
  mine.onclose = () => {
    if (spare === mine) { spare = null; if (stop) finish(message); return }
    if (ws !== mine) return
    if (!secret && !stop && !heard && lastResort) return lastResort(credential, message)
    if (!secret || stop) finish(message)
    else if (linked()) keepLine()
    else reconnect()
  }
  mine.onmessage = e => {
    if (ws !== mine && spare !== mine) return
    heard = true
    if (ws === mine) lastSeen = Date.now()
    if (typeof e.data !== 'string') return drawFrame(e.data)
    const msg = JSON.parse(e.data)
    if (msg.type === 'waiting') status(phoneNotes?.waiting || (IN_APP ? 'Agora clique em "Permitir" no outro computador.' : 'Agora toque em "Permitir" no computador.'))
    else if (msg.type === 'refused') {
      // Sem sala do outro lado, o que venceu é o que a pessoa usou para entrar.
      const reason = msg.reason !== 'room' ? msg.reason : credential.ticket ? 'over' : credential.token ? 'untrusted' : 'room'
      message = REASONS[reason] || message
      stop = msg.reason !== 'busy' || (!background && attempts >= 6)
      mine.close()
    }
    else if (msg.type === 'accepted') {
      message = 'A conexão com o computador caiu.'
      lostAt = 0
      if (spare === mine) {
        const old = ws
        spare = null
        if (!msg.kept) drop() // do outro lado a sessão já tinha acabado, então começa de novo
        ws = mine
        lastSeen = Date.now()
        old.close()
      }
      ticket = msg.ticket
      if (!secret?.password) secret = credential.password ? credential : msg.ticket ? { ticket: msg.ticket } : null
      if (msg.kept) return
      attempts = 0
      begin()
      askTrust()
    }
    else if (msg.type === 'road') {
      if (usable(msg.address)) road = msg.address
      if (needRoad && byMail()) takeRoad()
    }
    else if (msg.type === 'trusted') trusted(msg)
    else if (msg.type === 'chat') hearChat(String(msg.text).slice(0, 1000))
    else if (msg.type === 'ended') { message = 'O acesso foi encerrado no computador.'; stop = true }
    else if (msg.type === 'replaced') { message = 'Outro aparelho entrou com a mesma senha.'; stop = true }
    else if (msg.type === 'signal') {
      if (msg.error) message = 'O computador não conseguiu capturar a tela.'
      else signal(msg).catch(useRelay)
    }
  }
}

// ---------- Chamado pelo programa, quando a página abre na janela dele ----------
// from: endereço do outro computador, quando ele não foi achado pelo canal de mensagens.
function startFrom (name, from) {
  myName = name
  road = home = from
  onlyRoad = !!from
}
function enterFromApp (name, from, password, remember) {
  startFrom(name, from)
  wantTrust = remember
  if (password) { $('use-password').click(); $('password').value = password }
  $('form').requestSubmit()
}
function enterTrusted (name, from, device, token) {
  startFrom(name, from)
  $('connect').disabled = true
  status('Conectando…')
  connect({ device, token })
}
let hoping = false // pedi para ser lembrado, e a resposta ainda não veio. Sem pedido, ninguém entra na lista
function askTrust () {
  if (!wantTrust) return
  wantTrust = false
  hoping = true
  ws.send(JSON.stringify({ type: 'trust', name: myName }))
  notice(phoneNotes?.trust || 'Para lembrar deste computador, clique em "Confiar" na tela dele.', 15000)
}
function trusted (msg) {
  if (!hoping) return
  hoping = false
  if (!msg.ok) return notice('O outro computador não aceitou ser lembrado.')
  postMessage({ type: 'davi-trusted', id: msg.id, token: msg.token, meet: msg.meet, host: msg.host, name: msg.name }, '/')
  notice(`Pronto. Da próxima vez, conecte com um ${ON_PHONE ? 'toque em "Computadores"' : 'clique em "Computadores confiáveis"'}.`)
}

function drop () {
  micOff()
  clearTimeout(directTimer)
  pc?.close()
  spare?.close()
  ws = pc = channel = spare = null
  relay = false
  candidates = []
  $('video').srcObject = null
}

function finish (message) {
  clearTimeout(retry)
  drop()
  hoping = false
  secret = ticket = null
  road = home
  attempts = lostAt = roadTries = 0
  needRoad = false
  $('password').value = ''
  $('typing').blur()
  $('talk').replaceChildren()
  $('chat-text').value = ''
  showChat(false)
  $('session').hidden = true
  $('join').hidden = false
  $('connect').disabled = false
  status(message)
}

const signalOut = msg => ws?.send(JSON.stringify({ type: 'signal', ...msg }))

function begin () {
  $('join').hidden = true
  $('session').hidden = false
  $('loading').textContent = 'Conectando…'
  $('loading').hidden = false
  $('video').hidden = false
  $('canvas').hidden = true
  zoom = 1; panX = panY = 0
  if (HAS_MOUSE) { typing.focus(); resetTyping(); peekBar() }
  if (!window.RTCPeerConnection || needRoad) return useRelay()
  directTimer = setTimeout(useRelay, DIRECT_TIMEOUT)
  pc = new RTCPeerConnection({ iceServers: ICE })
  pc.onicecandidate = e => { if (e.candidate) signalOut({ candidate: e.candidate.toJSON() }) }
  pc.ondatachannel = e => { channel = e.channel }
  pc.ontrack = e => { $('video').srcObject = e.streams[0]; $('video').play().catch(() => {}) }
  let worked = false
  pc.onconnectionstatechange = () => {
    if (pc?.connectionState === 'connected') worked = true
    if (pc?.connectionState !== 'failed') return
    if (worked && MAIL) reconnect() // a rede mudou ou caiu: a direta deu certo antes, então tenta ela de novo
    else useRelay()
  }
}

async function signal (msg) {
  if (!pc) return
  if (msg.description) {
    await pc.setRemoteDescription(msg.description)
    for (const c of candidates.splice(0)) await pc.addIceCandidate(c)
    // O computador já oferece um canal de áudio. Ele fica mudo até a pessoa ligar o microfone.
    const audio = pc.getTransceivers().find(t => t.receiver.track.kind === 'audio')
    if (audio) audio.direction = 'sendonly'
    await pc.setLocalDescription(await pc.createAnswer())
    signalOut({ description: { type: 'answer', sdp: pc.localDescription.sdp } })
  } else if (msg.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(msg.candidate)
    else candidates.push(msg.candidate)
  }
}

$('video').onresize = $('video').onloadeddata = () => {
  if (relay || !$('video').videoWidth) return
  clearTimeout(directTimer)
  $('loading').hidden = true
  layout()
}

// Plano B: a rede bloqueou a conexão direta, então as imagens vêm pelo servidor.
function useRelay () {
  if (relay || !ws) return
  if (byMail()) return takeRoad() // imagens são grandes demais para o canal de mensagens
  relay = true
  micOff()
  clearTimeout(directTimer)
  pc?.close()
  pc = channel = null
  $('video').hidden = true
  $('canvas').hidden = false
  signalOut({ fallback: true })
  notice('A rede bloqueou a conexão direta. A imagem vai por um caminho mais lento. No mesmo Wi-Fi fica melhor.')
}

// Troca o canal de mensagens pelo endereço do outro computador na internet, que aguenta imagens.
function takeRoad () {
  clearTimeout(directTimer)
  pc?.close()
  pc = channel = null
  needRoad = true
  const blocked = 'A rede de um dos computadores não deixou a imagem passar. Tente com um dos dois em outra internet, por exemplo a do celular.'
  if (!road) {
    $('loading').textContent = 'A rede não deixou ligar direto. Preparando o outro caminho, pode levar um minuto…'
    directTimer = setTimeout(() => leave(blocked), 120000)
    return
  }
  if (++roadTries > 4) return leave(blocked)
  $('loading').textContent = 'A rede não deixou ligar direto. Indo pelo outro caminho…'
  attempts = 0
  connect(secret)
}

// Um arquivo pequeno pode dizer que é uma imagem enorme, e abrir gastaria toda a memória. O tamanho vem no começo dele.
async function tooBig (blob) {
  const v = new DataView(await blob.slice(0, 4096).arrayBuffer())
  if (v.getUint16(0) !== 0xffd8) return true
  for (let at = 2; at + 9 <= v.byteLength; at += 2 + v.getUint16(at + 2)) {
    const mark = v.getUint8(at + 1)
    if (v.getUint8(at) !== 0xff) return true
    if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return v.getUint16(at + 5) * v.getUint16(at + 7) > 4096 * 4096
  }
  return true
}

async function drawFrame (blob) {
  if (!relay) return
  try {
    if (await tooBig(blob)) throw new Error('imagem grande demais')
    const bmp = await createImageBitmap(blob)
    const c = $('canvas')
    const resized = c.width !== bmp.width || c.height !== bmp.height
    if (resized) { c.width = bmp.width; c.height = bmp.height }
    c.getContext('2d').drawImage(bmp, 0, 0)
    bmp.close()
    $('loading').hidden = true
    drawn++
    if (resized) layout()
  } catch {}
  signalOut({ next: true })
}

function act (action, data) {
  const msg = JSON.stringify({ type: 'input', action, ...data })
  if (channel?.readyState === 'open') channel.send(msg)
  else if (ws?.readyState === WebSocket.OPEN && !byMail()) ws.send(msg)
}

// ---------- Zoom e posição ----------
let zoom = 1
let panX = 0
let panY = 0
let base = { w: 1, h: 1, x: 0, y: 0 }

function layout () {
  const box = $('stage').getBoundingClientRect()
  const src = relay ? $('canvas') : $('video')
  const w = relay ? src.width : src.videoWidth
  const h = relay ? src.height : src.videoHeight
  if (!w || !box.width) return
  const fit = Math.min(box.width / w, box.height / h)
  base = { w: w * fit, h: h * fit, x: (box.width - w * fit) / 2, y: (box.height - h * fit) / 2 }
  // Não deixa a imagem sair da área visível.
  const clamp = (pan, size, room, start) => size * zoom <= room
    ? (room - size * zoom) / 2 - start
    : Math.min(-start, Math.max(room - size * zoom - start, pan))
  panX = clamp(panX, base.w, box.width, base.x)
  panY = clamp(panY, base.h, box.height, base.y)
  const s = $('surface').style
  s.width = `${base.w}px`
  s.height = `${base.h}px`
  s.left = `${base.x}px`
  s.top = `${base.y}px`
  s.transform = `translate(${panX}px,${panY}px) scale(${zoom})`
  showArrow()
}
new ResizeObserver(layout).observe($('stage'))

// ---------- Modo mouse do app: o dedo empurra a seta, como no touchpad de um notebook ----------
let pad = false
let arrow = { x: 0.5, y: 0.5 }
const PAD_SPEED = 1.3
function showArrow () {
  const mark = $('arrow')
  if (!mark) return
  mark.toggleAttribute('hidden', !pad)
  mark.style.left = `${base.x + panX + arrow.x * base.w * zoom}px`
  mark.style.top = `${base.y + panY + arrow.y * base.h * zoom}px`
}
function pushArrow (dx, dy) {
  const c = n => Math.min(1, Math.max(0, n))
  arrow = { x: c(arrow.x + dx * PAD_SPEED / (base.w * zoom)), y: c(arrow.y + dy * PAD_SPEED / (base.h * zoom)) }
  // Com zoom, a imagem anda junto para a seta não sair da tela.
  const box = stage.getBoundingClientRect()
  const follow = (pan, start, size, room, at) => { const p = start + pan + at * size * zoom; return pan + (p < 40 ? 40 - p : p > room - 40 ? room - 40 - p : 0) }
  panX = follow(panX, base.x, base.w, box.width, arrow.x)
  panY = follow(panY, base.y, base.h, box.height, arrow.y)
  layout()
  act('move', arrow)
}
// Onde o toque vale: no dedo, ou na seta quando o modo mouse está ligado.
const aim = (x, y) => pad ? { ...arrow } : at(x, y)

function at (x, y) {
  const r = $('surface').getBoundingClientRect()
  const c = n => Math.min(1, Math.max(0, n))
  return { x: c((x - r.left) / r.width), y: c((y - r.top) / r.height) }
}

// ---------- Toque ----------
// Um dedo: tocar clica, segurar é o botão direito, deslizar rola a página.
// Com "Arrastar" ligado, um dedo segura o botão do mouse. Dois dedos: zoom e mover.
const fingers = new Map()
let gesture = null
const SLACK = 18 // o dedo sempre escorrega um pouco num toque. Até aqui ainda é toque
let lastTap = null
let dragging = false
const stage = $('stage')

stage.addEventListener('pointerdown', e => {
  e.preventDefault()
  stage.setPointerCapture(e.pointerId)
  if (HAS_MOUSE && e.pointerType === 'mouse' && document.activeElement !== typing) typing.focus()
  if (e.pointerType === 'mouse') return act('down', { ...at(e.clientX, e.clientY), button: BUTTON[e.button] || 'left' })
  // O Android às vezes não avisa que um dedo saiu. O primeiro dedo de um toque novo mostra que não há outro.
  if (e.isPrimary && fingers.size) { if (gesture?.kind === 'drag') act('up', { ...aim(gesture.lastX, gesture.lastY), button: 'left' }); clearTimeout(gesture?.timer); fingers.clear() }
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  if (fingers.size === 1) {
    gesture = { kind: 'tap', x: e.clientX, y: e.clientY, lastY: e.clientY, lastX: e.clientX }
    gesture.timer = setTimeout(() => {
      if (gesture?.kind !== 'tap' || dragging) return
      gesture.kind = 'done'
      navigator.vibrate?.(20)
      act('click', { ...aim(gesture.x, gesture.y), button: 'right' })
      showTap(gesture.x, gesture.y)
    }, 550)
  } else {
    clearTimeout(gesture?.timer)
    if (gesture?.kind === 'drag') act('up', { ...aim(gesture.lastX, gesture.lastY), button: 'left' })
    gesture = { kind: pad ? 'two' : 'pinch', ...pinch() }
  }
})

function pinch () {
  const [a, b] = [...fingers.values()]
  return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }
}

stage.addEventListener('pointermove', e => {
  const p = at(e.clientX, e.clientY)
  if (e.pointerType === 'mouse') return act('move', p)
  if (!fingers.has(e.pointerId) || !gesture) return
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY })

  // No modo mouse, dois dedos andando juntos rolam a página, e se afastando dão zoom.
  if (gesture.kind === 'two' && fingers.size >= 2) {
    const n = pinch()
    const spread = Math.abs(n.d - gesture.d)
    const walk = Math.hypot(n.cx - gesture.cx, n.cy - gesture.cy)
    if (Math.max(spread, walk) < 12) return
    Object.assign(gesture, n, { kind: spread > walk ? 'pinch' : 'wheel' })
  }
  if (gesture.kind === 'wheel' && fingers.size >= 2) {
    const n = pinch()
    const dy = n.cy - gesture.cy
    const dx = n.cx - gesture.cx
    if (Math.abs(dy) + Math.abs(dx) < 4) return
    act('scroll', { dx: Math.abs(dx) > Math.abs(dy) ? dx : 0, dy: Math.abs(dy) >= Math.abs(dx) ? dy : 0 })
    return Object.assign(gesture, n)
  }
  if (gesture.kind === 'pinch' && fingers.size >= 2) {
    const n = pinch()
    const box = stage.getBoundingClientRect()
    const next = Math.min(6, Math.max(1, zoom * n.d / gesture.d))
    const ox = gesture.cx - box.left - base.x
    const oy = gesture.cy - box.top - base.y
    panX = n.cx - box.left - base.x - (ox - panX) * next / zoom
    panY = n.cy - box.top - base.y - (oy - panY) * next / zoom
    zoom = next
    Object.assign(gesture, n)
    return layout()
  }
  if (gesture.kind === 'tap' && Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > SLACK) {
    clearTimeout(gesture.timer)
    gesture.kind = dragging ? 'drag' : pad ? 'push' : 'scroll'
    const start = aim(gesture.x, gesture.y)
    if (dragging) act('down', { ...start, button: 'left' })
    else act('move', start)
  }
  if (pad && (gesture.kind === 'push' || gesture.kind === 'drag')) pushArrow(e.clientX - gesture.lastX, e.clientY - gesture.lastY)
  else if (gesture.kind === 'drag') act('move', p)
  if (gesture.kind === 'scroll') {
    const dy = e.clientY - gesture.lastY
    const dx = e.clientX - gesture.lastX
    if (Math.abs(dy) + Math.abs(dx) < 4) return
    act('scroll', { dx: Math.abs(dx) > Math.abs(dy) ? dx : 0, dy: Math.abs(dy) >= Math.abs(dx) ? dy : 0 })
  }
  gesture.lastX = e.clientX
  gesture.lastY = e.clientY
})

// Um círculo rápido onde o clique saiu, para a pessoa saber que o toque valeu. Só no app do celular.
function showTap (x, y) {
  if (!ON_PHONE) return
  const box = stage.getBoundingClientRect()
  const ring = document.createElement('i')
  ring.className = 'tap'
  ring.style.left = `${pad ? base.x + panX + arrow.x * base.w * zoom : x - box.left}px`
  ring.style.top = `${pad ? base.y + panY + arrow.y * base.h * zoom : y - box.top}px`
  ring.onanimationend = () => ring.remove()
  stage.append(ring)
}

function lift (e) {
  if (e.pointerType === 'mouse') return act('up', { ...at(e.clientX, e.clientY), button: BUTTON[e.button] || 'left' })
  if (!fingers.delete(e.pointerId) || !gesture) return
  clearTimeout(gesture.timer)
  if (gesture.kind === 'drag') act('up', { ...aim(gesture.lastX, gesture.lastY), button: 'left' })
  if (gesture.kind === 'tap' && e.type === 'pointerup') {
    const now = performance.now()
    const again = lastTap && now - lastTap.t < 400 && Math.hypot(lastTap.x - gesture.x, lastTap.y - gesture.y) < 30
    // O segundo toque clica no mesmo ponto do primeiro, para o Windows entender como clique duplo.
    const p = again ? lastTap : gesture
    act('click', { ...aim(p.x, p.y), button: 'left' })
    showTap(p.x, p.y)
    lastTap = again ? null : { x: gesture.x, y: gesture.y, t: now }
  }
  // Depois de uma pinça, o dedo que sobrou não pode virar clique.
  gesture = fingers.size ? { kind: 'done' } : null
}
stage.addEventListener('pointerup', lift)
stage.addEventListener('pointercancel', lift)
stage.addEventListener('contextmenu', e => e.preventDefault())

// ---------- Mouse e teclado de verdade, quando quem controla é outro computador ----------
const BUTTON = ['left', 'middle', 'right']
stage.addEventListener('wheel', e => {
  e.preventDefault()
  act('scroll', { ...at(e.clientX, e.clientY), dx: -e.deltaX, dy: -e.deltaY })
}, { passive: false })

const KEY = {
  Backspace: 'backspace', Delete: 'delete', Enter: 'enter', Tab: 'tab', Escape: 'escape',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown'
}
document.addEventListener('keydown', e => {
  if ($('session').hidden || e.isComposing || e.keyCode === 229 || e.target === $('chat-text')) return
  const mods = [e.ctrlKey && 'control', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'command'].filter(Boolean)
  const key = KEY[e.key] || (/^F\d+$/.test(e.key) ? e.key.toLowerCase() : null)
  const combo = (e.ctrlKey || e.metaKey || e.altKey) && !e.getModifierState('AltGraph') && /^[a-z0-9]$/i.test(e.key)
  if (key) act('key', { key, mods })
  else if (combo) act('key', { key: e.key.toLowerCase(), mods })
  else if (document.activeElement !== $('typing') && [...e.key].length === 1) act('text', { text: e.key })
  else return
  e.preventDefault()
})

// ---------- Teclado do celular ----------
// O teclado do Android corrige palavras inteiras, então comparo o texto antes e depois.
const PAD = '\u200b\u200b\u200b\u200b'
const typing = $('typing')
let before = PAD
const resetTyping = () => { typing.value = before = PAD; typing.setSelectionRange(PAD.length, PAD.length) }

typing.addEventListener('input', e => {
  const a = [...before]
  const b = [...typing.value]
  let same = 0
  while (same < a.length && same < b.length && a[same] === b[same]) same++
  for (let i = same; i < a.length; i++) act('key', { key: 'backspace', mods: [] })
  b.slice(same).join('').split('\n').forEach((line, i) => {
    if (i) act('key', { key: 'enter', mods: [] })
    if (line) act('text', { text: line })
  })
  before = typing.value
  if (!e.isComposing && (b.length < 3 || b.length > 200 || typing.value.includes('\n'))) resetTyping()
})
typing.addEventListener('blur', resetTyping)
// Fechar o teclado pelo Voltar do Android não tira o foco do campo, e aí qualquer toque na tela abre o teclado de novo.
// O app avisa quando o teclado fechou. No navegador, a altura da página que volta a crescer é o aviso.
function keyboardClosed () {
  if (!HAS_MOUSE && document.activeElement?.matches('input, textarea')) document.activeElement.blur()
}
if (!HAS_MOUSE && window.visualViewport) {
  const seen = window.visualViewport
  let width = seen.width
  let high = seen.height
  let low = Infinity
  seen.addEventListener('resize', () => {
    if (Math.abs(seen.width - width) > 40 || seen.scale > 1.01) { width = seen.width; high = low = seen.height; return }
    high = Math.max(high, seen.height)
    low = Math.min(low, seen.height)
    if (low < high - 120 && seen.height > high - 60) { keyboardClosed(); low = seen.height }
  })
}

// ---------- Microfone do celular no computador ----------
let mic = null
let micTurn = 0
let noticeTimer = null
function notice (text, ms = 6000) {
  clearTimeout(noticeTimer)
  $('notice').textContent = text
  noticeTimer = setTimeout(() => { $('notice').textContent = '' }, ms)
}

function micOff () {
  micTurn++
  if (!mic) return
  mic.getTracks().forEach(t => t.stop())
  mic = null
  pc?.getTransceivers().find(t => t.receiver.track.kind === 'audio')?.sender.replaceTrack(null).catch(() => {})
  signalOut({ mic: false })
  $('b-mic').setAttribute('aria-pressed', 'false')
}

async function micOn () {
  if (!navigator.mediaDevices) return notice('O microfone só funciona pelo endereço de internet, que começa com https.')
  if (relay || pc?.connectionState !== 'connected') return notice('O microfone precisa da conexão direta. Coloque os dois aparelhos no mesmo Wi-Fi e entre de novo.')
  const turn = ++micTurn
  let got
  try {
    got = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  } catch { return notice('O navegador não liberou o microfone. Permita nas configurações do site.') }
  const line = pc?.getTransceivers().find(t => t.receiver.track.kind === 'audio')
  if (turn !== micTurn || !line) return got.getTracks().forEach(t => t.stop())
  mic = got
  got.getAudioTracks()[0].onended = micOff
  await line.sender.replaceTrack(got.getAudioTracks()[0])
  signalOut({ mic: true })
  $('b-mic').setAttribute('aria-pressed', 'true')
  notice('Microfone ligado. Toque em "Microfone" de novo para desligar.')
}

// ---------- Mensagens ----------
function showChat (on) {
  $('chat').hidden = !on
  $('b-chat').setAttribute('aria-pressed', String(on))
  if (on) $('chat-text').focus()
  else if (HAS_MOUSE && !$('session').hidden) typing.focus()
}
function said (text, mine) {
  const li = document.createElement('li')
  li.textContent = text
  li.classList.toggle('mine', mine)
  $('talk').append(li)
  while ($('talk').children.length > 200) $('talk').firstChild.remove()
  $('talk').scrollTop = $('talk').scrollHeight
}
function hearChat (text) {
  said(text, false)
  if ($('chat').hidden) notice(`Mensagem: ${text}`, 10000)
}
$('b-chat').onclick = () => showChat($('chat').hidden)
$('chat-form').onsubmit = e => {
  e.preventDefault()
  const text = $('chat-text').value.trim()
  if (!text || ws?.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify({ type: 'chat', text }))
  said(text, true)
  $('chat-text').value = ''
}

// ---------- Medidor ----------
// O título da janela mostra o tipo de conexão e a fluidez. O outro lado só manda imagem quando algo muda na tela.
let drawn = 0 // imagens recebidas pelo caminho reserva
let last = null
async function measure () {
  if ($('session').hidden || !$('loading').hidden) { last = null; return '' }
  const now = { at: performance.now(), pc, frames: drawn }
  let delay = 0
  if (!relay && pc) {
    for (const s of (await pc.getStats()).values()) {
      if (s.type === 'inbound-rtp' && s.kind === 'video') now.frames = s.framesDecoded || 0
      if (s.type === 'candidate-pair' && s.nominated && s.currentRoundTripTime) delay = Math.round(s.currentRoundTripTime * 1000)
    }
  }
  const before = last
  last = now
  if (!before || before.pc !== now.pc || now.frames < before.frames) return null
  const fps = Math.round((now.frames - before.frames) / (now.at - before.at) * 1000)
  return `${relay ? 'pelo servidor' : 'direta'}, ${fps < 2 ? 'tela parada' : `${fps} quadros por segundo`}${delay ? `, ${delay} ms` : ''}`
}
if (IN_APP && !ON_PHONE) {
  setInterval(async () => {
    const text = await measure().catch(() => '')
    if (text !== null) document.title = text ? `EMF Remote (${text})` : 'EMF Remote'
  }, 1500)
}

// ---------- Botões ----------
// No computador a barra fica escondida no alto, para a imagem ocupar a janela toda. Ela aparece com o mouse na borda.
let peek = null
function peekBar () {
  clearTimeout(peek)
  $('session').classList.add('peek')
  peek = setTimeout(() => $('session').classList.remove('peek'), 3500)
}
const noFocus = el => el.addEventListener('pointerdown', e => e.preventDefault())
document.querySelectorAll('#session nav button, #keys button').forEach(noFocus)
$('b-keyboard').onclick = () => {
  if (document.activeElement === typing) return typing.blur()
  typing.focus()
  resetTyping()
}
$('b-keys').onclick = () => {
  $('keys').hidden = !$('keys').hidden
  $('b-keys').setAttribute('aria-pressed', String(!$('keys').hidden))
}
$('b-drag').onclick = () => {
  dragging = !dragging
  $('b-drag').setAttribute('aria-pressed', String(dragging))
}
if ($('b-pad')) {
  $('b-pad').onclick = () => {
    pad = !pad
    $('b-pad').setAttribute('aria-pressed', String(pad))
    if (pad) arrow = { x: 0.5, y: 0.5 }
    layout()
    if (pad) { act('move', arrow); notice('Modo mouse: deslize para mover a seta e toque para clicar. Dois dedos rolam a página.') }
  }
}
$('b-mic').onclick = () => mic ? micOff() : micOn()
// Fechou a página: avisa pela conexão direta, que é a única que ainda dá tempo de usar.
addEventListener('pagehide', () => {
  if (byMail() && channel?.readyState === 'open') channel.send('{"type":"bye"}')
  pc?.close()
})
function leave (message) {
  const s = ws
  finish(message)
  if (s?.readyState === WebSocket.OPEN) s.send(JSON.stringify({ type: 'bye' }))
  s?.close()
}
$('b-leave').onclick = () => {
  leave('')
  if (IN_APP && !ON_PHONE) window.close()
}
for (const b of document.querySelectorAll('[data-key]')) {
  b.onclick = () => act('key', { key: b.dataset.key, mods: b.dataset.mods ? [b.dataset.mods] : [] })
}
