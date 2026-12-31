import { useSyncExternalStore } from 'react'

const query = (): MediaQueryList | undefined =>
  typeof window === 'undefined' ? undefined : window.matchMedia?.('(max-width: 767px)')

function subscribe(onChange: () => void): () => void {
  const mq = query()
  mq?.addEventListener('change', onChange)
  return () => mq?.removeEventListener('change', onChange)
}

/** Phone width, the same limit the app shell uses for its single column. */
export function useNarrowViewport(): boolean {
  return useSyncExternalStore(subscribe, () => query()?.matches ?? false, () => false)
}
