import type { Link, Switch } from './types'

// We key port states by `${switchId}:${portName}` so the UI can look up the
// state of any given physical port without ambiguity (a switch can have many
// ports, and parallel links between two switches each get their own).
export type PortKey = string

export type PortState = 'root' | 'designated' | 'blocked'

export type PortStateInfo = {
  state: PortState
  pathCostToRoot: number
  reason: string
}

export type STPResult = {
  rootBridgeId: string
  rootSwitchId: string
  portStates: Record<PortKey, PortStateInfo>
}

// Classic 802.1D port states. The simulator uses these for the convergence
// timer visualization, where Root and Designated ports walk Listening →
// Learning → Forwarding while Blocked ports stay in Blocking.
export type ClassicPortState = 'BLK' | 'LIS' | 'LRN' | 'FWD'

// Standard 802.1D Forward Delay timer is 15s, applied twice (once for
// Listening, once for Learning) for a 30s total convergence to Forwarding.
export const FORWARD_DELAY_S = 15
export const FULL_CONVERGENCE_S = 30

// Compute the current classic state of a port given its STP role and how
// many simulated seconds have elapsed since convergence kicked off.
//   - blocked / no role  → always BLK
//   - root / designated  → LIS for [0, 15), LRN for [15, 30), then FWD
// `remainingInState` is the seconds left in the *current* state, used to
// drive a small countdown badge in the UI; null when the state is terminal.
export function classicStateAt(
  stpState: PortState | undefined,
  elapsedS: number,
): { state: ClassicPortState; remainingInState: number | null } {
  if (!stpState || stpState === 'blocked') {
    return { state: 'BLK', remainingInState: null }
  }
  if (elapsedS < FORWARD_DELAY_S) {
    return { state: 'LIS', remainingInState: FORWARD_DELAY_S - elapsedS }
  }
  if (elapsedS < FULL_CONVERGENCE_S) {
    return { state: 'LRN', remainingInState: FULL_CONVERGENCE_S - elapsedS }
  }
  return { state: 'FWD', remainingInState: null }
}

export function portKey(switchId: string, portName: string): PortKey {
  return `${switchId}:${portName}`
}

// Bridge ID is conceptually `${priority}.${mac}`. Priority is compared
// numerically first; on a tie, MAC strings break the tie alphabetically
// (which matches a byte-wise compare since MACs are uppercase hex).
function compareBridgeId(a: Switch, b: Switch): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  return a.mac.localeCompare(b.mac)
}

function bridgeIdString(sw: Switch): string {
  return `${sw.priority}.${sw.mac}`
}

// Port names look like "Fa0/3". We compare by the trailing number so Fa0/2
// sorts before Fa0/10 the way a human expects, then fall back to the full
// string just in case.
function comparePortId(a: string, b: string): number {
  const na = Number(a.match(/(\d+)$/)?.[1] ?? 0)
  const nb = Number(b.match(/(\d+)$/)?.[1] ?? 0)
  if (na !== nb) return na - nb
  return a.localeCompare(b)
}

// Each entry is "this switch has a port named X, and the other end of that
// link is switch Y on port Z, with link cost C".
type PortInfo = {
  portName: string
  linkCost: number
  neighborId: string
  neighborPort: string
}

export function runSTP(switches: Switch[], links: Link[]): STPResult {
  const portStates: Record<PortKey, PortStateInfo> = {}

  if (switches.length === 0) {
    return { rootBridgeId: '', rootSwitchId: '', portStates }
  }

  // ---- 1. Root bridge election -------------------------------------------
  // Lowest bridge ID wins. Just a reduce over the list.
  const root = switches.reduce((best, s) =>
    compareBridgeId(s, best) < 0 ? s : best,
  )

  // Build per-switch adjacency from the link list. A link contributes one
  // PortInfo on each end.
  const portsBySwitch = new Map<string, PortInfo[]>()
  for (const sw of switches) portsBySwitch.set(sw.id, [])
  for (const link of links) {
    portsBySwitch.get(link.switch1Id)?.push({
      portName: link.switch1Port,
      linkCost: link.cost,
      neighborId: link.switch2Id,
      neighborPort: link.switch2Port,
    })
    portsBySwitch.get(link.switch2Id)?.push({
      portName: link.switch2Port,
      linkCost: link.cost,
      neighborId: link.switch1Id,
      neighborPort: link.switch1Port,
    })
  }

  // ---- 2. Shortest path cost from every switch to root -------------------
  // Real STP converges to this via flooded BPDUs, but the steady-state result
  // is just the shortest weighted path. Dijkstra is overkill for tiny graphs
  // but it's clean and obviously correct, so use it.
  const switchById = new Map(switches.map(s => [s.id, s]))
  const costToRoot = new Map<string, number>()
  for (const sw of switches) costToRoot.set(sw.id, Infinity)
  costToRoot.set(root.id, 0)

  const visited = new Set<string>()
  while (visited.size < switches.length) {
    let u: string | null = null
    let uCost = Infinity
    for (const sw of switches) {
      if (visited.has(sw.id)) continue
      const c = costToRoot.get(sw.id)!
      if (c < uCost) {
        uCost = c
        u = sw.id
      }
    }
    // No reachable unvisited node left — the rest are disconnected from root.
    if (u === null) break
    visited.add(u)
    for (const p of portsBySwitch.get(u) ?? []) {
      const alt = uCost + p.linkCost
      if (alt < (costToRoot.get(p.neighborId) ?? Infinity)) {
        costToRoot.set(p.neighborId, alt)
      }
    }
  }

  // ---- 3. Root port selection (one per non-root switch) ------------------
  // For each port, "cost to root via this port" = neighbor's cost-to-root
  // + this link's cost. Pick the lowest, with the standard tie-break order.
  const rootPortKeys = new Set<PortKey>()
  for (const sw of switches) {
    if (sw.id === root.id) continue
    const ports = portsBySwitch.get(sw.id) ?? []
    if (ports.length === 0) continue

    let bestPort: PortInfo | null = null
    let bestCost = Infinity
    let bestNeighbor: Switch | null = null

    for (const p of ports) {
      const neighbor = switchById.get(p.neighborId)
      if (!neighbor) continue
      const neighborCost = costToRoot.get(p.neighborId) ?? Infinity
      // If the neighbor can't reach root, this port can't carry a path either.
      if (neighborCost === Infinity) continue
      const viaCost = neighborCost + p.linkCost

      if (bestPort === null || viaCost < bestCost) {
        bestPort = p
        bestCost = viaCost
        bestNeighbor = neighbor
        continue
      }
      if (viaCost === bestCost && bestNeighbor) {
        // Tie-break a: lower sending bridge ID.
        const cmpBid = compareBridgeId(neighbor, bestNeighbor)
        if (cmpBid < 0) {
          bestPort = p
          bestNeighbor = neighbor
        } else if (
          cmpBid === 0 &&
          // Tie-break b: lower sending port ID. Only meaningful when the
          // neighbor is literally the same switch (parallel links).
          comparePortId(p.neighborPort, bestPort.neighborPort) < 0
        ) {
          bestPort = p
          bestNeighbor = neighbor
        }
      }
    }

    if (bestPort) {
      const key = portKey(sw.id, bestPort.portName)
      rootPortKeys.add(key)
      portStates[key] = {
        state: 'root',
        pathCostToRoot: bestCost,
        reason: `root port - lowest cost path to root (${bestCost} via ${bestPort.portName})`,
      }
    }
  }

  // ---- 4. Designated port selection (one per link/segment) ---------------
  // On each segment, whichever side advertises the lower cost-to-root is the
  // one that gets to forward toward the root from this segment. Ties go to
  // the lower bridge ID. The root's own ports always win because their cost
  // is 0 — that falls out of the comparison naturally.
  for (const link of links) {
    const sw1 = switchById.get(link.switch1Id)
    const sw2 = switchById.get(link.switch2Id)
    if (!sw1 || !sw2) continue

    const c1 = costToRoot.get(sw1.id) ?? Infinity
    const c2 = costToRoot.get(sw2.id) ?? Infinity

    let winnerSide: 1 | 2
    let reason: string

    if (c1 < c2) {
      winnerSide = 1
      reason = `designated - ${sw1.label} has lower cost to root (${c1}) vs ${sw2.label} (${c2}) on this segment`
    } else if (c2 < c1) {
      winnerSide = 2
      reason = `designated - ${sw2.label} has lower cost to root (${c2}) vs ${sw1.label} (${c1}) on this segment`
    } else {
      const cmp = compareBridgeId(sw1, sw2)
      if (cmp <= 0) {
        winnerSide = 1
        reason = `designated - tied cost (${c1}); ${sw1.label} wins on lower bridge ID`
      } else {
        winnerSide = 2
        reason = `designated - tied cost (${c2}); ${sw2.label} wins on lower bridge ID`
      }
    }

    const winnerSw = winnerSide === 1 ? sw1 : sw2
    const winnerPort = winnerSide === 1 ? link.switch1Port : link.switch2Port
    const winnerCost = winnerSide === 1 ? c1 : c2
    const key = portKey(winnerSw.id, winnerPort)

    // Don't clobber a root port assignment. In a correct STP run a port can't
    // be both root and designated, but if costs collide weirdly we'd rather
    // keep the root-port label since that's what the switch actually uses.
    if (!rootPortKeys.has(key)) {
      portStates[key] = {
        state: 'designated',
        pathCostToRoot: winnerCost,
        reason,
      }
    }
  }

  // The root bridge's own ports are always designated. The loop above usually
  // covers them, but if a root port has no neighbor reachable to root (e.g.
  // unreachable cost) the comparison can fall through. Make it explicit.
  for (const p of portsBySwitch.get(root.id) ?? []) {
    const key = portKey(root.id, p.portName)
    if (!portStates[key] || portStates[key].state === 'blocked') {
      portStates[key] = {
        state: 'designated',
        pathCostToRoot: 0,
        reason: 'designated - root bridge ports are always designated',
      }
    }
  }

  // ---- 5. Anything left over is blocked ----------------------------------
  for (const sw of switches) {
    for (const p of portsBySwitch.get(sw.id) ?? []) {
      const key = portKey(sw.id, p.portName)
      if (portStates[key]) continue
      const swCost = costToRoot.get(sw.id) ?? Infinity
      portStates[key] = {
        state: 'blocked',
        pathCostToRoot: swCost,
        reason: 'blocked - not root port, not designated on this segment',
      }
    }
  }

  return {
    rootBridgeId: bridgeIdString(root),
    rootSwitchId: root.id,
    portStates,
  }
}
