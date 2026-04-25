// Hardcoded preset topologies that the user can load from the toolbar with
// one click. Each scenario picks tidy canvas coordinates, deterministic MAC
// addresses (so root election outcomes are predictable enough to teach), and
// a one-line "what to look for" description that's surfaced on the canvas
// after loading.

import type { Link, Switch } from './types'

// These mirror the defaults used elsewhere in the app. Duplicated here to
// keep this module independent and avoid pulling App.tsx into a circular
// import.
const DEFAULT_PRIORITY = 32768
const DEFAULT_COST = 19

export type ScenarioSwitchSpec = {
  // Numeric label index — becomes both the id (`sw-${n}`) and the displayed
  // label (`SW${n}`). Keeping the namespace dense (1..N) means the description
  // text can refer to "SW1" / "SW3" unambiguously.
  n: number
  x: number
  y: number
  priority?: number
}

export type ScenarioLinkSpec = {
  a: number
  b: number
  cost?: number
}

export type Scenario = {
  id: string
  label: string
  description: string
  switches: ScenarioSwitchSpec[]
  links: ScenarioLinkSpec[]
}

// Build a deterministic, low MAC like 00:00:00:00:00:0X for switch n. Using
// the switch number as the last byte keeps MAC ordering identical to label
// ordering, which makes priority-based root election easy to reason about
// in the explanatory text.
function macForSwitch(n: number): string {
  const tail = n.toString(16).padStart(2, '0').toUpperCase()
  return `00:00:00:00:00:${tail}`
}

export type BuiltScenario = {
  switches: Switch[]
  links: Link[]
  // Seeds the App's id counters so any switches/links the user adds AFTER
  // loading a scenario get fresh, non-conflicting ids.
  nextSwitchSeed: number
  nextLinkSeed: number
}

// Materialize a scenario spec into the concrete Switch/Link arrays the app
// expects. Port names are assigned in scenario-link order (`Fa0/1`, `Fa0/2`,
// ...) per switch — same scheme the manual "Add Link" flow uses.
export function buildScenario(scenario: Scenario): BuiltScenario {
  const portCounter = new Map<number, number>()

  const switches: Switch[] = scenario.switches
    .slice()
    .sort((a, b) => a.n - b.n)
    .map(spec => {
      portCounter.set(spec.n, 1)
      return {
        id: `sw-${spec.n}`,
        label: `SW${spec.n}`,
        x: spec.x,
        y: spec.y,
        priority: spec.priority ?? DEFAULT_PRIORITY,
        mac: macForSwitch(spec.n),
        // Filled in below once we know how many ports each switch consumed.
        nextPort: 1,
      }
    })

  const links: Link[] = scenario.links.map((spec, idx) => {
    const aPort = portCounter.get(spec.a) ?? 1
    const bPort = portCounter.get(spec.b) ?? 1
    portCounter.set(spec.a, aPort + 1)
    portCounter.set(spec.b, bPort + 1)
    return {
      id: `lnk-${idx + 1}`,
      switch1Id: `sw-${spec.a}`,
      switch1Port: `Fa0/${aPort}`,
      switch2Id: `sw-${spec.b}`,
      switch2Port: `Fa0/${bPort}`,
      cost: spec.cost ?? DEFAULT_COST,
    }
  })

  for (const sw of switches) {
    const n = Number(sw.id.slice(3))
    sw.nextPort = portCounter.get(n) ?? 1
  }

  const maxSwN = scenario.switches.reduce((m, s) => Math.max(m, s.n), 0)

  return {
    switches,
    links,
    nextSwitchSeed: maxSwN + 1,
    nextLinkSeed: scenario.links.length + 1,
  }
}

// All scenarios share a roughly 950 × 500 working area starting near the
// top-left of the canvas — that fits comfortably even when the sidebar is
// wide and the screen isn't full-HD.
export const SCENARIOS: Scenario[] = [
  {
    id: 'triangle',
    label: 'Triangle (3 Switches)',
    description:
      "Triangle topology — 3 switches in a loop. Try changing SW1's priority and re-running STP.",
    switches: [
      { n: 1, x: 360, y: 180 },
      { n: 2, x: 620, y: 180 },
      { n: 3, x: 490, y: 400 },
    ],
    links: [
      { a: 1, b: 2 },
      { a: 2, b: 3 },
      { a: 1, b: 3 },
    ],
  },
  {
    id: 'ring4',
    label: 'Ring (4 Switches)',
    description:
      'Ring topology — 4 switches in a square. Watch how STP blocks one port to break the loop while keeping every switch reachable.',
    switches: [
      { n: 1, x: 320, y: 160 },
      { n: 2, x: 640, y: 160 },
      { n: 3, x: 640, y: 440 },
      { n: 4, x: 320, y: 440 },
    ],
    links: [
      { a: 1, b: 2 },
      { a: 2, b: 3 },
      { a: 3, b: 4 },
      { a: 4, b: 1 },
    ],
  },
  {
    id: 'redundant-core',
    label: 'Redundant Core (5 Switches)',
    description:
      'Realistic enterprise design — 2 cross-connected core switches with 3 access switches dual-homed to both cores. Several blocked ports keep the redundant paths loop-free.',
    switches: [
      { n: 1, x: 360, y: 150 },
      { n: 2, x: 680, y: 150 },
      { n: 3, x: 250, y: 440 },
      { n: 4, x: 520, y: 440 },
      { n: 5, x: 790, y: 440 },
    ],
    links: [
      { a: 1, b: 2 },
      { a: 1, b: 3 },
      { a: 2, b: 3 },
      { a: 1, b: 4 },
      { a: 2, b: 4 },
      { a: 1, b: 5 },
      { a: 2, b: 5 },
    ],
  },
  {
    id: 'priority-override',
    label: 'Priority Override',
    description:
      'Triangle with SW3 set to priority 4096 — SW3 wins the root election despite having a higher MAC than SW1 and SW2. Lower priority always beats lower MAC.',
    switches: [
      { n: 1, x: 360, y: 180 },
      { n: 2, x: 620, y: 180 },
      { n: 3, x: 490, y: 400, priority: 4096 },
    ],
    links: [
      { a: 1, b: 2 },
      { a: 2, b: 3 },
      { a: 1, b: 3 },
    ],
  },
  {
    id: 'mixed-costs',
    label: 'Mixed Costs',
    description:
      'Ring of 4 switches with mixed link costs (2, 19, 100). SW2 reaches the root through SW3 + SW4 because the direct 100-cost link is more expensive than the long way around.',
    switches: [
      { n: 1, x: 320, y: 160 },
      { n: 2, x: 640, y: 160 },
      { n: 3, x: 640, y: 440 },
      { n: 4, x: 320, y: 440 },
    ],
    links: [
      { a: 1, b: 2, cost: 100 },
      { a: 2, b: 3, cost: 19 },
      { a: 3, b: 4, cost: 2 },
      { a: 4, b: 1, cost: 19 },
    ],
  },
]
