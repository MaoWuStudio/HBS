// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'

type Favorite = { id: string; name: string }
const key = 'hbs.marketplace.favorites.v1'

function read(): Favorite[] {
  const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]')
  if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object'
    || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string')) throw new Error('invalid favorites')
  return value
}

export function useMarketplaceFavorites(onFailure: () => void) {
  const [items, setItems] = useState<Favorite[]>(() => {
    try { return read() } catch { return [] }
  })
  useEffect(() => {
    const reload = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return
      try { setItems(read()) } catch { onFailure() }
    }
    window.addEventListener('storage', reload)
    return () => window.removeEventListener('storage', reload)
  }, [onFailure])
  const ids = new Set(items.map(item => item.id))
  function toggle({ id, name }: Favorite) {
    try {
      const latest = read()
      const rest = latest.filter(item => item.id !== id)
      const next = ids.has(id) ? rest : [{ id, name }, ...rest]
      window.localStorage.setItem(key, JSON.stringify(next))
      setItems(next)
    } catch { onFailure() }
  }
  return { items, ids, toggle }
}
