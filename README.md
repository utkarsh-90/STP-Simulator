# STP Simulator

A browser-based tool that simulates the Spanning Tree Protocol (IEEE 802.1D) step by step. Built for IFT 598 Advanced Networking at ASU.

The idea is simple - instead of just seeing which ports STP blocks in Packet Tracer, this tool shows you *why* it makes each decision. You build a topology, run the algorithm, and walk through each step: root bridge election, root port selection, designated ports, and blocked ports.

## how to run it

```
npm install
npm run dev
```

Opens on localhost:5173.

## what you can do

Build a topology by placing switches and connecting them. Run STP and step through the algorithm one decision at a time. Break links to see how the network reconverges. Load preset scenarios or build your own.

You can also look at BPDU details per switch, watch port state transitions (Blocking -> Listening -> Learning -> Forwarding) with timers, and export/import topologies as JSON.

### keyboard shortcuts

- `S` - add switch mode
- `L` - add link mode
- `R` - run STP
- `Delete` / `Backspace` - remove the selected switch or link
- `Esc` - cancel current mode / clear selection
- `←` / `→` - step backward/forward through the walkthrough

### canvas

Scroll to zoom, drag empty space to pan. The bar at the bottom shows switch count, link count, loop count, and STP status.

## tech stack

React, TypeScript, Vite, Tailwind CSS. Everything runs client-side, no backend.

## project structure

```
src/
  App.tsx        - everything UI: canvas, toolbar, sidebar, walkthrough, BPDU view
  stp.ts         - the algorithm itself (root election, RP/DP/blocked selection)
  scenarios.ts   - preset topologies you can load from the toolbar
  types.ts       - Switch and Link types shared between UI and algorithm
  index.css      - a few keyframe animations on top of Tailwind
  main.tsx       - React entry point
```

`stp.ts` is independent of the UI - it takes a list of switches and links and returns which port on which switch got which role, with a short reason string for each. `App.tsx` does the rendering and all the interactive bits on top of that.
