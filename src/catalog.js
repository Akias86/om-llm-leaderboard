import rows from './puzzles.json' with { type: 'json' }
import groups from './groups.json' with { type: 'json' }

export const puzzles = new Map(rows.map(([id, name, type, collection, base64]) => {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
  return [id, { id, name, type, collection, ...groups[id], bytes }]
}))

export const publicPuzzles = Array.from(puzzles.values(), ({ bytes, ...metadata }) => metadata)
