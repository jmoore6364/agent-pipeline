// The Holodeck as a room: the board on the far wall, the panel around a table, the
// caption in front of you and each voice from where its speaker sits. One view of the
// session among others: the flat screen keeps working while you are in here, and
// leaving puts you back where you were. In a headset through WebXR, or in a tab as a
// 3D preview you look around with the mouse.
import * as THREE from 'three'
import { routeVoice, speakerId } from '../voice.js'
import { BOARD, CAPTION, PROPOSAL, TABLE, captionOf, seatFor, seats, storiesSvg, voiceSpot, walkAt } from './layout.js'
import { COLORS, board as paintBoard, card, label } from './paint.js'

const EYE = 1.2 // a seated head, for the preview; a headset knows its own height
const C = (hex) => new THREE.Color(hex)

/** A flat, unlit picture: everything in the room is one, so text stays crisp. */
function sheet(w, h, map = null, opts = {}) {
  // Until its picture is painted, a surface is the dark of the room, not a grey slab.
  return new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map, transparent: true, ...(map ? {} : { color: C(COLORS.board) }), ...opts }))
}

function setMap(mesh, map, renderer = null) {
  renderer?.initTexture(map) // sent to the graphics card now, not in the middle of a headset frame
  mesh.material.map?.dispose()
  mesh.material.map = map
  mesh.material.color.set(0xffffff)
  mesh.material.needsUpdate = true
}

/**
 * Builds the room in `host` (an element it fills). `act(body)` sends a board action
 * ({ action: show|version|apply|reject, … }), `talk(down)` holds or lets go of the
 * microphone, `left()` is called when the headset session ends, `walked(t)` when you
 * have walked to the board (t near 1) or back to your seat (near 0). Returns
 * { update(view), prepare(), enterVR(), exitVR(), wake(), rest(), walk(t), dispose(), presenting }.
 *
 * Starting the sound and building the room's shaders each hold the page up for a second
 * or more. Done on the press that enters VR, that is enough for the browser to call the
 * page unresponsive, so prepare() does both beforehand and the room rests, drawing
 * nothing, until it is wanted.
 */
export function createRoom(host, { act, talk, left, walked = () => {} }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.xr.enabled = true
  renderer.xr.setReferenceSpaceType('local-floor')
  host.appendChild(renderer.domElement)
  renderer.domElement.style.display = 'block'

  let gone = false
  const targets = [] // meshes that do something when pointed at and pressed
  const scene = new THREE.Scene()
  scene.background = C(COLORS.bg)
  scene.fog = new THREE.Fog(COLORS.bg, 7, 16)
  const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 40)
  camera.position.set(0, EYE, 0)
  const rig = new THREE.Group() // what the headset moves inside; you sit at its origin
  const seat = new THREE.Group() // between the two: puts your head at the table, whatever the headset takes for the floor
  seat.add(camera)
  rig.add(seat)
  scene.add(rig)
  scene.add(new THREE.HemisphereLight(0x9fc3ff, 0x0a1020, 1.4))
  const lamp = new THREE.PointLight(0x5cd6ff, 6, 8)
  lamp.position.set(0, 2.6, -1.6)
  scene.add(lamp)

  // ---------------------------------------------------------------- the room
  const floor = new THREE.Mesh(new THREE.CircleGeometry(14, 96), new THREE.MeshStandardMaterial({ color: 0x0a1222, roughness: 0.95 }))
  floor.rotation.x = -Math.PI / 2
  scene.add(floor)
  for (const r of [2.8, 5.2, 8]) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(r, r + 0.012, 128), new THREE.MeshBasicMaterial({ color: COLORS.cyan, transparent: true, opacity: 0.16 }))
    ring.rotation.x = -Math.PI / 2
    ring.position.set(TABLE.x, 0.002, TABLE.z)
    scene.add(ring)
  }
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(12, 5), new THREE.MeshStandardMaterial({ color: 0x0c1526, roughness: 1 }))
  wall.position.set(0, 2.5, BOARD.z - 0.08)
  scene.add(wall)

  const table = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 0.06, 72), new THREE.MeshStandardMaterial({ color: 0x14223a, roughness: 0.6, metalness: 0.2 }))
  table.scale.set(TABLE.rx, 1, TABLE.rz)
  table.position.set(TABLE.x, TABLE.top - 0.03, TABLE.z)
  scene.add(table)
  const rim = new THREE.Mesh(new THREE.TorusGeometry(1, 0.008, 6, 120), new THREE.MeshBasicMaterial({ color: COLORS.cyan, transparent: true, opacity: 0.5 }))
  rim.rotation.x = Math.PI / 2
  rim.scale.set(TABLE.rx, TABLE.rz, 1)
  rim.position.set(TABLE.x, TABLE.top + 0.001, TABLE.z)
  scene.add(rim)

  // ---------------------------------------------------------------- the board
  const boardFrame = sheet(BOARD.w + 0.08, BOARD.h + 0.08, null, { color: C(COLORS.line), transparent: false })
  boardFrame.position.set(BOARD.x, BOARD.y, BOARD.z - 0.01)
  scene.add(boardFrame)
  const boardMesh = sheet(BOARD.w, BOARD.h)
  boardMesh.position.set(BOARD.x, BOARD.y, BOARD.z)
  // Pointing at the board and pressing walks you up to it, or back to your seat.
  boardMesh.userData.press = () => walk(goal > 0.5 ? 0 : 1)
  boardMesh.userData.board = true
  targets.push(boardMesh)
  scene.add(boardMesh)
  const tabs = new THREE.Group() // the boards' titles, above it
  tabs.position.set(BOARD.x, BOARD.y + BOARD.h / 2 + 0.22, BOARD.z)
  scene.add(tabs)
  const versions = new THREE.Group() // ‹ version 2 of 3 ›, under it on the right
  versions.position.set(BOARD.x + BOARD.w / 2 - 0.5, BOARD.y - BOARD.h / 2 - 0.16, BOARD.z)
  scene.add(versions)
  const drawingNote = sheet(1.4, 0.16)
  drawingNote.position.set(BOARD.x - BOARD.w / 2 + 0.7, BOARD.y - BOARD.h / 2 - 0.16, BOARD.z)
  scene.add(drawingNote)

  // A drawing waiting for your yes, to the right of the board, turned towards you.
  const proposal = new THREE.Group()
  proposal.position.set(PROPOSAL.x, PROPOSAL.y, PROPOSAL.z)
  proposal.lookAt(0, PROPOSAL.y, 0)
  const propFrame = sheet(PROPOSAL.w + 0.06, PROPOSAL.h + 0.06, null, { color: C(COLORS.amber), transparent: false })
  propFrame.position.z = -0.01
  const propBoard = sheet(PROPOSAL.w, PROPOSAL.h)
  const propTitle = sheet(PROPOSAL.w, 0.2)
  propTitle.position.y = PROPOSAL.h / 2 + 0.16
  const putUp = button('Put it up', COLORS.mint, () => act({ action: 'apply' }))
  putUp.position.set(PROPOSAL.w / 4, -PROPOSAL.h / 2 - 0.16, 0)
  const leaveIt = button('Leave it', COLORS.dim, () => act({ action: 'reject' }))
  leaveIt.position.set(-PROPOSAL.w / 4, -PROPOSAL.h / 2 - 0.16, 0)
  proposal.add(propFrame, propBoard, propTitle, putUp, leaveIt)
  proposal.visible = false
  scene.add(proposal)

  // The caption, low in front of you, tilted up to your eyes; it goes with you when you walk.
  const caption = sheet(CAPTION.w, CAPTION.h)
  caption.position.set(CAPTION.x, CAPTION.y, CAPTION.z)
  caption.lookAt(0, EYE, 0)
  rig.add(caption)

  // Leave VR, by your right hand, wherever you are.
  const leave = button('Leave VR', COLORS.coral, () => exitVR())
  leave.position.set(0.7, TABLE.top + 0.08, -0.46) // clear of the caption
  leave.lookAt(0, EYE, 0)
  leave.visible = false
  rig.add(leave)

  // ---------------------------------------------------------------- walking to the board
  let at = 0 // where you are, 0 your seat to 1 at the board
  let goal = 0 // where you are going
  let told = 0
  function walk(t) {
    goal = Math.min(1, Math.max(0, t))
  }

  // ---------------------------------------------------------------- the panel
  const people = new Map() // id → { group, card, glow, key, spot }
  function person(id) {
    if (people.has(id)) return people.get(id)
    const group = new THREE.Group()
    const glow = sheet(0.66, 1.0, null, { color: C(COLORS.cyan), opacity: 0 })
    glow.position.z = -0.01
    const face = sheet(0.56, 0.875)
    group.add(glow, face)
    scene.add(group)
    const p = { group, face, glow, key: '', y: 1.05 }
    people.set(id, p)
    return p
  }

  // ---------------------------------------------------------------- pointing
  function button(text, color, onPress) {
    const b = sheet(0.5, 0.14, label(text, { w: 512, h: 144, size: 60, color, edge: color }))
    b.userData.press = onPress
    b.userData.base = 1
    targets.push(b)
    return b
  }
  const raycaster = new THREE.Raycaster()
  const hitOf = (origin, dir) => {
    raycaster.set(origin, dir)
    const live = targets.filter((t) => t.visible && t.parent?.visible !== false)
    return raycaster.intersectObjects(live, false)[0] || null
  }
  function hover(list) {
    const next = new Set(list.filter(Boolean))
    for (const m of targets) {
      if (m.userData.board) continue // the board stays as it is: a button grows, a wall does not
      const on = next.has(m)
      m.scale.setScalar(on ? 1.08 : 1)
      m.material.opacity = on ? 1 : 0.9
    }
  }

  // In the headset: a ray from each controller. The trigger presses what it points at (the
  // board walks you to it), or else holds the microphone open like Hold to talk. The grip,
  // pointed at the board, walks you up to it, and anywhere once there, back to your seat;
  // held for a second, it sits you down at the table again.
  const controllers = [0, 1].map((i) => {
    const c = renderer.xr.getController(i)
    const ray = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]), new THREE.LineBasicMaterial({ color: COLORS.cyan, transparent: true, opacity: 0.7 }))
    ray.scale.z = 4
    c.add(ray)
    c.userData = { ray, talking: false, hit: null, stick: 0 }
    c.addEventListener('selectstart', () => {
      if (c.userData.hit) return c.userData.hit.object.userData.press()
      c.userData.talking = true
      talk(true)
    })
    c.addEventListener('selectend', () => {
      if (c.userData.talking) talk(false)
      c.userData.talking = false
    })
    c.addEventListener('squeezeend', () => (c.userData.held = 0))
    c.addEventListener('squeezestart', () => {
      c.userData.held = performance.now()
      if (goal > 0.5) walk(0)
      else if (c.userData.hit?.object.userData.board) walk(1)
    })
    c.addEventListener('connected', (e) => (c.userData.source = e.data))
    c.addEventListener('disconnected', () => (c.userData.source = null))
    seat.add(c)
    return c
  })

  // In a tab: drag to look around, click to press.
  let yaw = 0
  let pitch = -0.08
  let drag = null
  const el = renderer.domElement
  const pointer = new THREE.Vector2()
  const mouseHit = (e) => {
    const r = el.getBoundingClientRect()
    pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
    raycaster.setFromCamera(pointer, camera)
    const live = targets.filter((t) => t.visible && t.parent?.visible !== false)
    return raycaster.intersectObjects(live, false)[0] || null
  }
  el.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, yaw, pitch, moved: false }
    el.setPointerCapture(e.pointerId)
  })
  el.addEventListener('pointermove', (e) => {
    if (!drag) return hover([mouseHit(e)?.object])
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true
    yaw = drag.yaw + dx * 0.004
    pitch = Math.max(-1.2, Math.min(1.2, drag.pitch + dy * 0.004))
  })
  el.addEventListener('pointerup', (e) => {
    if (drag && !drag.moved) mouseHit(e)?.object.userData.press()
    drag = null
  })
  el.style.cursor = 'grab'
  // The wheel, W and S (or the arrows) walk you to the board and back.
  el.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      walk(goal - e.deltaY * 0.0012)
    },
    { passive: false }
  )
  el.tabIndex = 0
  el.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase()
    if (k === 'w' || k === 'arrowup') walk(goal + 0.15)
    else if (k === 's' || k === 'arrowdown') walk(goal - 0.15)
    else return
    e.preventDefault()
  })

  // ---------------------------------------------------------------- voices from their seats
  let audio = null
  let spotOf = () => ({ x: BOARD.x, y: BOARD.y, z: BOARD.z })
  function openSound() {
    if (audio) return
    audio = new AudioContext()
    const sink = speakerId()
    if (sink && audio.setSinkId) audio.setSinkId(sink).catch(() => {})
  }
  function startSound() {
    openSound()
    audio.resume()
    if (routed) return
    routed = true
    const back = routeVoice((el, who) => {
      const at = spotOf(who)
      const source = audio.createMediaElementSource(el)
      const pan = new PannerNode(audio, { panningModel: 'HRTF', distanceModel: 'inverse', refDistance: 1.2, rolloffFactor: 0.5, positionX: at.x, positionY: at.y, positionZ: at.z })
      source.connect(pan).connect(audio.destination)
      el.addEventListener('ended', () => source.disconnect(), { once: true })
      return true
    })
    unroute = () => {
      routed = false
      unroute = () => {}
      back()
    }
  }
  let routed = false
  let unroute = () => {}
  const ear = { p: new THREE.Vector3(), q: new THREE.Quaternion(), f: new THREE.Vector3(), u: new THREE.Vector3() }
  function listen(cam) {
    if (!audio) return
    cam.matrixWorld.decompose(ear.p, ear.q, ear.f.set(1, 1, 1))
    ear.f.set(0, 0, -1).applyQuaternion(ear.q)
    ear.u.set(0, 1, 0).applyQuaternion(ear.q)
    const L = audio.listener
    if (L.positionX) {
      const t = audio.currentTime
      L.positionX.setTargetAtTime(ear.p.x, t, 0.02)
      L.positionY.setTargetAtTime(ear.p.y, t, 0.02)
      L.positionZ.setTargetAtTime(ear.p.z, t, 0.02)
      L.forwardX.setTargetAtTime(ear.f.x, t, 0.02)
      L.forwardY.setTargetAtTime(ear.f.y, t, 0.02)
      L.forwardZ.setTargetAtTime(ear.f.z, t, 0.02)
      L.upX.setTargetAtTime(ear.u.x, t, 0.02)
      L.upY.setTargetAtTime(ear.u.y, t, 0.02)
      L.upZ.setTargetAtTime(ear.u.z, t, 0.02)
    } else {
      L.setPosition(ear.p.x, ear.p.y, ear.p.z)
      L.setOrientation(ear.f.x, ear.f.y, ear.f.z, ear.u.x, ear.u.y, ear.u.z)
    }
  }

  // ---------------------------------------------------------------- what the room shows
  let keys = {}
  let showing = { speaking: null, thinking: new Set() }
  let shownBoard = null
  const changed = (k, v) => {
    const s = JSON.stringify(v)
    if (keys[k] === s) return false
    keys[k] = s
    return true
  }
  // Paints arrive out of order: only the newest for each surface is used.
  const latest = {}
  const paint = (k, promise, put) => {
    const n = (latest[k] = (latest[k] || 0) + 1)
    promise.then((t) => (latest[k] === n ? put(t) : t.dispose()))
  }

  /**
   * view: { s (the session), members [{ id, name, role, face }]: those in the room,
   *         speaker, names }
   */
  let last = null
  // Text painted before the app's fonts arrive would keep the fallback: paint it all again once they have.
  document.fonts?.ready.then(() => {
    if (!last || gone) return
    keys = {}
    update(last)
  })

  function update(view) {
    last = view
    const { s, members, speaker, names } = view
    const ids = members.map((m) => m.id)
    spotOf = (who) => voiceSpot(who, ids)
    const busy = s.busy?.who
    const drawingBy = s.drawing?.by

    // Those in the room, the chair among them: a card each, re-painted when what it says changes.
    const spots = seats(members.length)
    const everyone = members.map((m, i) => ({ ...m, seat: spots[i] }))
    for (const id of people.keys()) if (!everyone.some((m) => m.id === id)) {
      const p = people.get(id)
      scene.remove(p.group)
      people.delete(id)
    }
    showing = { speaking: speaker, thinking: new Set([busy, drawingBy].filter(Boolean)) }
    for (const m of everyone) {
      const p = person(m.id)
      p.group.position.set(m.seat.x, 0, m.seat.z)
      const speaking = speaker === m.id
      const thinking = showing.thinking.has(m.id)
      const status = speaking ? 'Speaking' : thinking ? (drawingBy === m.id ? 'Drawing…' : 'Thinking…') : 'Listening'
      const look = { face: m.face, name: m.name, role: m.role, status, tone: speaking ? 'cyan' : thinking ? 'amber' : '' }
      if (changed(`card ${m.id}`, look)) paint(`card ${m.id}`, card(look), (t) => setMap(p.face, t, renderer))
    }

    // The board: the one shown (or the stories), its version, the other boards' titles.
    const stories = s.shown === 'stories' && s.stories
    const shown = stories ? null : s.boards.find((b) => b.id === s.shown) || s.boards.at(-1) || null
    shownBoard = shown
    const html = stories ? storiesSvg(s.stories.items, { wrapped: s.stories.wrapped, epic: s.stories.epic }) : shown?.html || ''
    if (changed('board', [stories ? 'stories' : shown?.id, shown?.at, html.length, html.slice(0, 200)])) paint('board', paintBoard(html, { empty: s.drawing ? 'The first board is being drawn…' : 'Nothing on the board yet.' }), (t) => setMap(boardMesh, t, renderer))
    const tabList = [...s.boards.map((b) => ({ id: b.id, title: b.title })), ...(s.stories ? [{ id: 'stories', title: `Stories (${s.stories.items.length})` }] : [])]
    const on = stories ? 'stories' : shown?.id
    if (changed('tabs', [tabList, on])) {
      clear(tabs)
      const w = Math.min(1.3, (BOARD.w + 0.4) / Math.max(1, tabList.length) - 0.06)
      tabList.forEach((b, i) => {
        const lit = b.id === on
        const t = sheet(w, 0.16, label(b.title, { w: 768, h: 96, size: 44, color: lit ? COLORS.cyan : COLORS.dim, edge: lit ? COLORS.cyan : COLORS.line, bg: lit ? '#0E2440' : COLORS.panel }))
        t.position.x = (i - (tabList.length - 1) / 2) * (w + 0.06)
        t.userData.press = () => act({ action: 'show', board: b.id })
        targets.push(t)
        tabs.add(t)
      })
    }
    if (changed('versions', [shown?.id, shown?.at, shown?.versions])) {
      clear(versions)
      if (shown && shown.versions > 1) {
        const text = sheet(0.6, 0.13, label(`version ${shown.at + 1} of ${shown.versions}`, { w: 512, h: 112, size: 40, color: COLORS.dim, bg: '', mono: true }))
        const back = arrow('‹', shown.at > 0, () => act({ action: 'version', board: shown.id, version: shown.at - 1 }))
        const on = arrow('›', shown.at < shown.versions - 1, () => act({ action: 'version', board: shown.id, version: shown.at + 1 }))
        back.position.x = -0.4
        on.position.x = 0.4
        versions.add(back, text, on)
      }
    }
    if (changed('drawing', s.drawing?.title || '')) {
      drawingNote.visible = Boolean(s.drawing)
      if (s.drawing) setMap(drawingNote, label(`Drawing "${s.drawing.title}"…`, { w: 1400, h: 160, size: 56, color: COLORS.amber, bg: '', align: 'left' }))
    }

    // A drawing waiting for your yes.
    proposal.visible = Boolean(s.proposal)
    if (s.proposal && changed('proposal', [s.proposal.id, s.proposal.html.length])) {
      paint('proposal', paintBoard(s.proposal.html, { w: 1536, h: 864 }), (t) => setMap(propBoard, t, renderer))
      setMap(propTitle, label(`Waiting for your yes: ${s.proposal.title}`, { w: 1536, h: 160, size: 52, color: COLORS.amber, bg: '' }))
    }

    // The caption.
    const line = captionOf(s.messages, speaker, names)
    if (changed('caption', line)) setMap(caption, label(line.text, { w: 1700, h: 300, size: 50, lines: 3, who: line.who, whoColor: line.you ? COLORS.amber : COLORS.cyan, align: 'left', bg: 'rgba(10,17,30,0.92)' }))
  }

  function arrow(ch, live, press) {
    const a = sheet(0.14, 0.14, label(ch, { w: 128, h: 128, size: 80, color: live ? COLORS.text : COLORS.line, edge: live ? COLORS.line : '' }))
    if (live) {
      a.userData.press = press
      targets.push(a)
    }
    return a
  }

  function clear(group) {
    for (const child of [...group.children]) {
      const at = targets.indexOf(child)
      if (at >= 0) targets.splice(at, 1)
      child.material.map?.dispose()
      child.material.dispose()
      child.geometry.dispose()
      group.remove(child)
    }
  }

  // ---------------------------------------------------------------- sitting you at the table
  const SETTLE = 20000 // ms after going in: time to put the headset on
  let settle = null // { until, at (seated for this head), last, since (still from) }
  const look = new THREE.Vector3()
  function sitDown() {
    look.set(0, 0, -1).applyQuaternion(camera.quaternion)
    const to = seatFor(camera.position, Math.atan2(-look.x, -look.z), EYE)
    seat.position.set(to.x, to.y, to.z)
    seat.rotation.y = to.turn
  }
  const settleIn = () => (settle = { until: performance.now() + SETTLE, frames: 0, at: null, last: new THREE.Vector3(), since: 0 })
  /** Seats you as you go in, and again if the headset was put on, or moved, only after that. */
  function settling(now) {
    // The first frames still have the page's own camera, not your head.
    if (!settle || ++settle.frames < 4) return
    const head = camera.position
    if (!settle.at) {
      sitDown()
      settle.at = head.clone()
    }
    if (head.distanceTo(settle.last) > 0.04) {
      settle.last.copy(head)
      settle.since = now
    } else if (now - settle.since > 700 && head.distanceTo(settle.at) > 0.2) {
      sitDown()
      settle.at.copy(head)
    }
    if (now > settle.until) settle = null
  }

  // ---------------------------------------------------------------- each frame
  const started = performance.now()
  const m4 = new THREE.Matrix4()
  const origin = new THREE.Vector3()
  const dir = new THREE.Vector3()
  const head = new THREE.Vector3()
  let before = performance.now()
  function frame() {
    const nowMs = performance.now()
    const t = (nowMs - started) / 1000
    const dt = Math.min(0.1, (nowMs - before) / 1000)
    before = nowMs
    const xr = renderer.xr.isPresenting
    if (!xr) camera.rotation.set(pitch, yaw, 0, 'YXZ')

    // Walking: an easy glide to where you are going.
    if (Math.abs(goal - at) > 0.001) {
      at += (goal - at) * Math.min(1, dt * 4)
      if (Math.abs(goal - at) < 0.002) at = goal
      const w = walkAt(at)
      rig.position.set(w.x, 0, w.z)
      if (!xr) camera.position.y = EYE + w.rise
      const side = at > 0.5 ? 1 : 0
      if (side !== told) {
        told = side
        walked(at)
      }
    }
    const cam = xr ? renderer.xr.getCamera() : camera
    cam.getWorldPosition(head)

    // Cards turn to you; the one speaking glows and moves a little, the thinking one pulses amber.
    for (const [id, p] of people) {
      const speaking = showing.speaking === id
      const thinking = showing.thinking.has(id)
      p.group.position.y = p.y + (speaking ? Math.sin(t * 7) * 0.012 : 0)
      p.group.rotation.y = Math.atan2(head.x - p.group.position.x, head.z - p.group.position.z)
      p.glow.material.color.set(speaking ? COLORS.cyan : COLORS.amber)
      p.glow.material.opacity = speaking ? 0.35 + Math.sin(t * 5) * 0.12 : thinking ? 0.18 + Math.sin(t * 3) * 0.1 : 0
      // Walked up to the board, those you passed would stand in front of it: they fade, and still speak from their seats.
      const passed = at > 0.3 && p.group.position.z < rig.position.z
      p.face.material.opacity = passed ? 0.15 : 1
      if (passed) p.glow.material.opacity *= 0.3
    }
    drawingNote.material.opacity = 0.6 + Math.sin(t * 4) * 0.4

    if (xr) {
      settling(nowMs)
      const pointed = []
      for (const c of controllers) {
        if (c.userData.held && nowMs - c.userData.held > 1000) {
          c.userData.held = 0
          sitDown()
        }
        m4.identity().extractRotation(c.matrixWorld)
        origin.setFromMatrixPosition(c.matrixWorld)
        dir.set(0, 0, -1).applyMatrix4(m4)
        const hit = hitOf(origin, dir)
        c.userData.hit = hit
        c.userData.ray.scale.z = hit ? hit.distance : 4
        pointed.push(hit?.object)
        // The thumbstick: forward and back walk you to the board and back, left and right step through the board's versions.
        const axes = c.userData.source?.gamepad?.axes || []
        const y = axes[3] ?? axes[1] ?? 0
        if (Math.abs(y) > 0.3) {
          goal = Math.min(1, Math.max(0, goal - y * dt * 0.6))
          at = goal // the stick moves you directly, with no glide behind it
          const w = walkAt(at)
          rig.position.set(w.x, 0, w.z)
        }
        const x = axes[2] ?? axes[0] ?? 0
        if (Math.abs(x) < 0.3) c.userData.stick = 0
        else if (!c.userData.stick && shownBoard && shownBoard.versions > 1) {
          c.userData.stick = Math.sign(x)
          const v = shownBoard.at + c.userData.stick
          if (v >= 0 && v < shownBoard.versions) act({ action: 'version', board: shownBoard.id, version: v })
        }
      }
      hover(pointed)
    }
    listen(cam)
    renderer.render(scene, camera)
  }
  // Resting, the room is kept but not drawn, and voices play as they do on the flat screen.
  let awake = false
  function wake() {
    if (awake || gone) return
    awake = true
    before = performance.now()
    renderer.setAnimationLoop(frame)
  }
  function rest() {
    if (!awake || renderer.xr.isPresenting) return
    awake = false
    renderer.setAnimationLoop(null)
    unroute()
  }

  /**
   * Everything slow about going in, done ahead: the sound, the shaders for the headset's
   * own kind of picture, and telling the browser this canvas is for a headset.
   */
  let ready = null
  function prepare() {
    return (ready ||= (async () => {
      try {
        await renderer.getContext().makeXRCompatible?.()
      } catch {
        /* entering VR asks again and says what is wrong */
      }
      if (gone) return
      // three builds a different shader for a headset's picture than for the page's.
      const eye = new THREE.WebGLRenderTarget(4, 4, { colorSpace: THREE.SRGBColorSpace })
      eye.isXRRenderTarget = true
      // Everything counts, also what is hidden or out of view now.
      const all = []
      scene.traverse((o) => all.push([o, o.visible, o.frustumCulled]))
      const draw = (fn) => {
        for (const [o] of all) Object.assign(o, { visible: true, frustumCulled: false })
        const was = renderer.getRenderTarget()
        renderer.setRenderTarget(eye)
        const out = fn()
        renderer.setRenderTarget(was)
        for (const [o, visible, frustumCulled] of all) Object.assign(o, { visible, frustumCulled })
        return out
      }
      await draw(() => renderer.compileAsync(scene, camera))
      if (gone) return
      draw(() => renderer.render(scene, camera)) // the first use of a shader is slow too
      eye.dispose()
      if (gone) return
      openSound()
    })())
  }

  // ---------------------------------------------------------------- size, VR, the end
  const fit = () => {
    if (renderer.xr.isPresenting) return
    const w = host.clientWidth || 1
    const h = host.clientHeight || 1
    renderer.setSize(w, h, false)
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  const sizer = new ResizeObserver(fit)
  sizer.observe(host)
  fit()

  /**
   * three.js draws through XR layers whenever the browser knows them. A session that was
   * not granted them takes such a layer without a word and then never asks for a frame, so
   * for that session layers are hidden and three draws the older way, which always works.
   */
  async function startOn(session) {
    const binding = globalThis.XRWebGLBinding?.prototype
    const layers = binding && Object.getOwnPropertyDescriptor(binding, 'createProjectionLayer')
    if (!layers || session.enabledFeatures?.includes('layers')) return renderer.xr.setSession(session)
    delete binding.createProjectionLayer
    try {
      await renderer.xr.setSession(session)
    } finally {
      Object.defineProperty(binding, 'createProjectionLayer', layers)
    }
  }

  /**
   * Goes into the headset. Call it straight from a click or a controller press: the
   * browser opens a headset session only in answer to one.
   */
  function enterVR() {
    wake()
    const asking = navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'layers'] })
    startSound()
    return asking.then(async (session) => {
      session.addEventListener('end', () => {
        leave.visible = false
        settle = null
        seat.position.set(0, 0, 0)
        seat.rotation.y = 0
        camera.position.set(0, EYE + walkAt(at).rise, 0)
        fit()
        left()
      })
      try {
        settleIn()
        let hidden = false
        session.addEventListener('visibilitychange', () => {
          if (session.visibilityState === 'visible' && hidden) settleIn() // the headset was off
          hidden = session.visibilityState === 'hidden'
        })
        await startOn(session)
      } catch (error) {
        await session.end().catch(() => {}) // else the headset waits for a picture that never comes
        throw error
      }
      leave.visible = true
    })
  }

  function exitVR() {
    renderer.xr.getSession()?.end()
  }

  return {
    update,
    prepare,
    enterVR,
    exitVR,
    wake,
    rest,
    /** Walks you to the board (1) or back to your seat (0), or anywhere between. */
    walk,
    /** Starts the voices from their seats in a tab, after a click. */
    sound: startSound,
    get presenting() {
      return renderer.xr.isPresenting
    },
    dispose() {
      if (gone) return
      gone = true
      exitVR()
      unroute()
      audio?.close()
      sizer.disconnect()
      renderer.setAnimationLoop(null)
      scene.traverse((o) => {
        o.geometry?.dispose()
        o.material?.map?.dispose()
        o.material?.dispose()
      })
      renderer.dispose()
      renderer.domElement.remove()
    }
  }
}
