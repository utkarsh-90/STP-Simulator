import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  classicStateAt,
  FULL_CONVERGENCE_S,
  portKey,
  runSTP,
  type ClassicPortState,
  type PortState,
  type PortStateInfo,
  type STPResult,
} from './stp'
import { buildScenario, SCENARIOS, type Scenario } from './scenarios'
import type { Link, Switch } from './types'

type Mode = 'idle' | 'place-switch' | 'add-link' | 'break-link'

// "CHANGED" badge lifetime after a reconvergence.
const CHANGE_HIGHLIGHT_MS = 5000
// Toast lifetime.
const NOTIFICATION_MS = 4500

type PortChange = {
  swId: string
  swLabel: string
  portName: string
  from: string
  to: string
}

type Notification = { id: string; message: string }

function roleLabel(state: PortState | undefined): string {
  if (!state) return 'No Link'
  if (state === 'root') return 'Root Port'
  if (state === 'designated') return 'Designated'
  return 'Blocked'
}

// Diff two STP results, returning every port whose role flipped. Ports
// that vanished or appeared are treated as transitioning from/to "No Link".
function diffPortStates(
  prev: STPResult | null,
  next: STPResult | null,
  switches: Switch[],
): PortChange[] {
  const changes: PortChange[] = []
  if (!prev || !next) return changes
  const keys = new Set<string>([
    ...Object.keys(prev.portStates),
    ...Object.keys(next.portStates),
  ])
  for (const key of keys) {
    const before = prev.portStates[key]
    const after = next.portStates[key]
    const beforeRole = roleLabel(before?.state)
    const afterRole = roleLabel(after?.state)
    if (beforeRole === afterRole) continue
    const [swId, portName] = key.split(':')
    const sw = switches.find(s => s.id === swId)
    if (!sw) continue
    changes.push({
      swId,
      swLabel: sw.label,
      portName,
      from: beforeRole,
      to: afterRole,
    })
  }
  changes.sort((a, b) => {
    const s = a.swLabel.localeCompare(b.swLabel, undefined, { numeric: true })
    if (s !== 0) return s
    return a.portName.localeCompare(b.portName, undefined, { numeric: true })
  })
  return changes
}

// True if every switch is reachable from every other switch.
function isConnected(switches: Switch[], links: Link[]): boolean {
  if (switches.length <= 1) return true
  const adj = new Map<string, string[]>()
  for (const sw of switches) adj.set(sw.id, [])
  for (const l of links) {
    adj.get(l.switch1Id)?.push(l.switch2Id)
    adj.get(l.switch2Id)?.push(l.switch1Id)
  }
  const seen = new Set<string>([switches[0].id])
  const queue = [switches[0].id]
  while (queue.length) {
    const cur = queue.shift()!
    for (const n of adj.get(cur) ?? []) {
      if (!seen.has(n)) {
        seen.add(n)
        queue.push(n)
      }
    }
  }
  return seen.size === switches.length
}

// Standard 802.1D priority values, in steps of 4096.
const PRIORITY_OPTIONS = [0, 4096, 8192, 16384, 32768, 40960, 49152, 57344, 61440]
const DEFAULT_PRIORITY = 32768

// Cisco default port costs by link bandwidth.
const COST_OPTIONS = [
  { label: '10 Gbps', value: 2 },
  { label: '1 Gbps', value: 4 },
  { label: '100 Mbps', value: 19 },
  { label: '10 Mbps', value: 100 },
]
const DEFAULT_COST = 19

// Half-extents of the switch box, used to clip link endpoints to the box edge.
const SW_HALF_W = 80
const SW_HALF_H = 38

const TOTAL_STEPS = 4
const STEP_TITLES: Record<number, string> = {
  1: 'Initial State',
  2: 'Root Bridge Election',
  3: 'Root Port Selection',
  4: 'Designated and Blocked Ports',
}

function randomMac(): string {
  const parts: string[] = []
  for (let i = 0; i < 6; i++) {
    const byte = Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase()
    parts.push(byte)
  }
  return parts.join(':')
}

type Pt = { x: number; y: number }

// Where the segment from `from` toward `to` exits `from`'s bounding box.
function edgePoint(from: Pt, to: Pt): Pt {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (dx === 0 && dy === 0) return { x: from.x, y: from.y }
  const tx = Math.abs(dx) > 0 ? SW_HALF_W / Math.abs(dx) : Infinity
  const ty = Math.abs(dy) > 0 ? SW_HALF_H / Math.abs(dy) : Infinity
  const t = Math.min(tx, ty, 1)
  return { x: from.x + dx * t, y: from.y + dy * t }
}

function midPt(a: Pt, b: Pt): Pt {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function roleVisible(
  info: PortStateInfo | undefined,
  show: 'none' | 'root-only' | 'all',
): boolean {
  if (!info) return false
  if (show === 'none') return false
  if (show === 'all') return true
  return info.state === 'root'
}

// "via" cost on a port: neighbor's cost-to-root + this link's cost.
// Null for the root bridge itself or when the neighbor is unreachable.
function viaCostFor(
  swId: string,
  _portName: string,
  linkCost: number,
  neighborId: string,
  result: STPResult | null,
  costToRoot: Map<string, number>,
): string | null {
  if (!result) return null
  if (swId === result.rootSwitchId) return null
  const nc = costToRoot.get(neighborId)
  if (nc === undefined) return null
  return `${nc} + ${linkCost} = ${nc + linkCost}`
}

function App() {
  const [switches, setSwitches] = useState<Switch[]>([])
  const [links, setLinks] = useState<Link[]>([])
  const [mode, setMode] = useState<Mode>('idle')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null)

  // First switch picked in add-link mode. Null = waiting for the first pick.
  const [linkSourceId, setLinkSourceId] = useState<string | null>(null)
  // Cursor position used to draw the rubber-band preview in add-link mode.
  const [previewPt, setPreviewPt] = useState<Pt | null>(null)

  // STP output. `stpInfo` is a fallback message when the topology can't run.
  const [stpResult, setStpResult] = useState<STPResult | null>(null)
  const [stpInfo, setStpInfo] = useState<string | null>(null)

  // Walkthrough: 0 = not active, 1..TOTAL_STEPS = active step.
  const [stepModeEnabled, setStepModeEnabled] = useState(false)
  const [currentStep, setCurrentStep] = useState(0)

  const [activeTab, setActiveTab] = useState<'details' | 'bpdu'>('details')

  // Classic-state port transition timer.
  const [transitionsEnabled, setTransitionsEnabled] = useState(false)
  const [transitionElapsed, setTransitionElapsed] = useState(0)
  const [transitionSpeed, setTransitionSpeed] = useState<1 | 5 | 10 | 20>(1)
  const [transitionRunning, setTransitionRunning] = useState(false)

  // Link-failure state. failedLinkIds is ordered (oldest first) so the toolbar
  // can restore the most recent break first.
  const [failedLinkIds, setFailedLinkIds] = useState<string[]>([])
  const [hoveredLinkId, setHoveredLinkId] = useState<string | null>(null)
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [portChanges, setPortChanges] = useState<PortChange[] | null>(null)
  const [changedPortKeys, setChangedPortKeys] = useState<Set<string>>(
    () => new Set(),
  )
  const [changeLogTitle, setChangeLogTitle] = useState<string | null>(null)
  const [rootChanged, setRootChanged] = useState<{
    fromLabel: string
    toLabel: string
  } | null>(null)

  // Preset-scenario banner. The skip-flag prevents the topology-change effect
  // from wiping the STP result that loadScenario just computed.
  const [scenarioInfo, setScenarioInfo] = useState<string | null>(null)
  const skipNextTopologyResetRef = useRef(false)

  // Canvas pan/zoom. Switches are stored in world coords; this transform
  // converts world to screen.
  const [view, setView] = useState<{ x: number; y: number; scale: number }>({
    x: 0,
    y: 0,
    scale: 1,
  })

  const canvasRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const nextSwitchIdRef = useRef(1)
  const nextLinkIdRef = useRef(1)
  const changeHighlightTimerRef = useRef<number | null>(null)

  // In-flight switch drag, used to distinguish a click from a drag.
  const dragRef = useRef<{
    id: string
    offsetX: number
    offsetY: number
    moved: boolean
  } | null>(null)

  // In-flight canvas pan.
  const panRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    startViewX: number
    startViewY: number
    moved: boolean
  } | null>(null)
  const [isPanning, setIsPanning] = useState(false)

  // Mirrors of state/callbacks for the keydown handler so we can bind it once.
  const selectedIdRef = useRef<string | null>(null)
  const selectedLinkIdRef = useRef<string | null>(null)
  const currentStepRef = useRef(0)
  const inStepModeRef = useRef(false)
  const gotoStepRef = useRef<(n: number) => void>(() => {})
  const handleRunStpRef = useRef<() => void>(() => {})
  const deleteSwitchRef = useRef<(id: string) => void>(() => {})
  const deleteLinkRef = useRef<(id: string) => void>(() => {})

  useEffect(() => {
    selectedIdRef.current = selectedId
    selectedLinkIdRef.current = selectedLinkId
  }, [selectedId, selectedLinkId])

  function clientToWorld(clientX: number, clientY: number): Pt | null {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return null
    return {
      x: (clientX - rect.left - view.x) / view.scale,
      y: (clientY - rect.top - view.y) / view.scale,
    }
  }

  // Keyboard shortcuts. Suppressed while focus is on a form control.
  //   Esc - cancel mode / clear selection
  //   S / L - toggle add-switch / add-link
  //   R - run STP
  //   Delete / Backspace - remove the selected switch or link
  //   ← / → - step through the walkthrough
  useEffect(() => {
    function isEditableTarget(t: EventTarget | null): boolean {
      if (!(t instanceof HTMLElement)) return false
      const tag = t.tagName
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        t.isContentEditable
      )
    }
    function onKey(e: KeyboardEvent) {
      if (isEditableTarget(e.target)) return
      if (e.key === 'Escape') {
        setMode('idle')
        setSelectedId(null)
        setSelectedLinkId(null)
        setLinkSourceId(null)
        setPreviewPt(null)
        setHoveredLinkId(null)
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const k = e.key.toLowerCase()
      if (k === 's') {
        e.preventDefault()
        setMode(m => (m === 'place-switch' ? 'idle' : 'place-switch'))
        setLinkSourceId(null)
        setPreviewPt(null)
      } else if (k === 'l') {
        e.preventDefault()
        setMode(m => {
          if (m === 'add-link') {
            setLinkSourceId(null)
            setPreviewPt(null)
            return 'idle'
          }
          setLinkSourceId(null)
          setSelectedId(null)
          setSelectedLinkId(null)
          return 'add-link'
        })
      } else if (k === 'r') {
        e.preventDefault()
        handleRunStpRef.current()
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        const sId = selectedIdRef.current
        const lId = selectedLinkIdRef.current
        if (sId) {
          e.preventDefault()
          deleteSwitchRef.current(sId)
        } else if (lId) {
          e.preventDefault()
          deleteLinkRef.current(lId)
        }
      } else if (e.key === 'ArrowRight') {
        if (inStepModeRef.current) {
          e.preventDefault()
          gotoStepRef.current(currentStepRef.current + 1)
        }
      } else if (e.key === 'ArrowLeft') {
        if (inStepModeRef.current) {
          e.preventDefault()
          gotoStepRef.current(currentStepRef.current - 1)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    return () => {
      if (changeHighlightTimerRef.current !== null) {
        window.clearTimeout(changeHighlightTimerRef.current)
      }
    }
  }, [])

  // Convergence timer. 10 ticks per real second; each tick advances simulated
  // time by 0.1s * speed. Caps at FULL_CONVERGENCE_S.
  useEffect(() => {
    if (!transitionsEnabled || !transitionRunning) return
    const id = window.setInterval(() => {
      setTransitionElapsed(prev => {
        const next = prev + 0.1 * transitionSpeed
        return next >= FULL_CONVERGENCE_S ? FULL_CONVERGENCE_S : next
      })
    }, 100)
    return () => window.clearInterval(id)
  }, [transitionsEnabled, transitionRunning, transitionSpeed])

  // Auto-stop once the timer hits the cap.
  useEffect(() => {
    if (transitionElapsed >= FULL_CONVERGENCE_S && transitionRunning) {
      setTransitionRunning(false)
    }
  }, [transitionElapsed, transitionRunning])

  function handleCanvasClick(e: React.MouseEvent<HTMLDivElement>) {
    // Swallow the click that fires at the end of a pan gesture.
    if (panSuppressClickRef.current) {
      panSuppressClickRef.current = false
      return
    }
    if (mode === 'place-switch') {
      const world = clientToWorld(e.clientX, e.clientY)
      if (!world) return
      const n = nextSwitchIdRef.current++
      const newSwitch: Switch = {
        id: `sw-${n}`,
        label: `SW${n}`,
        x: world.x,
        y: world.y,
        priority: DEFAULT_PRIORITY,
        mac: randomMac(),
        nextPort: 1,
      }
      setSwitches(prev => [...prev, newSwitch])
      setMode('idle')
      return
    }

    if (mode === 'add-link') {
      // Empty-canvas click cancels the in-progress pick but keeps link mode on.
      setLinkSourceId(null)
      setPreviewPt(null)
      return
    }

    setSelectedId(null)
    setSelectedLinkId(null)
  }

  function handleCanvasMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    if (mode !== 'add-link' || !linkSourceId) return
    const world = clientToWorld(e.clientX, e.clientY)
    if (!world) return
    setPreviewPt(world)
  }

  // Set true at the end of a pan that moved; the next click drops it.
  const panSuppressClickRef = useRef(false)

  function handleCanvasPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    // Switches and links stopPropagation, so we only get empty-canvas presses.
    if (e.target !== e.currentTarget) return
    if (e.button !== 0) return
    if (mode !== 'idle') return
    panRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewX: view.x,
      startViewY: view.y,
      moved: false,
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // capture may fail on some pointer types; harmless
    }
  }

  function handleCanvasPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const pan = panRef.current
    if (pan && pan.pointerId === e.pointerId) {
      const dx = e.clientX - pan.startClientX
      const dy = e.clientY - pan.startClientY
      if (!pan.moved && Math.hypot(dx, dy) > 3) {
        pan.moved = true
        setIsPanning(true)
      }
      if (pan.moved) {
        setView(v => ({ ...v, x: pan.startViewX + dx, y: pan.startViewY + dy }))
      }
    }
  }

  function handleCanvasPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const pan = panRef.current
    if (pan && pan.pointerId === e.pointerId) {
      if (pan.moved) panSuppressClickRef.current = true
      panRef.current = null
      setIsPanning(false)
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        // already released
      }
    }
  }

  function resetView() {
    setView({ x: 0, y: 0, scale: 1 })
  }

  function zoomBy(factor: number, anchorClientX?: number, anchorClientY?: number) {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    const px =
      anchorClientX !== undefined ? anchorClientX - rect.left : rect.width / 2
    const py =
      anchorClientY !== undefined ? anchorClientY - rect.top : rect.height / 2
    setView(prev => {
      const next = Math.min(3, Math.max(0.3, prev.scale * factor))
      const realFactor = next / prev.scale
      return {
        scale: next,
        x: px - realFactor * (px - prev.x),
        y: py - realFactor * (py - prev.y),
      }
    })
  }

  // Wheel zoom. Attached natively so we can call preventDefault — React's
  // onWheel listener is passive and would just scroll the page.
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    function onWheel(e: WheelEvent) {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1
      zoomBy(factor, e.clientX, e.clientY)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  function handleSwitchPointerDown(
    e: React.PointerEvent<HTMLDivElement>,
    sw: Switch,
  ) {
    e.stopPropagation()
    // In link mode the switch acts purely as a click target; no drag.
    if (mode === 'add-link') return

    const world = clientToWorld(e.clientX, e.clientY)
    if (!world) return

    dragRef.current = {
      id: sw.id,
      offsetX: world.x - sw.x,
      offsetY: world.y - sw.y,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function handleSwitchPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag) return
    const world = clientToWorld(e.clientX, e.clientY)
    if (!world) return

    const nextX = world.x - drag.offsetX
    const nextY = world.y - drag.offsetY

    if (!drag.moved) {
      const dx = nextX - (switches.find(s => s.id === drag.id)?.x ?? nextX)
      const dy = nextY - (switches.find(s => s.id === drag.id)?.y ?? nextY)
      if (Math.hypot(dx, dy) > 3) drag.moved = true
    }

    setSwitches(prev =>
      prev.map(s => (s.id === drag.id ? { ...s, x: nextX, y: nextY } : s)),
    )
  }

  function handleSwitchPointerUp(
    e: React.PointerEvent<HTMLDivElement>,
    sw: Switch,
  ) {
    const drag = dragRef.current
    dragRef.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // capture may already have been released; ignore
    }

    // In link mode, onClick handles the pick logic.
    if (mode === 'add-link') return

    if (drag && !drag.moved) {
      setSelectedId(prev => (prev === sw.id ? null : sw.id))
      setSelectedLinkId(null)
    }
  }

  function handleSwitchClick(
    e: React.MouseEvent<HTMLDivElement>,
    sw: Switch,
  ) {
    e.stopPropagation()
    if (mode !== 'add-link') return

    if (!linkSourceId) {
      setLinkSourceId(sw.id)
      return
    }
    if (linkSourceId === sw.id) {
      // Clicking the same switch again cancels the in-progress pick.
      setLinkSourceId(null)
      return
    }
    createLink(linkSourceId, sw.id)
    setLinkSourceId(null)
    setPreviewPt(null)
    setMode('idle')
  }

  function createLink(aId: string, bId: string) {
    const a = switches.find(s => s.id === aId)
    const b = switches.find(s => s.id === bId)
    if (!a || !b) return

    const link: Link = {
      id: `lnk-${nextLinkIdRef.current++}`,
      switch1Id: aId,
      switch1Port: `Fa0/${a.nextPort}`,
      switch2Id: bId,
      switch2Port: `Fa0/${b.nextPort}`,
      cost: DEFAULT_COST,
    }
    setLinks(prev => [...prev, link])
    setSwitches(prev =>
      prev.map(s =>
        s.id === aId || s.id === bId ? { ...s, nextPort: s.nextPort + 1 } : s,
      ),
    )
  }

  function updateLinkCost(id: string, cost: number) {
    setLinks(prev => prev.map(l => (l.id === id ? { ...l, cost } : l)))
  }

  function updatePriority(id: string, priority: number) {
    setSwitches(prev => prev.map(s => (s.id === id ? { ...s, priority } : s)))
  }

  function reset() {
    setSwitches([])
    setLinks([])
    setSelectedId(null)
    setSelectedLinkId(null)
    setLinkSourceId(null)
    setPreviewPt(null)
    setMode('idle')
    setStpResult(null)
    setStpInfo(null)
    setFailedLinkIds([])
    setHoveredLinkId(null)
    setNotifications([])
    setPortChanges(null)
    setChangedPortKeys(new Set())
    setChangeLogTitle(null)
    setRootChanged(null)
    setTransitionElapsed(0)
    setTransitionRunning(false)
    setScenarioInfo(null)
    skipNextTopologyResetRef.current = false
    nextSwitchIdRef.current = 1
    nextLinkIdRef.current = 1
  }

  function clearStpResults() {
    setStpResult(null)
    setStpInfo(null)
    setCurrentStep(0)
    setPortChanges(null)
    setChangedPortKeys(new Set())
    setChangeLogTitle(null)
    setRootChanged(null)
    setTransitionElapsed(0)
    setTransitionRunning(false)
  }

  function deleteSwitch(id: string) {
    setSwitches(prev => prev.filter(s => s.id !== id))
    setLinks(prev => prev.filter(l => l.switch1Id !== id && l.switch2Id !== id))
    setFailedLinkIds(prev =>
      prev.filter(lid => {
        const l = links.find(x => x.id === lid)
        return l && l.switch1Id !== id && l.switch2Id !== id
      }),
    )
    if (selectedId === id) setSelectedId(null)
  }

  function deleteLink(id: string) {
    setLinks(prev => prev.filter(l => l.id !== id))
    setFailedLinkIds(prev => prev.filter(lid => lid !== id))
    if (selectedLinkId === id) setSelectedLinkId(null)
  }

  function exportTopology() {
    const payload = {
      version: 1,
      app: 'stp-simulator',
      savedAt: new Date().toISOString(),
      switches,
      links,
      failedLinkIds,
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    a.download = `stp-topology-${stamp}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    pushNotification(`Exported ${switches.length} switches and ${links.length} links`)
  }

  function importTopology(text: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      pushNotification('Import failed: file is not valid JSON')
      return
    }
    if (!parsed || typeof parsed !== 'object') {
      pushNotification('Import failed: unexpected file shape')
      return
    }
    const obj = parsed as Record<string, unknown>
    const sws = obj.switches
    const lns = obj.links
    if (!Array.isArray(sws) || !Array.isArray(lns)) {
      pushNotification('Import failed: missing switches or links')
      return
    }
    const switchIds = new Set<string>()
    const importedSwitches: Switch[] = []
    for (const s of sws) {
      if (
        !s ||
        typeof s !== 'object' ||
        typeof (s as Switch).id !== 'string' ||
        typeof (s as Switch).label !== 'string' ||
        typeof (s as Switch).x !== 'number' ||
        typeof (s as Switch).y !== 'number' ||
        typeof (s as Switch).priority !== 'number' ||
        typeof (s as Switch).mac !== 'string'
      ) {
        pushNotification('Import failed: switch entry is malformed')
        return
      }
      const sw = s as Switch
      switchIds.add(sw.id)
      importedSwitches.push({
        id: sw.id,
        label: sw.label,
        x: sw.x,
        y: sw.y,
        priority: sw.priority,
        mac: sw.mac,
        nextPort: typeof sw.nextPort === 'number' ? sw.nextPort : 1,
      })
    }
    const importedLinks: Link[] = []
    for (const l of lns) {
      if (
        !l ||
        typeof l !== 'object' ||
        typeof (l as Link).id !== 'string' ||
        typeof (l as Link).switch1Id !== 'string' ||
        typeof (l as Link).switch2Id !== 'string' ||
        typeof (l as Link).switch1Port !== 'string' ||
        typeof (l as Link).switch2Port !== 'string' ||
        typeof (l as Link).cost !== 'number'
      ) {
        pushNotification('Import failed: link entry is malformed')
        return
      }
      const link = l as Link
      if (!switchIds.has(link.switch1Id) || !switchIds.has(link.switch2Id)) {
        pushNotification(`Import failed: link ${link.id} references unknown switch`)
        return
      }
      importedLinks.push({ ...link })
    }
    const failed = Array.isArray(obj.failedLinkIds)
      ? (obj.failedLinkIds as unknown[]).filter(
          (x): x is string =>
            typeof x === 'string' && importedLinks.some(l => l.id === x),
        )
      : []

    reset()
    setSwitches(importedSwitches)
    setLinks(importedLinks)
    setFailedLinkIds(failed)

    // Seed the id counters past whatever we just imported so newly added
    // switches/links don't collide with imported ids.
    const maxSwN = importedSwitches.reduce((m, s) => {
      const match = s.id.match(/sw-(\d+)$/)
      return match ? Math.max(m, Number(match[1])) : m
    }, 0)
    const maxLnN = importedLinks.reduce((m, l) => {
      const match = l.id.match(/lnk-(\d+)$/)
      return match ? Math.max(m, Number(match[1])) : m
    }, 0)
    nextSwitchIdRef.current = maxSwN + 1
    nextLinkIdRef.current = maxLnN + 1

    pushNotification(
      `Imported ${importedSwitches.length} switches and ${importedLinks.length} links`,
    )
  }

  function onImportFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      importTopology(text)
    }
    reader.onerror = () => pushNotification('Import failed: could not read file')
    reader.readAsText(file)
  }

  // Live link list as the algorithm sees it: anything in `failedLinkIds` is
  // logically down and excluded from STP. Used by every code path that runs
  // the algorithm or renders a result-driven view.
  const activeLinks = useMemo(
    () => links.filter(l => !failedLinkIds.includes(l.id)),
    [links, failedLinkIds],
  )

  function handleRunStp() {
    if (switches.length === 0) {
      setStpResult(null)
      setCurrentStep(0)
      setStpInfo('No switches placed yet. Add at least one switch to run STP.')
      return
    }
    if (switches.length > 1 && activeLinks.length === 0) {
      setStpResult(null)
      setCurrentStep(0)
      setStpInfo(
        'No links between switches. STP elects a root and then prunes loops on the L2 segments — connect the switches first.',
      )
      return
    }

    // Connectivity check: STP only converges on a single broadcast domain.
    // If switches form multiple disconnected components, a single STP run
    // doesn't really describe the network — flag it.
    if (!isConnected(switches, activeLinks)) {
      setStpResult(null)
      setCurrentStep(0)
      setStpInfo(
        `Topology is disconnected. STP runs on a single Layer-2 segment — connect every switch before running it.`,
      )
      return
    }

    setStpInfo(null)
    setStpResult(runSTP(switches, activeLinks))
    // Fresh manual run wipes any prior reconvergence diff so the sidebar
    // doesn't keep showing stale "Topology change" output from earlier.
    setPortChanges(null)
    setChangedPortKeys(new Set())
    setChangeLogTitle(null)
    setRootChanged(null)
    // In step mode we kick off at step 1 and the user advances manually.
    setCurrentStep(stepModeEnabled ? 1 : 0)
    // Re-run also restarts the classic-state convergence clock so the user
    // sees ports walk Listening → Learning → Forwarding from scratch.
    if (transitionsEnabled) {
      setTransitionElapsed(0)
      setTransitionRunning(true)
    }
  }

  function pushNotification(message: string) {
    const id = `n-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setNotifications(prev => [...prev, { id, message }])
    window.setTimeout(() => {
      setNotifications(prev => prev.filter(n => n.id !== id))
    }, NOTIFICATION_MS)
  }

  function dismissNotification(id: string) {
    setNotifications(prev => prev.filter(n => n.id !== id))
  }

  // Schedule the brief "CHANGED" badges to clear after a few seconds. We
  // keep one timer so a second reconvergence resets the window cleanly.
  function scheduleChangeHighlightClear() {
    if (changeHighlightTimerRef.current !== null) {
      window.clearTimeout(changeHighlightTimerRef.current)
    }
    changeHighlightTimerRef.current = window.setTimeout(() => {
      setChangedPortKeys(new Set())
      changeHighlightTimerRef.current = null
    }, CHANGE_HIGHLIGHT_MS)
  }

  // Shared logic for break + restore: re-run STP on the new active link set,
  // diff against the previous result, and surface the changes in the UI.
  // `actionTitle` becomes the change-log header; `notificationMessage` is the
  // toast that appears at the top of the canvas.
  function applyTopologyChange(
    nextFailedIds: string[],
    actionTitle: string,
    notificationMessage: string,
  ) {
    setFailedLinkIds(nextFailedIds)
    pushNotification(notificationMessage)

    // Always exit any active step-mode walkthrough — its prose was about the
    // pre-failure topology and would now contradict the canvas.
    setCurrentStep(0)

    if (!stpResult) {
      // Nothing to compare against; the user can hit Run STP for a fresh run.
      setPortChanges(null)
      setChangedPortKeys(new Set())
      setChangeLogTitle(null)
      setRootChanged(null)
      return
    }

    const newActive = links.filter(l => !nextFailedIds.includes(l.id))

    if (switches.length > 1 && newActive.length === 0) {
      setStpResult(null)
      setStpInfo(
        'All links are down — there are no segments left for STP to run on.',
      )
      setPortChanges(null)
      setChangedPortKeys(new Set())
      setChangeLogTitle(actionTitle)
      setRootChanged(null)
      return
    }

    if (!isConnected(switches, newActive)) {
      setStpResult(null)
      setStpInfo(
        'The network is now disconnected. STP needs every switch to be reachable from one component — restore a link or add a new one.',
      )
      setPortChanges(null)
      setChangedPortKeys(new Set())
      setChangeLogTitle(actionTitle)
      setRootChanged(null)
      return
    }

    const prev = stpResult
    const next = runSTP(switches, newActive)
    setStpResult(next)
    setStpInfo(null)

    const diff = diffPortStates(prev, next, switches)
    setPortChanges(diff)
    setChangeLogTitle(actionTitle)

    if (prev.rootSwitchId !== next.rootSwitchId) {
      const fromSw = switches.find(s => s.id === prev.rootSwitchId)
      const toSw = switches.find(s => s.id === next.rootSwitchId)
      setRootChanged({
        fromLabel: fromSw?.label ?? prev.rootSwitchId,
        toLabel: toSw?.label ?? next.rootSwitchId,
      })
    } else {
      setRootChanged(null)
    }

    setChangedPortKeys(new Set(diff.map(c => portKey(c.swId, c.portName))))
    scheduleChangeHighlightClear()

    // Reconvergence after a topology change resets the classic-state clock
    // too — the affected ports go back through Listening → Learning → FWD.
    if (transitionsEnabled) {
      setTransitionElapsed(0)
      setTransitionRunning(true)
    }
  }

  function breakLink(linkId: string) {
    if (failedLinkIds.includes(linkId)) return
    const link = links.find(l => l.id === linkId)
    if (!link) return
    const sw1 = switches.find(s => s.id === link.switch1Id)
    const sw2 = switches.find(s => s.id === link.switch2Id)
    if (!sw1 || !sw2) return

    const title = `Link ${sw1.label} (${link.switch1Port}) ↔ ${sw2.label} (${link.switch2Port}) failed`
    const message = `Link between ${sw1.label} (${link.switch1Port}) and ${sw2.label} (${link.switch2Port}) failed`
    applyTopologyChange([...failedLinkIds, linkId], title, message)

    if (selectedLinkId === linkId) setSelectedLinkId(null)
    setHoveredLinkId(null)
  }

  function restoreLink(linkId: string) {
    if (!failedLinkIds.includes(linkId)) return
    const link = links.find(l => l.id === linkId)
    if (!link) return
    const sw1 = switches.find(s => s.id === link.switch1Id)
    const sw2 = switches.find(s => s.id === link.switch2Id)
    if (!sw1 || !sw2) return

    const title = `Link ${sw1.label} (${link.switch1Port}) ↔ ${sw2.label} (${link.switch2Port}) restored`
    const message = `Link between ${sw1.label} (${link.switch1Port}) and ${sw2.label} (${link.switch2Port}) restored`
    applyTopologyChange(
      failedLinkIds.filter(id => id !== linkId),
      title,
      message,
    )
  }

  // Convenience: restore the most recently broken link. Lets the toolbar
  // expose a single button instead of an inline list.
  function restoreLastLink() {
    if (failedLinkIds.length === 0) return
    restoreLink(failedLinkIds[failedLinkIds.length - 1])
  }

  // Toggling the step toggle should feel responsive even when results are
  // already on screen: turning it ON jumps back to step 1, turning it OFF
  // collapses to the full results view.
  function toggleStepMode() {
    const next = !stepModeEnabled
    setStepModeEnabled(next)
    if (stpResult) {
      setCurrentStep(next ? 1 : 0)
    }
  }

  // Toggling Show Port Transitions: turning ON with results present kicks the
  // convergence clock from 0 and starts the timer. Turning OFF stops the clock
  // and the canvas reverts to the role-based view.
  function toggleTransitions() {
    const next = !transitionsEnabled
    setTransitionsEnabled(next)
    if (next && stpResult) {
      setTransitionElapsed(0)
      setTransitionRunning(true)
    } else {
      setTransitionRunning(false)
    }
  }

  function restartTransitions() {
    if (!transitionsEnabled || !stpResult) return
    setTransitionElapsed(0)
    setTransitionRunning(true)
  }

  function toggleTransitionsRunning() {
    if (!transitionsEnabled || !stpResult) return
    if (transitionElapsed >= FULL_CONVERGENCE_S) {
      // Already done — treat the play button as a restart.
      setTransitionElapsed(0)
      setTransitionRunning(true)
      return
    }
    setTransitionRunning(r => !r)
  }

  // Replace the entire topology with a preset scenario, then auto-run STP.
  // Mirrors what `reset()` clears so loading scenario B on top of scenario A
  // doesn't leak any state from the previous run (notifications, port-change
  // highlights, walkthrough step, etc.). STP is computed synchronously from
  // the built switches/links, and we tell the topology-change effect to skip
  // one pass so it doesn't immediately clobber the result.
  function loadScenario(scenario: Scenario) {
    const built = buildScenario(scenario)
    const connected =
      built.switches.length <= 1 || isConnected(built.switches, built.links)
    const result = connected ? runSTP(built.switches, built.links) : null

    skipNextTopologyResetRef.current = true

    setSwitches(built.switches)
    setLinks(built.links)
    nextSwitchIdRef.current = built.nextSwitchSeed
    nextLinkIdRef.current = built.nextLinkSeed

    setMode('idle')
    setSelectedId(null)
    setSelectedLinkId(null)
    setLinkSourceId(null)
    setPreviewPt(null)
    setHoveredLinkId(null)
    setFailedLinkIds([])
    setNotifications([])
    setPortChanges(null)
    setChangedPortKeys(new Set())
    setChangeLogTitle(null)
    setRootChanged(null)
    setCurrentStep(0)
    setTransitionElapsed(0)
    setTransitionRunning(false)

    setStpResult(result)
    setStpInfo(
      connected
        ? null
        : 'Scenario is disconnected — connect every switch first.',
    )
    setScenarioInfo(scenario.description)
  }

  function dismissScenarioInfo() {
    setScenarioInfo(null)
  }

  function gotoStep(n: number) {
    if (!stpResult) return
    if (n < 1 || n > TOTAL_STEPS) return
    setCurrentStep(n)
  }

  // Leave the walkthrough but keep the result on screen (the full results
  // panel takes over). Different from Clear Results, which throws everything
  // away and reverts the canvas to its pre-STP state.
  function exitStepMode() {
    setCurrentStep(0)
  }

  // Any change to the topology (added/removed switches, link rewiring,
  // priority/cost edits) makes the previous results stale. Drop them so the
  // user isn't looking at port roles that no longer correspond to the graph.
  // Pure position drags don't count — those don't affect the algorithm.
  const topologyKey = useMemo(() => {
    const sw = switches
      .map(s => `${s.id}:${s.priority}:${s.mac}`)
      .sort()
      .join('|')
    const ln = links
      .map(l =>
        [l.id, l.switch1Id, l.switch1Port, l.switch2Id, l.switch2Port, l.cost].join(
          ':',
        ),
      )
      .sort()
      .join('|')
    return `${sw}||${ln}`
  }, [switches, links])

  useEffect(() => {
    if (skipNextTopologyResetRef.current) {
      // Scenario load handled all of this synchronously — skip exactly one
      // pass so we don't wipe the freshly computed STP result.
      skipNextTopologyResetRef.current = false
      return
    }
    setStpResult(null)
    setStpInfo(null)
    setCurrentStep(0)
    setPortChanges(null)
    setChangedPortKeys(new Set())
    setChangeLogTitle(null)
    setRootChanged(null)
    setTransitionElapsed(0)
    setTransitionRunning(false)
  }, [topologyKey])

  const selected = switches.find(s => s.id === selectedId) ?? null
  const hasResults = stpResult !== null || stpInfo !== null
  const inStepMode = stpResult !== null && currentStep > 0

  // Topology stats for the bottom info bar.
  // Loop count uses the cycle-rank formula (m - n + c), counting only links
  // that aren't currently failed.
  const topologyStats = useMemo(() => {
    const adj = new Map<string, string[]>()
    for (const sw of switches) adj.set(sw.id, [])
    for (const l of activeLinks) {
      adj.get(l.switch1Id)?.push(l.switch2Id)
      adj.get(l.switch2Id)?.push(l.switch1Id)
    }
    const seen = new Set<string>()
    let components = 0
    for (const sw of switches) {
      if (seen.has(sw.id)) continue
      components++
      const stack = [sw.id]
      seen.add(sw.id)
      while (stack.length) {
        const cur = stack.pop()!
        for (const n of adj.get(cur) ?? []) {
          if (!seen.has(n)) {
            seen.add(n)
            stack.push(n)
          }
        }
      }
    }
    const m = activeLinks.length
    const n = switches.length
    const loops = n === 0 ? 0 : Math.max(0, m - n + components)
    return { switches: n, links: m, loops }
  }, [switches, activeLinks])

  const stpStatus: { label: string; tone: 'idle' | 'warn' | 'ok' | 'run' } = stpInfo
    ? { label: 'Cannot run', tone: 'warn' }
    : stpResult
      ? transitionsEnabled && transitionRunning
        ? { label: 'Converging', tone: 'run' }
        : { label: 'Converged', tone: 'ok' }
      : { label: 'Not run', tone: 'idle' }

  // Keep refs in sync for the keydown effect — bound once, reads latest
  // values via these refs.
  useEffect(() => {
    currentStepRef.current = currentStep
    inStepModeRef.current = inStepMode
    gotoStepRef.current = gotoStep
    handleRunStpRef.current = handleRunStp
    deleteSwitchRef.current = deleteSwitch
    deleteLinkRef.current = deleteLink
  })

  // What the canvas reveals at each step. Centralized here so the JSX below
  // stays declarative — every visual cue boils down to one of these flags.
  //   step 1: nothing is decided yet, so just emphasize the bridge IDs.
  //   step 2: root is chosen; everyone else fades back so the eye lands on it.
  //   step 3: root ports light up; we also annotate every port with its
  //           "via cost" so the user can see why each RP won.
  //   step 4: full classification (RP / DP / BP).
  const stepEmphasizeBridgeId = inStepMode && currentStep === 1
  const stepDimNonRoot = inStepMode && currentStep === 2
  const stepShowRootHighlight =
    stpResult !== null && (!inStepMode || currentStep >= 2)
  const stepShowRoles: 'none' | 'root-only' | 'all' = !stpResult
    ? 'none'
    : !inStepMode
      ? 'all'
      : currentStep >= 4
        ? 'all'
        : currentStep === 3
          ? 'root-only'
          : 'none'
  const stepShowCostMath = inStepMode && currentStep === 3

  // Per-switch cost-to-root, derived from the result. Step 3 needs it to
  // annotate "via" costs on each port; the sidebar uses it too.
  const costToRootBySwitch = useMemo(() => {
    const m = new Map<string, number>()
    if (!stpResult) return m
    m.set(stpResult.rootSwitchId, 0)
    for (const sw of switches) {
      if (sw.id === stpResult.rootSwitchId) continue
      // A switch's own cost to root is the cost stored on its root port.
      // Switches with no path to root simply won't have an entry.
      for (const [key, info] of Object.entries(stpResult.portStates)) {
        const [swId] = key.split(':')
        if (swId === sw.id && info.state === 'root') {
          m.set(sw.id, info.pathCostToRoot)
          break
        }
      }
    }
    return m
  }, [stpResult, switches])

  const hint =
    mode === 'place-switch'
      ? 'Click the canvas to place a switch · Esc to cancel'
      : mode === 'add-link'
        ? linkSourceId
          ? 'Click another switch to complete the link · Esc to cancel'
          : 'Click a switch to start a link · Esc to cancel'
        : mode === 'break-link'
          ? 'Hover a link to highlight it red, click to break · Esc to cancel'
          : null

  // Pre-compute geometry for each link once per render. Done here instead of
  // inline in JSX so we can reuse it for both the SVG line and the HTML labels.
  const linkGeo = links
    .map(link => {
      const sw1 = switches.find(s => s.id === link.switch1Id)
      const sw2 = switches.find(s => s.id === link.switch2Id)
      if (!sw1 || !sw2) return null

      const dx = sw2.x - sw1.x
      const dy = sw2.y - sw1.y
      const len = Math.hypot(dx, dy) || 1
      const ux = dx / len
      const uy = dy / len
      // Perpendicular unit vector, used to nudge labels off the line.
      const nx = -uy
      const ny = ux

      const e1 = edgePoint(sw1, sw2)
      const e2 = edgePoint(sw2, sw1)
      // Push port markers a few pixels past the switch edge so they don't
      // sit on top of the switch border.
      const p1 = { x: e1.x + ux * 4, y: e1.y + uy * 4 }
      const p2 = { x: e2.x - ux * 4, y: e2.y - uy * 4 }

      return {
        link,
        p1,
        p2,
        mid: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
        label1: { x: p1.x + nx * 12, y: p1.y + ny * 12 },
        label2: { x: p2.x + nx * 12, y: p2.y + ny * 12 },
      }
    })
    .filter((g): g is NonNullable<typeof g> => g !== null)

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-50 text-slate-900 overflow-hidden">
      {/* Top toolbar */}
      <header className="flex items-center gap-2 px-4 h-12 border-b border-slate-200 bg-white shrink-0">
        <span className="text-sm font-semibold text-slate-700 mr-4 tracking-tight">
          STP Simulator
        </span>

        <ScenarioDropdown scenarios={SCENARIOS} onLoad={loadScenario} />

        <span className="h-6 w-px bg-slate-200 mx-1" aria-hidden="true" />

        <ToolbarButton
          active={mode === 'place-switch'}
          onClick={() =>
            setMode(mode === 'place-switch' ? 'idle' : 'place-switch')
          }
        >
          Add Switch
        </ToolbarButton>

        <ToolbarButton
          active={mode === 'add-link'}
          onClick={() => {
            if (mode === 'add-link') {
              setMode('idle')
              setLinkSourceId(null)
              setPreviewPt(null)
            } else {
              setMode('add-link')
              setLinkSourceId(null)
              setSelectedId(null)
              setSelectedLinkId(null)
            }
          }}
        >
          Add Link
        </ToolbarButton>

        <ToolbarButton
          active={mode === 'break-link'}
          danger={mode === 'break-link'}
          onClick={() => {
            if (mode === 'break-link') {
              setMode('idle')
              setHoveredLinkId(null)
            } else {
              setMode('break-link')
              setLinkSourceId(null)
              setPreviewPt(null)
              setSelectedId(null)
              setSelectedLinkId(null)
            }
          }}
          title="Click a link to simulate a failure"
        >
          Break Link
        </ToolbarButton>

        {failedLinkIds.length > 0 && (
          <RestoreLinkControl
            failedLinkIds={failedLinkIds}
            links={links}
            switches={switches}
            onRestore={restoreLink}
            onRestoreLast={restoreLastLink}
          />
        )}

        <ToolbarButton onClick={handleRunStp}>Run STP</ToolbarButton>
        <StepToggle enabled={stepModeEnabled} onToggle={toggleStepMode} />
        <TransitionsToggle
          enabled={transitionsEnabled}
          onToggle={toggleTransitions}
        />
        {transitionsEnabled && (
          <TransitionControls
            elapsed={transitionElapsed}
            running={transitionRunning}
            speed={transitionSpeed}
            hasResult={stpResult !== null}
            onSpeedChange={setTransitionSpeed}
            onTogglePlay={toggleTransitionsRunning}
            onRestart={restartTransitions}
          />
        )}
        {hasResults && (
          <ToolbarButton onClick={clearStpResults}>Clear Results</ToolbarButton>
        )}

        <span className="h-6 w-px bg-slate-200 mx-1" aria-hidden="true" />

        <ToolbarButton onClick={exportTopology} title="Download the current topology as JSON">
          Export
        </ToolbarButton>
        <ToolbarButton
          onClick={() => fileInputRef.current?.click()}
          title="Load a topology from a JSON file"
        >
          Import
        </ToolbarButton>
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={onImportFileChange}
        />

        <ToolbarButton onClick={reset}>Reset</ToolbarButton>

        {hint && (
          <span className="ml-auto text-xs text-slate-500">{hint}</span>
        )}
      </header>

      <div className="flex-1 flex min-h-0">
        {/* Canvas column: the drawing surface plus, when stepping through STP,
            the step control bar docked beneath it. */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <div
          ref={canvasRef}
          onClick={handleCanvasClick}
          onMouseMove={handleCanvasMouseMove}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
          className="relative flex-1 overflow-hidden"
          style={{
            backgroundColor: '#f8fafc',
            // Pan + zoom the grid so the gridlines slide along with the world.
            backgroundImage:
              'linear-gradient(to right, #e5e7eb 1px, transparent 1px),' +
              'linear-gradient(to bottom, #e5e7eb 1px, transparent 1px)',
            backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
            backgroundPosition: `${view.x}px ${view.y}px`,
            cursor: isPanning
              ? 'grabbing'
              : mode === 'place-switch'
                ? 'crosshair'
                : mode === 'add-link'
                  ? 'crosshair'
                  : mode === 'break-link'
                    ? 'crosshair'
                    : 'grab',
          }}
        >
          <NotificationStack
            notifications={notifications}
            onDismiss={dismissNotification}
          />
          {scenarioInfo && (
            <ScenarioInfoBanner
              text={scenarioInfo}
              onDismiss={dismissScenarioInfo}
            />
          )}
          {transitionsEnabled && stpResult && !inStepMode && (
            <ConvergenceHeader
              elapsed={transitionElapsed}
              total={FULL_CONVERGENCE_S}
              speed={transitionSpeed}
              running={transitionRunning}
            />
          )}
          {/* Pan/zoom wrapper. Pointer-events are off here so empty areas
              pass clicks through to the canvas (which handles panning, switch
              placement, etc.); interactive children opt back in below. */}
          <div
            className="absolute inset-0"
            style={{
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
              transformOrigin: '0 0',
              pointerEvents: 'none',
            }}
          >
          {/* Link lines live in an SVG layer so we get clean stroke rendering.
              Switches sit on top because they're drawn later in the tree. */}
          <svg
            className="absolute inset-0 w-full h-full"
            style={{ pointerEvents: 'none', overflow: 'visible' }}
          >
            {linkGeo.map(({ link, p1, p2 }) => {
              const isSelected = selectedLinkId === link.id
              const isFailed = failedLinkIds.includes(link.id)
              const inBreakMode = mode === 'break-link'
              const hovering = inBreakMode && hoveredLinkId === link.id && !isFailed
              const stroke = hovering
                ? '#dc2626'
                : isFailed
                  ? '#dc2626'
                  : isSelected
                    ? '#2563eb'
                    : '#475569'
              const width = hovering ? 3 : isSelected ? 2 : 1.25
              const dash = isFailed ? '6 4' : undefined
              const opacity = isFailed ? 0.35 : 1
              return (
                <g key={link.id} style={{ transition: 'opacity 400ms ease' }}>
                  {/* Wide invisible stroke for an easier click target. */}
                  <line
                    x1={p1.x}
                    y1={p1.y}
                    x2={p2.x}
                    y2={p2.y}
                    stroke="transparent"
                    strokeWidth={14}
                    style={{
                      pointerEvents: isFailed && !inBreakMode ? 'none' : 'stroke',
                      cursor: inBreakMode
                        ? isFailed
                          ? 'default'
                          : 'crosshair'
                        : 'pointer',
                    }}
                    onMouseEnter={() => {
                      if (inBreakMode && !isFailed) setHoveredLinkId(link.id)
                    }}
                    onMouseLeave={() => {
                      if (inBreakMode && hoveredLinkId === link.id) {
                        setHoveredLinkId(null)
                      }
                    }}
                    onClick={e => {
                      e.stopPropagation()
                      if (inBreakMode) {
                        if (!isFailed) breakLink(link.id)
                        return
                      }
                      setSelectedLinkId(link.id)
                      setSelectedId(null)
                    }}
                  />
                  <line
                    x1={p1.x}
                    y1={p1.y}
                    x2={p2.x}
                    y2={p2.y}
                    stroke={stroke}
                    strokeWidth={width}
                    strokeDasharray={dash}
                    opacity={opacity}
                    style={{
                      pointerEvents: 'none',
                      transition: 'opacity 400ms ease, stroke 150ms ease',
                    }}
                  />
                </g>
              )
            })}

            {/* Rubber-band preview while picking the second endpoint. */}
            {mode === 'add-link' && linkSourceId && previewPt && (() => {
              const src = switches.find(s => s.id === linkSourceId)
              if (!src) return null
              return (
                <line
                  x1={src.x}
                  y1={src.y}
                  x2={previewPt.x}
                  y2={previewPt.y}
                  stroke="#94a3b8"
                  strokeWidth={1}
                  strokeDasharray="4 4"
                  style={{ pointerEvents: 'none' }}
                />
              )
            })()}
          </svg>

          {/* Port endpoint markers + port-name labels. When STP results are
              present, each marker carries its role (RP/DP/BP). The set of
              roles actually drawn depends on the current walkthrough step
              via `stepShowRoles`. */}
          {linkGeo.map(({ link, p1, p2, label1, label2 }) => {
            const info1 =
              stpResult?.portStates[portKey(link.switch1Id, link.switch1Port)]
            const info2 =
              stpResult?.portStates[portKey(link.switch2Id, link.switch2Port)]

            // A role is "shown" only when the current step has uncovered it.
            // If a port has a role but the step hides it, the marker falls
            // back to the plain dot.
            const visible1 = roleVisible(info1, stepShowRoles)
            const visible2 = roleVisible(info2, stepShowRoles)

            // Step 3 cost math: for non-root switches, annotate every port
            // with the via-cost so the user can see why one wins. The actual
            // RP marker also carries the same cost on its chip.
            const via1 = stepShowCostMath
              ? viaCostFor(link.switch1Id, link.switch1Port, link.cost, link.switch2Id, stpResult, costToRootBySwitch)
              : null
            const via2 = stepShowCostMath
              ? viaCostFor(link.switch2Id, link.switch2Port, link.cost, link.switch1Id, stpResult, costToRootBySwitch)
              : null

            const isFailed = failedLinkIds.includes(link.id)
            const pk1 = portKey(link.switch1Id, link.switch1Port)
            const pk2 = portKey(link.switch2Id, link.switch2Port)
            // Don't badge ports on a now-failed link as "CHANGED" — the link
            // is visibly faded out, so the badge would just add noise.
            const changed1 = !isFailed && changedPortKeys.has(pk1)
            const changed2 = !isFailed && changedPortKeys.has(pk2)

            // When the transition visualization is active and STP has run,
            // hand each marker the live classic state for its port. We skip
            // it during the step walkthrough since that view is about how the
            // algorithm picks roles, not how ports converge.
            const classic1 =
              transitionsEnabled && stpResult && !inStepMode && info1
                ? classicStateAt(info1.state, transitionElapsed)
                : null
            const classic2 =
              transitionsEnabled && stpResult && !inStepMode && info2
                ? classicStateAt(info2.state, transitionElapsed)
                : null

            return (
              <Fragment key={`ports-${link.id}`}>
                <div
                  style={{
                    opacity: isFailed ? 0.35 : 1,
                    transition: 'opacity 400ms ease',
                  }}
                >
                  <PortMarker
                    pt={p1}
                    info={visible1 ? info1 : undefined}
                    highlighted={changed1}
                    classic={classic1}
                  />
                  <PortMarker
                    pt={p2}
                    info={visible2 ? info2 : undefined}
                    highlighted={changed2}
                    classic={classic2}
                  />
                  <PortLabel pt={label1} text={link.switch1Port} />
                  <PortLabel pt={label2} text={link.switch2Port} />
                  {via1 && <CostMathLabel pt={midPt(p1, label1)} text={via1} />}
                  {via2 && <CostMathLabel pt={midPt(p2, label2)} text={via2} />}
                  {changed1 && <ChangedBadge pt={p1} />}
                  {changed2 && <ChangedBadge pt={p2} />}
                </div>
              </Fragment>
            )
          })}

          {switches.map(sw => {
            const isSelected = selectedId === sw.id
            const isLinkSource = linkSourceId === sw.id
            const isRoot = stpResult?.rootSwitchId === sw.id
            const showAsRoot = isRoot && stepShowRootHighlight
            // In step 2 we mute everyone except the root so the user's eye
            // lands on the elected bridge.
            const dim = stepDimNonRoot && !isRoot

            const borderClasses = showAsRoot
              ? 'border-amber-400 ring-2 ring-amber-200 shadow-md'
              : isLinkSource
                ? 'border-emerald-500 ring-2 ring-emerald-200 shadow-md'
                : isSelected
                  ? 'border-blue-500 ring-2 ring-blue-200 shadow-md'
                  : 'border-slate-300 hover:border-slate-400'

            return (
              <div
                key={sw.id}
                onPointerDown={e => handleSwitchPointerDown(e, sw)}
                onPointerMove={handleSwitchPointerMove}
                onPointerUp={e => handleSwitchPointerUp(e, sw)}
                onClick={e => handleSwitchClick(e, sw)}
                className={
                  'absolute select-none touch-none rounded-md border bg-white px-3 py-2 shadow-sm transition-all duration-300 ' +
                  borderClasses
                }
                style={{
                  left: sw.x,
                  top: sw.y,
                  transform: 'translate(-50%, -50%)',
                  cursor:
                    mode === 'add-link'
                      ? 'pointer'
                      : dragRef.current?.id === sw.id
                        ? 'grabbing'
                        : 'grab',
                  minWidth: 150,
                  opacity: dim ? 0.45 : 1,
                  pointerEvents: 'auto',
                }}
              >
                {showAsRoot && (
                  <div
                    className="absolute left-1/2 -top-2.5 -translate-x-1/2 px-1.5 py-0.5 rounded bg-amber-400 text-amber-950 text-[9px] font-bold tracking-wider uppercase shadow-sm whitespace-nowrap"
                    style={{ pointerEvents: 'none' }}
                  >
                    Root Bridge
                  </div>
                )}
                <div className="flex items-center justify-between mb-1">
                  <span className="text-sm font-semibold text-slate-800">
                    {sw.label}
                  </span>
                  <span className="text-[10px] uppercase tracking-wider text-slate-400">
                    switch
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 leading-tight space-y-0.5">
                  <div>
                    Priority:{' '}
                    <span className="text-slate-700">{sw.priority}</span>
                  </div>
                  {/* Step 1 makes the bridge ID the visual focus — it's the
                      input to the very first decision STP makes. */}
                  <div
                    className={
                      'font-mono break-all transition-all duration-300 ' +
                      (stepEmphasizeBridgeId
                        ? 'text-[12px] font-semibold text-slate-900'
                        : 'text-[10px] text-slate-500')
                    }
                  >
                    {sw.priority}.{sw.mac}
                  </div>
                </div>
              </div>
            )
          })}

          {/* Cost labels last so they always sit above switches and lines.
              Each label is its own dropdown for changing the cost in place. */}
          {linkGeo.map(({ link, mid }) => (
            <CostLabel
              key={`cost-${link.id}`}
              link={link}
              pt={mid}
              selected={selectedLinkId === link.id}
              onSelect={() => {
                setSelectedLinkId(link.id)
                setSelectedId(null)
              }}
              onChange={cost => updateLinkCost(link.id, cost)}
            />
          ))}
          </div>

          <TopologyInfoBar
            switchCount={topologyStats.switches}
            linkCount={topologyStats.links}
            loopCount={topologyStats.loops}
            stpStatus={stpStatus}
            zoom={view.scale}
            onZoomIn={() => zoomBy(1.2)}
            onZoomOut={() => zoomBy(1 / 1.2)}
            onResetView={resetView}
          />
        </div>

        {/* Step control bar lives at the bottom of the canvas column so it
            doesn't push the sidebar around. Mounts only while stepping. */}
        {inStepMode && (
          <StepControlBar
            step={currentStep}
            total={TOTAL_STEPS}
            title={STEP_TITLES[currentStep]}
            onPrev={() => gotoStep(currentStep - 1)}
            onNext={() => gotoStep(currentStep + 1)}
            onExit={exitStepMode}
          />
        )}
        </div>

        {/* Right sidebar */}
        <aside className="w-96 shrink-0 bg-slate-900 text-slate-100 border-l border-slate-800 flex flex-col">
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold tracking-wide text-slate-200">
              {activeTab === 'bpdu'
                ? 'BPDU Details'
                : inStepMode
                  ? `Walkthrough · Step ${currentStep}`
                  : stpResult
                    ? 'STP Results'
                    : stpInfo
                      ? 'STP'
                      : 'Inspector'}
            </h2>
            {hasResults && (
              <button
                type="button"
                onClick={clearStpResults}
                className="text-[11px] text-slate-400 hover:text-slate-100 underline-offset-2 hover:underline"
              >
                Clear
              </button>
            )}
          </div>

          {/* Tab nav. We keep both tabs visible at all times so the BPDU view
              is discoverable even before STP has been run; that tab just
              shows an empty state until results exist. */}
          <div className="flex border-b border-slate-800 bg-slate-950/60">
            <SidebarTab
              active={activeTab === 'details'}
              onClick={() => setActiveTab('details')}
            >
              Details
            </SidebarTab>
            <SidebarTab
              active={activeTab === 'bpdu'}
              onClick={() => setActiveTab('bpdu')}
            >
              BPDU
            </SidebarTab>
          </div>

          <div className="flex-1 overflow-y-auto p-4 text-sm">
            {transitionsEnabled && stpResult && activeTab === 'details' && !inStepMode && (
              <TransitionTimelinePanel
                elapsed={transitionElapsed}
                speed={transitionSpeed}
                running={transitionRunning}
                result={stpResult}
                switches={switches}
                links={activeLinks}
              />
            )}
            {changeLogTitle && (
              <ChangeLogPanel
                title={changeLogTitle}
                changes={portChanges ?? []}
                rootChanged={rootChanged}
                onDismiss={() => {
                  setChangeLogTitle(null)
                  setPortChanges(null)
                  setRootChanged(null)
                }}
              />
            )}
            {activeTab === 'bpdu' ? (
              <BPDUPanel
                result={stpResult}
                switches={switches}
                links={activeLinks}
                selectedSwitchId={selectedId}
                costToRoot={costToRootBySwitch}
                onSelectSwitch={id => {
                  setSelectedId(id)
                  setSelectedLinkId(null)
                }}
              />
            ) : inStepMode && stpResult ? (
              <StepWalkthroughPanel
                step={currentStep}
                result={stpResult}
                switches={switches}
                links={activeLinks}
                costToRoot={costToRootBySwitch}
              />
            ) : stpResult ? (
              <STPResultsPanel
                result={stpResult}
                switches={switches}
                links={activeLinks}
              />
            ) : stpInfo ? (
              <STPInfoPanel message={stpInfo} />
            ) : selected ? (
              <SwitchInspector
                sw={selected}
                onPriorityChange={p => updatePriority(selected.id, p)}
              />
            ) : (
              <EmptyInspector
                switchCount={switches.length}
                linkCount={links.length}
              />
            )}
          </div>

          <div className="px-4 py-3 border-t border-slate-800 text-[11px] text-slate-500">
            IFT 598 · Spanning Tree Protocol
          </div>
        </aside>
      </div>
    </div>
  )
}

// Per classic-state colour palette so the canvas reads at a glance:
//   BLK = red (blocked, never forwards), LIS = orange (listening), LRN =
//   sky-blue (learning MACs), FWD = green (forwarding traffic).
const CLASSIC_STATE_BG: Record<ClassicPortState, string> = {
  BLK: '#dc2626',
  LIS: '#f59e0b',
  LRN: '#0ea5e9',
  FWD: '#16a34a',
}

function PortMarker({
  pt,
  info,
  highlighted,
  classic,
}: {
  pt: Pt
  info?: PortStateInfo
  highlighted?: boolean
  // When supplied, the marker switches from showing the steady-state STP role
  // (RP/DP/BP) to the live classic state (BLK/LIS/LRN/FWD), with an optional
  // countdown badge for ports that are still transitioning.
  classic?: { state: ClassicPortState; remainingInState: number | null } | null
}) {
  // No STP info yet → plain dot, same as before.
  if (!info) {
    return (
      <div
        className="absolute"
        style={{
          left: pt.x,
          top: pt.y,
          width: 8,
          height: 8,
          background: '#1e293b',
          border: '1px solid white',
          transform: 'translate(-50%, -50%)',
          pointerEvents: 'none',
        }}
      />
    )
  }

  // Classic-state mode: show BLK / LIS / LRN / FWD with a colour matching
  // the state, plus a tiny countdown badge while the port is mid-transition.
  if (classic) {
    const bg = CLASSIC_STATE_BG[classic.state]
    return (
      <div
        className={
          'absolute flex items-center justify-center text-[9px] font-bold text-white tracking-tight ' +
          (highlighted ? 'changed-port-pulse' : '')
        }
        style={{
          left: pt.x,
          top: pt.y,
          width: 24,
          height: 16,
          background: bg,
          border: highlighted ? '2px solid #fde047' : '1.5px solid white',
          borderRadius: 3,
          boxShadow: highlighted
            ? '0 0 0 3px rgba(253, 224, 71, 0.45), 0 1px 2px rgba(0,0,0,0.25)'
            : '0 1px 2px rgba(0,0,0,0.25)',
          transform: 'translate(-50%, -50%)',
          pointerEvents: 'none',
          lineHeight: 1,
        }}
        title={`${info.reason} · current state: ${classic.state}`}
      >
        {classic.state}
        {classic.remainingInState !== null && (
          <span
            className="absolute -right-1 -top-2 px-0.5 rounded bg-slate-900 text-white text-[8px] font-mono leading-tight"
            style={{ border: '1px solid white' }}
            aria-hidden
          >
            {Math.max(0, Math.ceil(classic.remainingInState))}s
          </span>
        )}
      </div>
    )
  }

  const isBlocked = info.state === 'blocked'
  const bg = isBlocked ? '#dc2626' : '#16a34a'
  const label =
    info.state === 'root' ? 'RP' : info.state === 'designated' ? 'DP' : 'BP'

  return (
    <div
      className={
        'absolute flex items-center justify-center text-[9px] font-bold text-white tracking-tight ' +
        (highlighted ? 'changed-port-pulse' : '')
      }
      style={{
        left: pt.x,
        top: pt.y,
        width: 18,
        height: 16,
        background: bg,
        border: highlighted ? '2px solid #fde047' : '1.5px solid white',
        borderRadius: 3,
        boxShadow: highlighted
          ? '0 0 0 3px rgba(253, 224, 71, 0.45), 0 1px 2px rgba(0,0,0,0.25)'
          : '0 1px 2px rgba(0,0,0,0.25)',
        transform: 'translate(-50%, -50%)',
        pointerEvents: 'none',
        lineHeight: 1,
      }}
      title={info.reason}
    >
      {/* Blocked ports show BP with a tiny ✕ overlay so they're obvious at a
          glance even without colour. */}
      {isBlocked ? (
        <span className="relative">
          BP
          <span
            className="absolute -right-2 -top-1 text-[10px] leading-none"
            aria-hidden
          >
            ✕
          </span>
        </span>
      ) : (
        label
      )}
    </div>
  )
}

function PortLabel({ pt, text }: { pt: Pt; text: string }) {
  return (
    <div
      className="absolute font-mono text-[10px] leading-none text-slate-700 bg-white/95 border border-slate-200 rounded px-1 py-0.5 whitespace-nowrap"
      style={{
        left: pt.x,
        top: pt.y,
        transform: 'translate(-50%, -50%)',
        pointerEvents: 'none',
      }}
    >
      {text}
    </div>
  )
}

function CostLabel({
  link,
  pt,
  selected,
  onSelect,
  onChange,
}: {
  link: Link
  pt: Pt
  selected: boolean
  onSelect: () => void
  onChange: (cost: number) => void
}) {
  return (
    <div
      className="absolute"
      style={{
        left: pt.x,
        top: pt.y,
        transform: 'translate(-50%, -50%)',
        pointerEvents: 'auto',
      }}
      onClick={e => e.stopPropagation()}
    >
      <select
        value={link.cost}
        onChange={e => onChange(Number(e.target.value))}
        onMouseDown={onSelect}
        title="Link cost"
        className={
          'appearance-none text-[10px] leading-none font-mono rounded px-1.5 py-0.5 cursor-pointer focus:outline-none ' +
          (selected
            ? 'bg-blue-50 border border-blue-400 text-blue-700'
            : 'bg-white border border-slate-300 text-slate-700 hover:border-slate-400')
        }
      >
        {COST_OPTIONS.map(opt => (
          <option key={opt.value} value={opt.value}>
            {opt.value}
          </option>
        ))}
      </select>
    </div>
  )
}

function ToolbarButton({
  active,
  danger,
  onClick,
  title,
  children,
}: {
  active?: boolean
  danger?: boolean
  onClick?: () => void
  title?: string
  children: ReactNode
}) {
  const cls = danger && active
    ? 'bg-red-600 text-white border-red-600'
    : active
      ? 'bg-slate-900 text-white border-slate-900'
      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={'px-3 h-8 text-sm rounded border transition-colors ' + cls}
    >
      {children}
    </button>
  )
}

function SwitchInspector({
  sw,
  onPriorityChange,
}: {
  sw: Switch
  onPriorityChange: (p: number) => void
}) {
  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs uppercase tracking-wider text-slate-500 mb-1">
          Switch
        </div>
        <div className="text-base font-semibold">{sw.label}</div>
      </div>

      <div>
        <label className="block text-xs uppercase tracking-wider text-slate-500 mb-1">
          Bridge Priority
        </label>
        <select
          value={sw.priority}
          onChange={e => onPriorityChange(Number(e.target.value))}
          className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
        >
          {PRIORITY_OPTIONS.map(p => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <p className="mt-1 text-[11px] text-slate-500">
          Lower priority wins root election.
        </p>
      </div>

      <div>
        <div className="text-xs uppercase tracking-wider text-slate-500 mb-1">
          MAC Address
        </div>
        <div className="font-mono text-xs text-slate-300">{sw.mac}</div>
      </div>

      <div>
        <div className="text-xs uppercase tracking-wider text-slate-500 mb-1">
          Bridge ID
        </div>
        <div className="font-mono text-xs text-slate-300 break-all">
          {sw.priority}.{sw.mac}
        </div>
      </div>

      <div>
        <div className="text-xs uppercase tracking-wider text-slate-500 mb-1">
          Position
        </div>
        <div className="font-mono text-xs text-slate-400">
          ({Math.round(sw.x)}, {Math.round(sw.y)})
        </div>
      </div>
    </div>
  )
}

// Sticky banner at the top of the sidebar that summarizes the most recent
// reconvergence: which link broke or came back, whether the root changed,
// and every port whose role flipped.
function ChangeLogPanel({
  title,
  changes,
  rootChanged,
  onDismiss,
}: {
  title: string
  changes: PortChange[]
  rootChanged: { fromLabel: string; toLabel: string } | null
  onDismiss: () => void
}) {
  return (
    <div className="mb-4 rounded-md border border-yellow-400/40 bg-yellow-400/10 p-3">
      <div className="flex items-start justify-between gap-2 mb-2">
        <div>
          <div className="text-[11px] uppercase tracking-wider text-yellow-300 font-semibold">
            Topology change
          </div>
          <div className="text-[13px] text-yellow-100 leading-snug mt-0.5">
            {title}
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 text-yellow-300/80 hover:text-yellow-100 text-base leading-none px-1"
          title="Dismiss change log"
        >
          ×
        </button>
      </div>

      {rootChanged && (
        <div className="mb-2 rounded border border-amber-400/40 bg-amber-400/10 px-2 py-1.5 text-[12px] text-amber-100 leading-snug">
          <span className="font-semibold">Root bridge changed:</span>{' '}
          <span className="text-amber-200">{rootChanged.fromLabel}</span>
          <span className="text-amber-300/70"> → </span>
          <span className="text-amber-200">{rootChanged.toLabel}</span>
        </div>
      )}

      {changes.length === 0 ? (
        <div className="text-[12px] text-yellow-100/80 italic">
          No port roles changed — STP reconverged to the same shape.
        </div>
      ) : (
        <ul className="space-y-1 text-[12.5px] font-mono leading-snug text-yellow-50">
          {changes.map(c => (
            <li key={`${c.swId}:${c.portName}`} className="flex items-start gap-1">
              <span className="text-yellow-300">·</span>
              <span>
                <span className="text-yellow-200">{c.portName}</span>
                <span className="text-yellow-300/70"> on </span>
                <span className="text-yellow-200">{c.swLabel}</span>
                <span className="text-yellow-300/70">: </span>
                <span className="text-yellow-100">{c.from}</span>
                <span className="text-yellow-300/70"> → </span>
                <span className="text-yellow-50 font-bold">{c.to}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// Sidebar panel that explains the classic 802.1D convergence timeline and
// shows where the simulation currently sits on it. Only renders alongside
// existing STP output, never replaces it.
function TransitionTimelinePanel({
  elapsed,
  speed,
  running,
  result,
  switches,
  links,
}: {
  elapsed: number
  speed: 1 | 5 | 10 | 20
  running: boolean
  result: STPResult
  switches: Switch[]
  links: Link[]
}) {
  // Tally how many ports are currently in each classic state. Each port-end
  // counts independently — that's how STP actually thinks about it. Only
  // counts ports on active (non-failed) links, which `links` already filters.
  const counts: Record<ClassicPortState, number> = {
    BLK: 0,
    LIS: 0,
    LRN: 0,
    FWD: 0,
  }
  for (const l of links) {
    const i1 = result.portStates[portKey(l.switch1Id, l.switch1Port)]
    const i2 = result.portStates[portKey(l.switch2Id, l.switch2Port)]
    counts[classicStateAt(i1?.state, elapsed).state]++
    counts[classicStateAt(i2?.state, elapsed).state]++
  }

  // Find the longest-label switch for the per-port breakdown column width.
  const orderedSwitches = [...switches].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true }),
  )

  const events: { atS: number; label: string; detail: string }[] = [
    {
      atS: 0,
      label: 'Blocking → Listening',
      detail:
        'All ports start in Blocking. Root and Designated ports immediately move to Listening — they accept BPDUs but do not learn MACs or forward frames.',
    },
    {
      atS: 15,
      label: 'Listening → Learning',
      detail:
        'After one Forward Delay (15s), Root and Designated ports move to Learning. They now build the MAC address table but still do not forward user traffic.',
    },
    {
      atS: 30,
      label: 'Learning → Forwarding',
      detail:
        'After a second Forward Delay (15s), Root and Designated ports finally enter Forwarding. Blocked ports stay Blocking the whole time.',
    },
  ]

  return (
    <section className="mb-4 rounded-md border border-purple-500/30 bg-purple-500/5 p-3">
      <div className="flex items-baseline justify-between mb-2">
        <div>
          <div className="text-[11px] uppercase tracking-wider text-purple-300 font-semibold">
            Convergence Timer
          </div>
          <div className="text-[12.5px] text-slate-200 leading-snug mt-0.5">
            Simulated time:{' '}
            <span className="font-mono text-purple-200 font-semibold">
              {elapsed >= FULL_CONVERGENCE_S
                ? `${FULL_CONVERGENCE_S}s`
                : `${elapsed.toFixed(1)}s`}
            </span>
            <span className="text-slate-400"> / {FULL_CONVERGENCE_S}s</span>
          </div>
        </div>
        <span
          className={
            'text-[10px] uppercase tracking-wider font-bold px-1.5 py-0.5 rounded ' +
            (elapsed >= FULL_CONVERGENCE_S
              ? 'bg-emerald-500/20 text-emerald-300'
              : running
                ? 'bg-purple-500/20 text-purple-200'
                : 'bg-slate-700 text-slate-300')
          }
        >
          {elapsed >= FULL_CONVERGENCE_S
            ? 'converged'
            : running
              ? `${speed}× running`
              : 'paused'}
        </span>
      </div>

      {/* Live state tally */}
      <div className="grid grid-cols-4 gap-1.5 mb-3">
        <ClassicStateChip state="BLK" count={counts.BLK} label="Blocking" />
        <ClassicStateChip state="LIS" count={counts.LIS} label="Listening" />
        <ClassicStateChip state="LRN" count={counts.LRN} label="Learning" />
        <ClassicStateChip state="FWD" count={counts.FWD} label="Forwarding" />
      </div>

      {/* Timeline rail */}
      <div className="mb-3">
        <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-2">
          Timeline
        </div>
        <ol className="relative border-l-2 border-slate-700 ml-2 space-y-2.5">
          {events.map(ev => {
            const reached = elapsed >= ev.atS
            const current =
              ev.atS <= elapsed &&
              elapsed < (ev.atS === 30 ? Infinity : ev.atS + 15)
            return (
              <li key={ev.atS} className="pl-3 relative">
                <span
                  className={
                    'absolute -left-[7px] top-1 w-3 h-3 rounded-full border-2 ' +
                    (reached
                      ? current && ev.atS !== 30
                        ? 'bg-purple-400 border-purple-300 animate-pulse'
                        : 'bg-emerald-400 border-emerald-300'
                      : 'bg-slate-800 border-slate-600')
                  }
                />
                <div className="flex items-baseline gap-2">
                  <span
                    className={
                      'font-mono text-[11px] font-semibold ' +
                      (reached ? 'text-purple-200' : 'text-slate-500')
                    }
                  >
                    {ev.atS}s
                  </span>
                  <span
                    className={
                      'text-[12px] font-medium ' +
                      (reached ? 'text-slate-100' : 'text-slate-400')
                    }
                  >
                    {ev.label}
                  </span>
                </div>
                <p className="text-[11.5px] text-slate-400 leading-snug mt-0.5">
                  {ev.detail}
                </p>
              </li>
            )
          })}
        </ol>
      </div>

      {/* Per-switch port breakdown */}
      <div>
        <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-1.5">
          Live Port States
        </div>
        <div className="space-y-1.5">
          {orderedSwitches.map(sw => {
            const ports: { portName: string; info: PortStateInfo | undefined }[] = []
            for (const l of links) {
              if (l.switch1Id === sw.id) {
                ports.push({
                  portName: l.switch1Port,
                  info: result.portStates[portKey(sw.id, l.switch1Port)],
                })
              }
              if (l.switch2Id === sw.id) {
                ports.push({
                  portName: l.switch2Port,
                  info: result.portStates[portKey(sw.id, l.switch2Port)],
                })
              }
            }
            ports.sort((a, b) =>
              a.portName.localeCompare(b.portName, undefined, { numeric: true }),
            )
            return (
              <div
                key={sw.id}
                className="rounded border border-slate-700 bg-slate-800/40 px-2 py-1.5"
              >
                <div className="text-[12px] font-semibold text-slate-200 mb-1">
                  {sw.label}
                  {sw.id === result.rootSwitchId && (
                    <span className="ml-2 text-[9px] uppercase tracking-wider text-amber-300">
                      root
                    </span>
                  )}
                </div>
                {ports.length === 0 ? (
                  <div className="text-[11px] text-slate-500 italic">
                    No active ports
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {ports.map(p => {
                      const cls = classicStateAt(p.info?.state, elapsed)
                      return (
                        <div
                          key={p.portName}
                          className="flex items-center gap-1 text-[10.5px]"
                        >
                          <span className="font-mono text-slate-400">
                            {p.portName}
                          </span>
                          <ClassicStateBadge state={cls.state} />
                          {cls.remainingInState !== null && (
                            <span className="font-mono text-[9.5px] text-slate-500">
                              {Math.max(0, Math.ceil(cls.remainingInState))}s
                            </span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <p className="mt-3 text-[11px] text-slate-400 leading-relaxed border-t border-slate-700 pt-2">
        Classic 802.1D STP takes <span className="text-slate-200">30–50s</span>{' '}
        to converge because every Root and Designated port must spend a full
        Forward Delay (15s) in Listening and again in Learning before it can
        forward. RSTP (802.1w) cuts this to a few seconds, which is why every
        modern switch runs RSTP by default.
      </p>
    </section>
  )
}

function ClassicStateChip({
  state,
  count,
  label,
}: {
  state: ClassicPortState
  count: number
  label: string
}) {
  return (
    <div
      className="rounded px-1.5 py-1 text-center"
      style={{
        background: CLASSIC_STATE_BG[state] + '22',
        border: `1px solid ${CLASSIC_STATE_BG[state]}55`,
      }}
    >
      <div
        className="text-[10px] font-bold tracking-wider"
        style={{ color: CLASSIC_STATE_BG[state] }}
      >
        {state}
      </div>
      <div className="text-[14px] font-bold text-slate-100 leading-tight">
        {count}
      </div>
      <div className="text-[9px] text-slate-400 uppercase tracking-wider">
        {label}
      </div>
    </div>
  )
}

function ClassicStateBadge({ state }: { state: ClassicPortState }) {
  return (
    <span
      className="inline-flex items-center justify-center px-1 py-px rounded text-[9px] font-bold text-white tracking-tight"
      style={{ background: CLASSIC_STATE_BG[state] }}
    >
      {state}
    </span>
  )
}

function STPInfoPanel({ message }: { message: string }) {
  return (
    <div className="space-y-3">
      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-200">
        <div className="text-xs uppercase tracking-wider font-semibold mb-1">
          Can't run STP yet
        </div>
        <p className="text-[13px] leading-relaxed">{message}</p>
      </div>
      <p className="text-[12px] text-slate-400 leading-relaxed">
        STP needs a connected set of switches with at least one link. Add or
        connect switches and try again.
      </p>
    </div>
  )
}

function STPResultsPanel({
  result,
  switches,
  links,
}: {
  result: STPResult
  switches: Switch[]
  links: Link[]
}) {
  const root = switches.find(s => s.id === result.rootSwitchId)
  if (!root) return null

  // Sort switches deterministically (by bridge ID, like the algorithm does)
  // so the breakdown reads in a stable order.
  const ordered = [...switches].sort((a, b) =>
    a.priority !== b.priority
      ? a.priority - b.priority
      : a.mac.localeCompare(b.mac),
  )

  // The "why" behind root election. We mention priority first; if more than
  // one switch shares the lowest priority, MAC tie-break gets called out.
  const minPriority = Math.min(...switches.map(s => s.priority))
  const lowestPriorityCount = switches.filter(
    s => s.priority === minPriority,
  ).length
  const rootReason =
    switches.length === 1
      ? 'It is the only switch in the topology.'
      : lowestPriorityCount === 1
        ? `It advertises the lowest bridge priority (${root.priority}). Lower priority = better, so the others defer to it.`
        : `Multiple switches share the lowest priority (${root.priority}), so the tie was broken by the lowest MAC address (${root.mac}).`

  // Per-switch view: which ports does it have, what role did each get, and
  // what's the total cost from this switch back to the root.
  const portsBySwitch = new Map<string, { portName: string; neighborLabel: string; cost: number }[]>()
  for (const sw of switches) portsBySwitch.set(sw.id, [])
  for (const l of links) {
    const sw1 = switches.find(s => s.id === l.switch1Id)
    const sw2 = switches.find(s => s.id === l.switch2Id)
    if (!sw1 || !sw2) continue
    portsBySwitch.get(sw1.id)?.push({
      portName: l.switch1Port,
      neighborLabel: sw2.label,
      cost: l.cost,
    })
    portsBySwitch.get(sw2.id)?.push({
      portName: l.switch2Port,
      neighborLabel: sw1.label,
      cost: l.cost,
    })
  }

  return (
    <div className="space-y-5">
      {/* Root bridge identity & why */}
      <section>
        <div className="text-xs uppercase tracking-wider text-amber-300 font-semibold mb-2">
          Root Bridge
        </div>
        <div className="rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-2">
          <div className="text-base font-semibold text-amber-100">
            {root.label}
          </div>
          <div className="font-mono text-[11px] text-amber-200/80 break-all">
            {result.rootBridgeId}
          </div>
        </div>
        <p className="mt-2 text-[12.5px] leading-relaxed text-slate-300">
          {rootReason}
        </p>
        <p className="mt-1 text-[11.5px] leading-relaxed text-slate-400">
          The root bridge is the reference point for the whole spanning tree.
          Every other switch computes the cheapest path back to it; that path
          is what stays unblocked.
        </p>
      </section>

      {/* Per-switch breakdown */}
      <section>
        <div className="text-xs uppercase tracking-wider text-slate-400 font-semibold mb-2">
          Per-Switch Breakdown
        </div>
        <div className="space-y-3">
          {ordered.map(sw => {
            const isRoot = sw.id === result.rootSwitchId
            const ports = (portsBySwitch.get(sw.id) ?? []).slice().sort((a, b) =>
              a.portName.localeCompare(b.portName, undefined, { numeric: true }),
            )

            // Cost-to-root for this switch: the root's own cost is 0; for
            // anyone else, find their root-port entry and read its cost.
            let costToRoot: number | null = isRoot ? 0 : null
            if (!isRoot) {
              for (const p of ports) {
                const info = result.portStates[portKey(sw.id, p.portName)]
                if (info?.state === 'root') {
                  costToRoot = info.pathCostToRoot
                  break
                }
              }
            }

            return (
              <div
                key={sw.id}
                className={
                  'rounded-md border px-3 py-2 ' +
                  (isRoot
                    ? 'border-amber-400/40 bg-amber-400/5'
                    : 'border-slate-700 bg-slate-800/40')
                }
              >
                <div className="flex items-baseline justify-between mb-1">
                  <div className="font-semibold text-slate-100">
                    {sw.label}
                    {isRoot && (
                      <span className="ml-2 text-[10px] uppercase tracking-wider text-amber-300">
                        root
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    cost to root:{' '}
                    <span className="font-mono text-slate-200">
                      {costToRoot === null ? '—' : costToRoot}
                    </span>
                  </div>
                </div>
                <div className="font-mono text-[10.5px] text-slate-500 break-all mb-2">
                  {sw.priority}.{sw.mac}
                </div>

                {ports.length === 0 ? (
                  <div className="text-[12px] text-slate-500 italic">
                    No links — switch is isolated.
                  </div>
                ) : (
                  <ul className="space-y-1.5">
                    {ports.map(p => {
                      const info =
                        result.portStates[portKey(sw.id, p.portName)]
                      const role = info?.state ?? 'blocked'
                      return (
                        <li
                          key={p.portName}
                          className="flex items-start gap-2 text-[12px] leading-snug"
                        >
                          <RoleChip role={role} />
                          <div className="flex-1 min-w-0">
                            <div className="text-slate-200">
                              <span className="font-mono">{p.portName}</span>
                              <span className="text-slate-500">
                                {' '}
                                → {p.neighborLabel}
                              </span>
                              <span className="text-slate-500">
                                {' '}
                                (link cost {p.cost})
                              </span>
                            </div>
                            <div className="text-slate-400 text-[11.5px]">
                              {info?.reason ?? 'no role assigned'}
                            </div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )
          })}
        </div>
      </section>

      <section className="text-[11.5px] text-slate-400 leading-relaxed border-t border-slate-800 pt-3">
        <p className="mb-1 text-slate-300 font-semibold">How to read this:</p>
        <p className="mb-1">
          <span className="text-emerald-400 font-semibold">RP</span> Root Port —
          the single port on a non-root switch with the lowest cost back to the
          root. Stays forwarding.
        </p>
        <p className="mb-1">
          <span className="text-emerald-400 font-semibold">DP</span> Designated
          Port — on each link, the side closer to the root (lower path cost)
          forwards traffic out of that segment. Stays forwarding.
        </p>
        <p>
          <span className="text-red-400 font-semibold">BP</span> Blocked Port —
          neither root nor designated. Logically shut down to break the loop;
          it stays in the topology for failover.
        </p>
      </section>
    </div>
  )
}

function RoleChip({ role }: { role: 'root' | 'designated' | 'blocked' }) {
  const isBlocked = role === 'blocked'
  const label = role === 'root' ? 'RP' : role === 'designated' ? 'DP' : 'BP'
  return (
    <span
      className={
        'inline-flex items-center justify-center w-7 h-5 rounded text-[10px] font-bold text-white shrink-0 ' +
        (isBlocked ? 'bg-red-600' : 'bg-emerald-600')
      }
    >
      {label}
    </span>
  )
}

// Small floating label that appears next to a port whose role just flipped.
// Stays for a few seconds so the user has time to spot it after STP reruns.
function ChangedBadge({ pt }: { pt: Pt }) {
  return (
    <div
      className="absolute changed-badge-pulse"
      style={{
        left: pt.x,
        top: pt.y - 18,
        transform: 'translate(-50%, -100%)',
        pointerEvents: 'none',
      }}
    >
      <div
        className="text-[9px] font-bold tracking-wider uppercase px-1.5 py-0.5 rounded bg-yellow-300 text-yellow-950 shadow-md whitespace-nowrap"
        style={{ border: '1px solid #ca8a04' }}
      >
        Changed
      </div>
    </div>
  )
}

// Toolbar control for restoring downed links. Shows the count and, when
// clicked, opens a small popover listing every failed link individually.
function RestoreLinkControl({
  failedLinkIds,
  links,
  switches,
  onRestore,
  onRestoreLast,
}: {
  failedLinkIds: string[]
  links: Link[]
  switches: Switch[]
  onRestore: (id: string) => void
  onRestoreLast: () => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current) return
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    if (open) {
      document.addEventListener('mousedown', onDocClick)
      return () => document.removeEventListener('mousedown', onDocClick)
    }
  }, [open])

  // Most-recent-first so the popover reads as a failure history.
  const items = [...failedLinkIds]
    .reverse()
    .map(id => {
      const link = links.find(l => l.id === id)
      if (!link) return null
      const sw1 = switches.find(s => s.id === link.switch1Id)
      const sw2 = switches.find(s => s.id === link.switch2Id)
      if (!sw1 || !sw2) return null
      return { link, sw1, sw2 }
    })
    .filter((x): x is { link: Link; sw1: Switch; sw2: Switch } => x !== null)

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => {
          if (failedLinkIds.length === 1) {
            onRestoreLast()
            return
          }
          setOpen(o => !o)
        }}
        className="px-3 h-8 text-sm rounded border bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700 inline-flex items-center gap-1.5"
        title="Bring a downed link back up"
      >
        Restore Link
        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-white/20 text-[10px] font-bold">
          {failedLinkIds.length}
        </span>
      </button>
      {open && items.length > 0 && (
        <div className="absolute left-0 top-9 z-30 w-72 rounded-md border border-slate-200 bg-white shadow-lg overflow-hidden">
          <div className="px-3 py-2 text-[11px] uppercase tracking-wider text-slate-500 font-semibold border-b border-slate-200 bg-slate-50">
            Failed links
          </div>
          <ul className="max-h-64 overflow-y-auto">
            {items.map(({ link, sw1, sw2 }) => (
              <li
                key={link.id}
                className="px-3 py-2 border-b border-slate-100 last:border-b-0 flex items-center justify-between gap-2 text-[12px]"
              >
                <span className="text-slate-700 leading-tight">
                  <span className="font-semibold">{sw1.label}</span>
                  <span className="font-mono text-slate-500"> {link.switch1Port}</span>
                  <span className="text-slate-400"> ↔ </span>
                  <span className="font-semibold">{sw2.label}</span>
                  <span className="font-mono text-slate-500"> {link.switch2Port}</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onRestore(link.id)
                    if (failedLinkIds.length <= 1) setOpen(false)
                  }}
                  className="shrink-0 px-2 h-7 text-[11px] rounded bg-emerald-600 text-white border border-emerald-600 hover:bg-emerald-700"
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

// Toolbar dropdown for loading preset scenarios. Mirrors the visual
// language of the existing RestoreLinkControl: a flat button on the left,
// a popover list of options below it. Clicking an item fires `onLoad` and
// closes the menu; clicking outside also closes it.
function ScenarioDropdown({
  scenarios,
  onLoad,
}: {
  scenarios: Scenario[]
  onLoad: (scenario: Scenario) => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current) return
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    if (open) {
      document.addEventListener('mousedown', onDocClick)
      return () => document.removeEventListener('mousedown', onDocClick)
    }
  }, [open])

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className={
          'h-8 px-3 inline-flex items-center gap-1.5 text-sm rounded border transition-colors ' +
          (open
            ? 'bg-slate-900 text-white border-slate-900'
            : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100')
        }
        title="Replace the current topology with a preset scenario"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        Load Scenario
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          aria-hidden="true"
          className={'transition-transform ' + (open ? 'rotate-180' : '')}
        >
          <path
            d="M1.5 3.5 L5 7 L8.5 3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute left-0 top-9 z-30 w-80 rounded-md border border-slate-200 bg-white shadow-lg overflow-hidden"
        >
          <div className="px-3 py-2 text-[11px] uppercase tracking-wider text-slate-500 font-semibold border-b border-slate-200 bg-slate-50">
            Preset scenarios
          </div>
          <ul>
            {scenarios.map(s => (
              <li key={s.id}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onLoad(s)
                    setOpen(false)
                  }}
                  className="w-full text-left px-3 py-2 border-b border-slate-100 last:border-b-0 hover:bg-slate-50 focus:bg-slate-50 focus:outline-none"
                >
                  <div className="text-[13px] font-medium text-slate-800">
                    {s.label}
                  </div>
                  <div className="text-[11.5px] text-slate-500 leading-snug mt-0.5">
                    {s.description}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

// Small toast stack rendered at the top of the canvas. Each toast auto-
// dismisses, but the close button is there for users who want them gone.
function NotificationStack({
  notifications,
  onDismiss,
}: {
  notifications: Notification[]
  onDismiss: (id: string) => void
}) {
  if (notifications.length === 0) return null
  return (
    <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 z-40 flex flex-col items-center gap-2">
      {notifications.map(n => (
        <div
          key={n.id}
          className="pointer-events-auto notification-pop max-w-md rounded-md border border-red-300 bg-white shadow-lg pl-3 pr-2 py-2 flex items-center gap-3"
        >
          <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-100 text-red-600 text-[11px] font-bold">
            !
          </span>
          <span className="text-[13px] text-slate-800 leading-snug">
            {n.message}
          </span>
          <button
            type="button"
            onClick={() => onDismiss(n.id)}
            className="ml-1 inline-flex items-center justify-center w-6 h-6 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

// Persistent banner shown after a preset scenario loads. Anchored to the
// top-left of the canvas so it stays visible without covering the central
// toast area, and dismissible because the prompt inside often invites the
// user to keep tinkering with the scenario after reading it once.
function ScenarioInfoBanner({
  text,
  onDismiss,
}: {
  text: string
  onDismiss: () => void
}) {
  return (
    <div className="absolute top-4 left-4 z-30 max-w-md rounded-md border border-blue-200 bg-blue-50 shadow-sm pl-3 pr-2 py-2 flex items-start gap-2">
      <span className="mt-0.5 inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-600 text-white text-[11px] font-bold shrink-0">
        i
      </span>
      <span className="text-[12.5px] text-slate-800 leading-snug">{text}</span>
      <button
        type="button"
        onClick={onDismiss}
        className="ml-1 inline-flex items-center justify-center w-6 h-6 rounded text-slate-400 hover:text-slate-700 hover:bg-blue-100 shrink-0"
        title="Dismiss"
      >
        ×
      </button>
    </div>
  )
}

function CostMathLabel({ pt, text }: { pt: Pt; text: string }) {
  return (
    <div
      className="absolute font-mono text-[10px] leading-none px-1 py-0.5 rounded bg-emerald-50 border border-emerald-300 text-emerald-800 whitespace-nowrap"
      style={{
        left: pt.x,
        top: pt.y,
        transform: 'translate(-50%, -50%)',
        pointerEvents: 'none',
      }}
    >
      {text}
    </div>
  )
}

function StepToggle({
  enabled,
  onToggle,
}: {
  enabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={onToggle}
      className={
        'h-8 px-3 inline-flex items-center gap-2 text-sm rounded border transition-colors ' +
        (enabled
          ? 'bg-blue-600 text-white border-blue-600'
          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100')
      }
      title="Walk through STP one step at a time"
    >
      <span
        className={
          'inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ' +
          (enabled ? 'bg-white/30' : 'bg-slate-300')
        }
      >
        <span
          className={
            'h-3 w-3 rounded-full bg-white transition-transform ' +
            (enabled ? 'translate-x-3' : 'translate-x-0')
          }
        />
      </span>
      Step-by-Step
    </button>
  )
}

function TransitionsToggle({
  enabled,
  onToggle,
}: {
  enabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={onToggle}
      className={
        'h-8 px-3 inline-flex items-center gap-2 text-sm rounded border transition-colors ' +
        (enabled
          ? 'bg-purple-600 text-white border-purple-600'
          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100')
      }
      title="Animate ports through Blocking → Listening → Learning → Forwarding"
    >
      <span
        className={
          'inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ' +
          (enabled ? 'bg-white/30' : 'bg-slate-300')
        }
      >
        <span
          className={
            'h-3 w-3 rounded-full bg-white transition-transform ' +
            (enabled ? 'translate-x-3' : 'translate-x-0')
          }
        />
      </span>
      Show Port Transitions
    </button>
  )
}

const TRANSITION_SPEEDS: (1 | 5 | 10 | 20)[] = [1, 5, 10, 20]

function TransitionControls({
  elapsed,
  running,
  speed,
  hasResult,
  onSpeedChange,
  onTogglePlay,
  onRestart,
}: {
  elapsed: number
  running: boolean
  speed: 1 | 5 | 10 | 20
  hasResult: boolean
  onSpeedChange: (s: 1 | 5 | 10 | 20) => void
  onTogglePlay: () => void
  onRestart: () => void
}) {
  const done = elapsed >= FULL_CONVERGENCE_S
  // The play button doubles as a Restart once the timer has bottomed out at
  // 30s, so the user can replay the convergence without hunting for a button.
  const playLabel = done ? '↻ Replay' : running ? '⏸ Pause' : '▶ Play'

  return (
    <div className="flex items-center gap-1.5 ml-1 px-2 h-8 rounded border border-slate-300 bg-slate-50">
      <button
        type="button"
        onClick={onTogglePlay}
        disabled={!hasResult}
        className={
          'px-2 h-6 text-[11px] rounded font-medium transition-colors ' +
          (hasResult
            ? 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'
            : 'bg-white text-slate-400 border border-slate-200 cursor-not-allowed')
        }
        title="Play / Pause the convergence timer"
      >
        {playLabel}
      </button>
      <button
        type="button"
        onClick={onRestart}
        disabled={!hasResult}
        className={
          'px-2 h-6 text-[11px] rounded font-medium transition-colors ' +
          (hasResult
            ? 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'
            : 'bg-white text-slate-400 border border-slate-200 cursor-not-allowed')
        }
        title="Restart the convergence timer at 0s"
      >
        ↺
      </button>
      <span className="mx-1 h-4 border-l border-slate-300" />
      <span className="text-[11px] text-slate-500 mr-0.5">Speed</span>
      {TRANSITION_SPEEDS.map(s => (
        <button
          key={s}
          type="button"
          onClick={() => onSpeedChange(s)}
          className={
            'px-1.5 h-6 text-[11px] rounded font-medium transition-colors ' +
            (speed === s
              ? 'bg-purple-600 text-white border border-purple-600'
              : 'bg-white text-slate-600 border border-slate-300 hover:bg-slate-100')
          }
          title={`${s}× simulation speed`}
        >
          {s}×
        </button>
      ))}
    </div>
  )
}

function ConvergenceHeader({
  elapsed,
  total,
  speed,
  running,
}: {
  elapsed: number
  total: number
  speed: 1 | 5 | 10 | 20
  running: boolean
}) {
  const done = elapsed >= total
  const pct = Math.min(100, Math.round((elapsed / total) * 100))
  const elapsedStr = elapsed >= total ? `${total}` : elapsed.toFixed(1)

  return (
    <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-30">
      <div className="pointer-events-auto bg-white border border-slate-200 rounded-lg shadow-md px-4 py-2 min-w-[320px]">
        <div className="flex items-baseline justify-between gap-3 mb-1.5">
          <div className="flex items-baseline gap-2">
            <span className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
              Convergence
            </span>
            <span className="font-mono text-[13px] text-slate-800">
              <span className="font-bold text-purple-700">{elapsedStr}s</span>
              <span className="text-slate-400"> / {total}s</span>
            </span>
          </div>
          <span
            className={
              'text-[10px] uppercase tracking-wider font-bold px-1.5 py-0.5 rounded ' +
              (done
                ? 'bg-emerald-100 text-emerald-700'
                : running
                  ? 'bg-purple-100 text-purple-700'
                  : 'bg-slate-100 text-slate-500')
            }
          >
            {done ? 'Converged' : running ? `${speed}× running` : 'Paused'}
          </span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
          <div
            className={
              'h-full transition-all duration-100 ' +
              (done ? 'bg-emerald-500' : 'bg-purple-500')
            }
            style={{ width: `${pct}%` }}
          />
        </div>
        {/* Three labelled tick marks underneath the bar make the 15s/30s
            forward-delay boundaries visible at a glance. */}
        <div className="relative mt-1 h-3">
          <ConvergenceTick pos={0} label="0s · LIS" />
          <ConvergenceTick pos={50} label="15s · LRN" />
          <ConvergenceTick pos={100} label="30s · FWD" />
        </div>
      </div>
    </div>
  )
}

function ConvergenceTick({ pos, label }: { pos: number; label: string }) {
  return (
    <div
      className="absolute top-0 text-[9px] font-mono text-slate-500 whitespace-nowrap"
      style={{
        left: `${pos}%`,
        transform:
          pos === 0
            ? 'translateX(0)'
            : pos === 100
              ? 'translateX(-100%)'
              : 'translateX(-50%)',
      }}
    >
      {label}
    </div>
  )
}

function StepControlBar({
  step,
  total,
  title,
  onPrev,
  onNext,
  onExit,
}: {
  step: number
  total: number
  title: string | undefined
  onPrev: () => void
  onNext: () => void
  onExit: () => void
}) {
  const atStart = step <= 1
  const atEnd = step >= total
  const pct = Math.round((step / total) * 100)

  return (
    <div className="shrink-0 border-t border-slate-200 bg-white px-4 py-3 flex items-center gap-4">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onPrev}
          disabled={atStart}
          className={
            'px-3 h-8 text-sm rounded border transition-colors ' +
            (atStart
              ? 'bg-slate-50 text-slate-400 border-slate-200 cursor-not-allowed'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100')
          }
        >
          ← Previous
        </button>
        <button
          type="button"
          onClick={onNext}
          disabled={atEnd}
          className={
            'px-3 h-8 text-sm rounded border transition-colors ' +
            (atEnd
              ? 'bg-slate-50 text-slate-400 border-slate-200 cursor-not-allowed'
              : 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700')
          }
        >
          Next →
        </button>
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-baseline justify-between text-xs text-slate-500 mb-1">
          <span>
            <span className="font-semibold text-slate-700">
              Step {step} of {total}
            </span>
            {title && (
              <span className="ml-2 text-slate-500">— {title}</span>
            )}
          </span>
          <span className="font-mono text-slate-400">{pct}%</span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
          <div
            className="h-full bg-blue-600 transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      <button
        type="button"
        onClick={onExit}
        title="Exit walkthrough (keeps the result on screen)"
        className="px-3 h-8 text-sm rounded border bg-white text-slate-700 border-slate-300 hover:bg-slate-100"
      >
        Exit Walkthrough
      </button>
    </div>
  )
}

// Render the textbook prose for each step. Computed bits (sorted bridge IDs,
// per-switch port costs, per-segment winners) are derived from the result so
// the explanation matches what's drawn on the canvas.
function StepWalkthroughPanel({
  step,
  result,
  switches,
  links,
  costToRoot,
}: {
  step: number
  result: STPResult
  switches: Switch[]
  links: Link[]
  costToRoot: Map<string, number>
}) {
  const root = switches.find(s => s.id === result.rootSwitchId)
  if (!root) return null

  if (step === 1) return <Step1Initial switches={switches} />
  if (step === 2) return <Step2Election root={root} switches={switches} />
  if (step === 3)
    return (
      <Step3RootPorts
        root={root}
        switches={switches}
        links={links}
        result={result}
        costToRoot={costToRoot}
      />
    )
  return (
    <Step4Designated
      root={root}
      switches={switches}
      links={links}
      result={result}
      costToRoot={costToRoot}
    />
  )
}

function StepHeader({ n, title, lede }: { n: number; title: string; lede: string }) {
  return (
    <header className="mb-3">
      <div className="text-[11px] uppercase tracking-wider text-blue-300 font-semibold">
        Step {n} of {TOTAL_STEPS}
      </div>
      <h3 className="text-base font-semibold text-slate-100 mt-0.5">{title}</h3>
      <p className="text-[12.5px] text-slate-400 leading-relaxed mt-1">{lede}</p>
    </header>
  )
}

function Step1Initial({ switches }: { switches: Switch[] }) {
  return (
    <div>
      <StepHeader
        n={1}
        title="Initial State"
        lede="Before any election, every switch on the network behaves as if it were the root."
      />
      <p className="text-[13px] leading-relaxed text-slate-300 mb-3">
        Every switch starts by assuming it is the Root Bridge. Each switch has
        a unique <span className="text-slate-100 font-semibold">Bridge ID</span>{' '}
        made of its{' '}
        <span className="text-slate-100">Priority</span> and{' '}
        <span className="text-slate-100">MAC address</span>. All switches begin
        sending BPDUs (Bridge Protocol Data Units) advertising their own
        Bridge ID out every port.
      </p>
      <p className="text-[12.5px] leading-relaxed text-slate-400 mb-3">
        The election is decided by comparing those Bridge IDs. We haven't done
        that comparison yet — at this stage, no switch is special.
      </p>

      <div className="rounded-md border border-slate-700 bg-slate-800/40 p-3">
        <div className="text-[11px] uppercase tracking-wider text-slate-400 mb-2 font-semibold">
          Bridge IDs being advertised
        </div>
        <ul className="space-y-1.5">
          {switches.map(sw => (
            <li
              key={sw.id}
              className="flex items-baseline justify-between gap-2 text-[12px]"
            >
              <span className="font-semibold text-slate-100">{sw.label}</span>
              <span className="font-mono text-slate-300 break-all text-right">
                {sw.priority}.{sw.mac}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function Step2Election({ root, switches }: { root: Switch; switches: Switch[] }) {
  // Same comparison the algorithm uses, surfaced for the reader.
  const sorted = [...switches].sort((a, b) =>
    a.priority !== b.priority
      ? a.priority - b.priority
      : a.mac.localeCompare(b.mac),
  )
  const minPriority = Math.min(...switches.map(s => s.priority))
  const tieOnPriority =
    switches.filter(s => s.priority === minPriority).length > 1

  return (
    <div>
      <StepHeader
        n={2}
        title="Root Bridge Election"
        lede="The switches compare the BPDUs they receive. Lowest Bridge ID wins."
      />
      <p className="text-[13px] leading-relaxed text-slate-300 mb-2">
        <span className="font-semibold text-amber-200">{root.label}</span> has
        the lowest Bridge ID (
        <span className="font-mono text-amber-200">
          {root.priority}.{root.mac}
        </span>
        ), so it becomes the{' '}
        <span className="text-amber-200 font-semibold">Root Bridge</span>.
      </p>
      <p className="text-[12.5px] leading-relaxed text-slate-400 mb-3">
        {tieOnPriority
          ? `Multiple switches advertised the same lowest priority (${minPriority}). The tie was broken by the lowest MAC address — ${root.mac}.`
          : `Priority is compared first. Lower is better, so ${minPriority} beats every other priority value on the network.`}{' '}
        Once the others receive a better BPDU, they stop claiming root and
        begin forwarding the root's BPDUs along.
      </p>

      <div className="rounded-md border border-slate-700 bg-slate-800/40 overflow-hidden">
        <div className="grid grid-cols-[auto_1fr_auto] gap-x-3 px-3 py-2 text-[10.5px] uppercase tracking-wider text-slate-400 font-semibold border-b border-slate-700">
          <span>#</span>
          <span>Switch · Bridge ID</span>
          <span className="text-right">Result</span>
        </div>
        <ul>
          {sorted.map((sw, i) => {
            const isRoot = sw.id === root.id
            return (
              <li
                key={sw.id}
                className={
                  'grid grid-cols-[auto_1fr_auto] gap-x-3 px-3 py-2 text-[12px] border-b border-slate-800 last:border-b-0 ' +
                  (isRoot ? 'bg-amber-400/10' : '')
                }
              >
                <span className="font-mono text-slate-500">{i + 1}</span>
                <span>
                  <span
                    className={
                      'font-semibold ' +
                      (isRoot ? 'text-amber-200' : 'text-slate-200')
                    }
                  >
                    {sw.label}
                  </span>
                  <div className="font-mono text-[10.5px] text-slate-400 break-all">
                    {sw.priority}.{sw.mac}
                  </div>
                </span>
                <span
                  className={
                    'self-center text-[10px] uppercase tracking-wider font-bold ' +
                    (isRoot ? 'text-amber-300' : 'text-slate-500')
                  }
                >
                  {isRoot ? 'root' : '—'}
                </span>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

// Per-switch RP analysis used by step 3. For each non-root switch we list
// every port's via-cost and call out the winning one.
type RootPortCandidate = {
  portName: string
  neighborLabel: string
  neighborCost: number
  linkCost: number
  total: number
  isRoot: boolean
}

function buildRootPortAnalysis(
  switches: Switch[],
  links: Link[],
  result: STPResult,
  costToRoot: Map<string, number>,
): { sw: Switch; candidates: RootPortCandidate[] }[] {
  return switches
    .filter(s => s.id !== result.rootSwitchId)
    .map(sw => {
      const cands: RootPortCandidate[] = []
      for (const l of links) {
        const matchSide1 = l.switch1Id === sw.id
        const matchSide2 = l.switch2Id === sw.id
        if (!matchSide1 && !matchSide2) continue
        const portName = matchSide1 ? l.switch1Port : l.switch2Port
        const neighborId = matchSide1 ? l.switch2Id : l.switch1Id
        const neighbor = switches.find(s => s.id === neighborId)
        const nc = costToRoot.get(neighborId)
        if (nc === undefined || !neighbor) continue
        const info = result.portStates[portKey(sw.id, portName)]
        cands.push({
          portName,
          neighborLabel: neighbor.label,
          neighborCost: nc,
          linkCost: l.cost,
          total: nc + l.cost,
          isRoot: info?.state === 'root',
        })
      }
      cands.sort((a, b) => a.total - b.total)
      return { sw, candidates: cands }
    })
}

function Step3RootPorts({
  root,
  switches,
  links,
  result,
  costToRoot,
}: {
  root: Switch
  switches: Switch[]
  links: Link[]
  result: STPResult
  costToRoot: Map<string, number>
}) {
  const analysis = buildRootPortAnalysis(switches, links, result, costToRoot)

  return (
    <div>
      <StepHeader
        n={3}
        title="Root Port Selection"
        lede="Each non-root switch picks exactly one port — its Root Port — that gives the cheapest path back to the root."
      />
      <p className="text-[13px] leading-relaxed text-slate-300 mb-2">
        For every port, the switch computes:
      </p>
      <p className="text-[12px] leading-relaxed text-slate-300 mb-3 px-3 py-2 rounded bg-slate-800/60 border border-slate-700 font-mono">
        cost via this port = neighbor's cost-to-root + link cost
      </p>
      <p className="text-[12.5px] leading-relaxed text-slate-400 mb-3">
        The lowest total wins. Ties are broken first by the neighbor's Bridge
        ID, then by the neighbor's port ID. The root bridge itself has no
        Root Port — it's already at the destination.
      </p>

      <div className="space-y-3">
        {analysis.length === 0 && (
          <div className="text-[12px] text-slate-400 italic">
            Only the root bridge ({root.label}) is in this topology — no Root
            Ports to elect.
          </div>
        )}
        {analysis.map(({ sw, candidates }) => {
          const winner = candidates.find(c => c.isRoot)
          return (
            <div
              key={sw.id}
              className="rounded-md border border-slate-700 bg-slate-800/40 px-3 py-2"
            >
              <div className="flex items-baseline justify-between mb-1.5">
                <div className="font-semibold text-slate-100">{sw.label}</div>
                {winner && (
                  <div className="text-[11px] text-emerald-300">
                    Root Port:{' '}
                    <span className="font-mono">{winner.portName}</span>{' '}
                    <span className="text-slate-400">
                      (cost {winner.total})
                    </span>
                  </div>
                )}
              </div>
              {candidates.length === 0 ? (
                <div className="text-[12px] text-slate-500 italic">
                  No reachable neighbors — switch is isolated from the root.
                </div>
              ) : (
                <ul className="space-y-1">
                  {candidates.map(c => (
                    <li
                      key={c.portName}
                      className="flex items-baseline justify-between gap-3 text-[12px]"
                    >
                      <span className="text-slate-300">
                        <span className="font-mono">{c.portName}</span>
                        <span className="text-slate-500"> via {c.neighborLabel}</span>
                      </span>
                      <span
                        className={
                          'font-mono text-[11.5px] ' +
                          (c.isRoot
                            ? 'text-emerald-300 font-semibold'
                            : 'text-slate-400')
                        }
                      >
                        {c.neighborCost} + {c.linkCost} = {c.total}
                        {c.isRoot && ' ← RP'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Step4Designated({
  root,
  switches,
  links,
  result,
  costToRoot,
}: {
  root: Switch
  switches: Switch[]
  links: Link[]
  result: STPResult
  costToRoot: Map<string, number>
}) {
  // Walk each segment (link) and report which side won DP and which side, if
  // any, ended up Blocked. The actual decision was made by the algorithm —
  // we just label what it produced and explain why.
  const segments = links.map(l => {
    const sw1 = switches.find(s => s.id === l.switch1Id)
    const sw2 = switches.find(s => s.id === l.switch2Id)
    if (!sw1 || !sw2) return null
    const c1 = costToRoot.get(sw1.id) ?? Infinity
    const c2 = costToRoot.get(sw2.id) ?? Infinity
    const info1 = result.portStates[portKey(sw1.id, l.switch1Port)]
    const info2 = result.portStates[portKey(sw2.id, l.switch2Port)]
    return { link: l, sw1, sw2, c1, c2, info1, info2 }
  }).filter((x): x is NonNullable<typeof x> => x !== null)

  return (
    <div>
      <StepHeader
        n={4}
        title="Designated and Blocked Ports"
        lede="With Root Ports chosen, every remaining port is classified per segment."
      />
      <p className="text-[13px] leading-relaxed text-slate-300 mb-2">
        On each link, exactly one side becomes the{' '}
        <span className="text-emerald-300 font-semibold">Designated Port</span>{' '}
        — the side with the lower cost back to the root. The root bridge's
        ports are always designated (their cost is 0). Ties are broken by the
        lower Bridge ID.
      </p>
      <p className="text-[12.5px] leading-relaxed text-slate-400 mb-3">
        Anything that isn't a Root Port and isn't a Designated Port is{' '}
        <span className="text-red-300 font-semibold">Blocked</span>. Blocking
        is what breaks the loop: the port still exists and still listens for
        BPDUs, but it doesn't forward user traffic until something fails.
      </p>

      <div className="space-y-3">
        {segments.length === 0 && (
          <div className="text-[12px] text-slate-400 italic">
            No segments to classify — only {root.label} is present.
          </div>
        )}
        {segments.map(({ link, sw1, sw2, c1, c2, info1, info2 }) => (
          <div
            key={link.id}
            className="rounded-md border border-slate-700 bg-slate-800/40 px-3 py-2"
          >
            <div className="text-[12px] text-slate-200 font-semibold mb-1">
              Segment: {sw1.label} ↔ {sw2.label}
              <span className="ml-2 text-[11px] text-slate-500 font-normal">
                (link cost {link.cost})
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 mb-2">
              <SegmentSide
                swLabel={sw1.label}
                portName={link.switch1Port}
                costToRoot={c1}
                info={info1}
              />
              <SegmentSide
                swLabel={sw2.label}
                portName={link.switch2Port}
                costToRoot={c2}
                info={info2}
              />
            </div>
            <p className="text-[11.5px] leading-relaxed text-slate-400">
              {explainSegment(sw1, sw2, c1, c2, info1, info2)}
            </p>
          </div>
        ))}
      </div>
    </div>
  )
}

function SegmentSide({
  swLabel,
  portName,
  costToRoot,
  info,
}: {
  swLabel: string
  portName: string
  costToRoot: number
  info: PortStateInfo | undefined
}) {
  const role = info?.state ?? 'blocked'
  return (
    <div className="rounded border border-slate-700 bg-slate-900/60 px-2 py-1.5 text-[11.5px]">
      <div className="flex items-center justify-between mb-0.5">
        <span className="text-slate-200 font-semibold">{swLabel}</span>
        <RoleChip role={role} />
      </div>
      <div className="text-slate-400 font-mono text-[10.5px]">
        {portName} · cost {Number.isFinite(costToRoot) ? costToRoot : '∞'}
      </div>
    </div>
  )
}

function explainSegment(
  sw1: Switch,
  sw2: Switch,
  c1: number,
  c2: number,
  info1: PortStateInfo | undefined,
  info2: PortStateInfo | undefined,
): string {
  // If either end is a Root Port, that's the deciding fact; the opposite end
  // is Designated by virtue of being closer to root on this segment.
  if (info1?.state === 'root') {
    return `${sw1.label}'s port here is its Root Port (cost ${c1}), so the other end on ${sw2.label} (cost ${c2}) becomes Designated for this segment.`
  }
  if (info2?.state === 'root') {
    return `${sw2.label}'s port here is its Root Port (cost ${c2}), so the other end on ${sw1.label} (cost ${c1}) becomes Designated for this segment.`
  }
  // Neither side is a Root Port: classic DP vs BP comparison on cost to root.
  if (c1 < c2) {
    return `${sw1.label} has the lower cost to root (${c1} < ${c2}), so its end is Designated and ${sw2.label}'s end is Blocked.`
  }
  if (c2 < c1) {
    return `${sw2.label} has the lower cost to root (${c2} < ${c1}), so its end is Designated and ${sw1.label}'s end is Blocked.`
  }
  // Tied costs: bridge ID breaks it.
  const winner =
    sw1.priority < sw2.priority ||
    (sw1.priority === sw2.priority && sw1.mac.localeCompare(sw2.mac) < 0)
      ? sw1
      : sw2
  const loser = winner === sw1 ? sw2 : sw1
  return `Both sides advertise the same cost to root (${c1}). The tie goes to the lower Bridge ID — ${winner.label} — so its end is Designated and ${loser.label}'s end is Blocked.`
}

function SidebarTab({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'flex-1 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider transition-colors ' +
        (active
          ? 'text-blue-300 border-b-2 border-blue-400 bg-slate-900'
          : 'text-slate-500 hover:text-slate-300 border-b-2 border-transparent')
      }
    >
      {children}
    </button>
  )
}

// "Wireshark-style" BPDU breakdown for whichever switch is currently selected
// on the canvas. The panel re-uses the switch selection state so clicking a
// switch on the canvas naturally updates this view.
//
// We don't model BPDU exchange dynamically — the algorithm in stp.ts gives
// us steady-state results, so the values shown here are the ones that would
// be in each switch's stored "best BPDU" once STP has converged.
function BPDUPanel({
  result,
  switches,
  links,
  selectedSwitchId,
  costToRoot,
  onSelectSwitch,
}: {
  result: STPResult | null
  switches: Switch[]
  links: Link[]
  selectedSwitchId: string | null
  costToRoot: Map<string, number>
  onSelectSwitch: (id: string) => void
}) {
  if (!result) {
    return (
      <div className="text-slate-300 leading-relaxed">
        <p className="mb-3 text-[13px]">
          BPDUs (Bridge Protocol Data Units) are the messages switches
          exchange to elect the Root Bridge and prevent loops.
        </p>
        <p className="text-[12.5px] text-slate-400 mb-3">
          Run STP to populate this view. Once converged, each switch will
          show the BPDU it's storing as the most-superior message it has
          seen.
        </p>
        <div className="rounded-md border border-slate-700 bg-slate-800/40 p-3 text-[11.5px] text-slate-400">
          A BPDU carries the Root Bridge ID, Root Path Cost, the sender's
          Bridge ID and Port ID, plus the spanning-tree timers (Hello, Max
          Age, Forward Delay).
        </div>
      </div>
    )
  }

  if (switches.length === 0) {
    return (
      <div className="text-slate-400 text-[13px]">
        No switches in the topology.
      </div>
    )
  }

  // Hops from root over the active topology. Used as a proxy for Message Age
  // (real STP increments by ~1s per switch as the BPDU is relayed).
  const hopsFromRoot = computeHopsFromRoot(result.rootSwitchId, switches, links)

  // Default to the root if nothing is selected yet — that's the most
  // interesting BPDU (the canonical one all others ultimately echo).
  const fallbackSwId =
    selectedSwitchId && switches.some(s => s.id === selectedSwitchId)
      ? selectedSwitchId
      : result.rootSwitchId
  const sel = switches.find(s => s.id === fallbackSwId) ?? switches[0]
  const root = switches.find(s => s.id === result.rootSwitchId) ?? sel

  // Reasoning context for the highlight legend.
  const minPriority = Math.min(...switches.map(s => s.priority))
  const tieOnPriorityForRoot =
    switches.filter(s => s.priority === minPriority).length > 1

  return (
    <div className="space-y-4">
      <div>
        <div className="text-[11px] uppercase tracking-wider text-slate-500 mb-2 font-semibold">
          Switch
        </div>
        <div className="flex flex-wrap gap-1.5">
          {switches.map(sw => {
            const isRoot = sw.id === result.rootSwitchId
            const isSelected = sw.id === sel.id
            return (
              <button
                key={sw.id}
                type="button"
                onClick={() => onSelectSwitch(sw.id)}
                className={
                  'px-2 py-1 rounded text-[11.5px] font-medium border transition-colors ' +
                  (isSelected
                    ? 'bg-blue-600 text-white border-blue-500'
                    : isRoot
                      ? 'bg-amber-400/10 text-amber-200 border-amber-400/40 hover:bg-amber-400/20'
                      : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700')
                }
                title={
                  isRoot
                    ? `${sw.label} (root bridge)`
                    : `Show ${sw.label}'s BPDU`
                }
              >
                {sw.label}
                {isRoot && (
                  <span className="ml-1 text-[9px] uppercase tracking-wider">
                    root
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <p className="mt-2 text-[11px] text-slate-500 leading-relaxed">
          Tip: clicking a switch on the canvas updates this panel too.
        </p>
      </div>

      <BPDUTable
        sw={sel}
        root={root}
        result={result}
        costToRoot={costToRoot}
        hops={hopsFromRoot.get(sel.id) ?? null}
        links={links}
        tieOnPriorityForRoot={tieOnPriorityForRoot}
      />

      <div className="text-[11px] text-slate-400 leading-relaxed border-t border-slate-800 pt-3 space-y-1">
        <p className="text-slate-300 font-semibold">Highlights</p>
        <p>
          <span className="inline-block w-2 h-2 rounded-sm bg-amber-400/70 mr-1.5 align-middle" />
          Field that drove an STP decision for this switch — e.g. the Root
          Path Cost that won its Root Port, or the Bridge ID that won the
          root election.
        </p>
      </div>
    </div>
  )
}

// BFS over active links to count switch hops from the root. Disconnected
// switches simply don't end up in the map.
function computeHopsFromRoot(
  rootId: string,
  switches: Switch[],
  links: Link[],
): Map<string, number> {
  const adj = new Map<string, string[]>()
  for (const sw of switches) adj.set(sw.id, [])
  for (const l of links) {
    adj.get(l.switch1Id)?.push(l.switch2Id)
    adj.get(l.switch2Id)?.push(l.switch1Id)
  }
  const hops = new Map<string, number>()
  if (!switches.some(s => s.id === rootId)) return hops
  hops.set(rootId, 0)
  const queue: string[] = [rootId]
  while (queue.length) {
    const cur = queue.shift()!
    const d = hops.get(cur)!
    for (const n of adj.get(cur) ?? []) {
      if (hops.has(n)) continue
      hops.set(n, d + 1)
      queue.push(n)
    }
  }
  return hops
}

function BPDUTable({
  sw,
  root,
  result,
  costToRoot,
  hops,
  links,
  tieOnPriorityForRoot,
}: {
  sw: Switch
  root: Switch
  result: STPResult
  costToRoot: Map<string, number>
  hops: number | null
  links: Link[]
  tieOnPriorityForRoot: boolean
}) {
  const isRoot = sw.id === result.rootSwitchId
  const swCost = costToRoot.get(sw.id)
  const rootPathCost = isRoot ? 0 : (swCost ?? null)

  // Sender Port ID: BPDUs are sent out designated ports. List them so the
  // student can see "this BPDU goes out these ports". For the root, that's
  // every one of its ports; for others, only the DPs.
  const designatedPorts: string[] = []
  for (const l of links) {
    if (l.switch1Id === sw.id) {
      const info = result.portStates[portKey(sw.id, l.switch1Port)]
      if (info?.state === 'designated') designatedPorts.push(l.switch1Port)
    }
    if (l.switch2Id === sw.id) {
      const info = result.portStates[portKey(sw.id, l.switch2Port)]
      if (info?.state === 'designated') designatedPorts.push(l.switch2Port)
    }
  }
  designatedPorts.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  )

  // Decision-driver flags. Highlights stay narrow on purpose: only the
  // field(s) that actually drove an outcome for *this* switch get the chip.
  const highlightRootBid = isRoot // its own BID won root election
  const highlightSenderBid = isRoot && tieOnPriorityForRoot // MAC tie-break
  const highlightRootPathCost = !isRoot && rootPathCost !== null // drove RP

  const senderBid = `${sw.priority}.${sw.mac}`
  const senderPortIdValue =
    designatedPorts.length === 0
      ? '— (no designated ports)'
      : designatedPorts.length === 1
        ? designatedPorts[0]
        : `${designatedPorts.join(', ')} (one per DP)`

  const rows: BPDUFieldRow[] = [
    {
      label: 'Root Bridge ID',
      value: result.rootBridgeId,
      mono: true,
      highlight: highlightRootBid,
      note: highlightRootBid
        ? 'This switch IS the root — its Bridge ID won the election (lowest in the topology).'
        : 'All switches converge on the same Root Bridge ID once STP settles.',
    },
    {
      label: 'Root Path Cost',
      value: rootPathCost === null ? '∞ (unreachable)' : String(rootPathCost),
      mono: true,
      highlight: highlightRootPathCost,
      note: highlightRootPathCost
        ? 'Lowest path cost across this switch\'s ports → its Root Port.'
        : isRoot
          ? 'Root advertises a cost of 0 — it IS the destination.'
          : undefined,
    },
    {
      label: 'Sender Bridge ID',
      value: senderBid,
      mono: true,
      highlight: highlightSenderBid,
      note: highlightSenderBid
        ? `Multiple switches share priority ${sw.priority}; the lower MAC (${sw.mac}) broke the tie.`
        : 'The Bridge ID of the switch sending this BPDU.',
    },
    {
      label: 'Sender Port ID',
      value: senderPortIdValue,
      mono: true,
      note: 'A switch sends a BPDU out each of its designated ports; the Sender Port ID identifies which port it left from.',
    },
    {
      label: 'Message Age',
      value: hops === null ? '— (unreachable)' : `${hops}s`,
      mono: true,
      note: isRoot
        ? 'The root originates BPDUs with age 0.'
        : 'Each switch increments Message Age by ~1s as it relays the BPDU.',
    },
    { label: 'Max Age', value: '20s', mono: true, note: 'Discard the stored BPDU if no refresh arrives within this window.' },
    { label: 'Hello Time', value: '2s', mono: true, note: 'How often the root originates BPDUs.' },
    { label: 'Forward Delay', value: '15s', mono: true, note: 'Time spent in Listening and again in Learning before Forwarding.' },
  ]

  return (
    <div className="rounded-md border border-slate-700 bg-slate-800/40 overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-700 bg-slate-800/80 flex items-center justify-between">
        <div className="text-[11.5px] uppercase tracking-wider text-slate-200 font-semibold">
          BPDU · {sw.label}
        </div>
        {isRoot ? (
          <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-400 text-amber-950 font-bold">
            Root
          </span>
        ) : (
          <span className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
            via {root.label}
          </span>
        )}
      </div>
      <table className="w-full">
        <tbody>
          {rows.map(r => (
            <tr
              key={r.label}
              className="border-b border-slate-700/60 last:border-b-0 align-top"
            >
              <td className="px-3 py-1.5 text-[11.5px] text-slate-400 font-medium w-[44%] whitespace-nowrap">
                {r.label}
              </td>
              <td
                className={
                  'px-3 py-1.5 text-[12px] break-all ' +
                  (r.mono ? 'font-mono ' : '') +
                  (r.highlight
                    ? 'bg-amber-400/15 text-amber-100 border-l-2 border-amber-400'
                    : 'text-slate-200')
                }
              >
                <div className="flex items-start gap-1.5">
                  {r.highlight && (
                    <span
                      className="mt-[3px] inline-block shrink-0 text-[9px] font-bold tracking-wider uppercase px-1 py-px rounded bg-amber-400 text-amber-950"
                      title="Drove an STP decision"
                    >
                      ★
                    </span>
                  )}
                  <span className="flex-1 min-w-0">{r.value}</span>
                </div>
                {r.note && (
                  <div
                    className={
                      'mt-0.5 text-[10.5px] font-sans leading-snug ' +
                      (r.highlight ? 'text-amber-200/90' : 'text-slate-500')
                    }
                  >
                    {r.note}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

type BPDUFieldRow = {
  label: string
  value: string
  mono?: boolean
  highlight?: boolean
  note?: string
}

function EmptyInspector({
  switchCount,
  linkCount,
}: {
  switchCount: number
  linkCount: number
}) {
  return (
    <div className="text-slate-400 leading-relaxed">
      <p className="mb-3">
        Select a switch to view and edit its bridge parameters.
      </p>
      <div className="text-xs text-slate-500 space-y-1">
        <div>
          Switches:{' '}
          <span className="text-slate-300">{switchCount}</span>
        </div>
        <div>
          Links:{' '}
          <span className="text-slate-300">{linkCount}</span>
        </div>
      </div>
    </div>
  )
}

// Bottom-of-canvas info bar with topology counts, STP status, and zoom
// controls. Fixed-height strip styled to feel like an IDE status line.
function TopologyInfoBar({
  switchCount,
  linkCount,
  loopCount,
  stpStatus,
  zoom,
  onZoomIn,
  onZoomOut,
  onResetView,
}: {
  switchCount: number
  linkCount: number
  loopCount: number
  stpStatus: { label: string; tone: 'idle' | 'warn' | 'ok' | 'run' }
  zoom: number
  onZoomIn: () => void
  onZoomOut: () => void
  onResetView: () => void
}) {
  const toneClass =
    stpStatus.tone === 'ok'
      ? 'bg-emerald-100 text-emerald-700 border-emerald-200'
      : stpStatus.tone === 'run'
        ? 'bg-purple-100 text-purple-700 border-purple-200'
        : stpStatus.tone === 'warn'
          ? 'bg-amber-100 text-amber-700 border-amber-200'
          : 'bg-slate-100 text-slate-600 border-slate-200'

  return (
    <div
      className="absolute bottom-0 left-0 right-0 h-8 z-20 px-3 flex items-center gap-4 border-t border-slate-200 bg-white/95 backdrop-blur text-[11.5px] text-slate-600"
      style={{ pointerEvents: 'auto' }}
    >
      <InfoStat label="Switches" value={switchCount} />
      <InfoStat label="Links" value={linkCount} />
      <InfoStat
        label="Loops"
        value={loopCount}
        valueClass={loopCount > 0 ? 'text-amber-700' : 'text-slate-700'}
      />

      <span className="h-4 w-px bg-slate-200" aria-hidden="true" />

      <div className="flex items-center gap-1.5">
        <span className="text-slate-500 uppercase tracking-wider text-[10px]">
          STP
        </span>
        <span
          className={
            'px-1.5 py-0.5 rounded border text-[10.5px] font-semibold ' +
            toneClass
          }
        >
          {stpStatus.label}
        </span>
      </div>

      <div className="ml-auto flex items-center gap-1">
        <span className="text-slate-400 text-[10px] uppercase tracking-wider mr-1">
          Zoom
        </span>
        <button
          type="button"
          onClick={onZoomOut}
          className="w-6 h-6 inline-flex items-center justify-center rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700"
          title="Zoom out"
        >
          −
        </button>
        <button
          type="button"
          onClick={onResetView}
          className="px-2 h-6 inline-flex items-center justify-center rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-mono text-[10.5px] min-w-[44px]"
          title="Reset view"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={onZoomIn}
          className="w-6 h-6 inline-flex items-center justify-center rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700"
          title="Zoom in"
        >
          +
        </button>
      </div>
    </div>
  )
}

function InfoStat({
  label,
  value,
  valueClass,
}: {
  label: string
  value: number | string
  valueClass?: string
}) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="text-slate-500 uppercase tracking-wider text-[10px]">
        {label}
      </span>
      <span
        className={
          'font-mono font-semibold text-[12px] ' + (valueClass ?? 'text-slate-700')
        }
      >
        {value}
      </span>
    </div>
  )
}

export default App
