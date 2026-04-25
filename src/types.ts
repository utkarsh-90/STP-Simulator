// Shared domain types. Kept in their own file so the algorithm in stp.ts and
// the UI in App.tsx don't have to import from each other.

export type Switch = {
  id: string
  label: string
  x: number
  y: number
  priority: number
  mac: string
  // Tracks the next port number to hand out when this switch gets a new link.
  nextPort: number
}

export type Link = {
  id: string
  switch1Id: string
  switch1Port: string
  switch2Id: string
  switch2Port: string
  cost: number
}
