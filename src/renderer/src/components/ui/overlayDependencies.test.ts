import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

/**
 * Menus and dialogs share the click lock on `body` through module state in this package. With two copies, closing a
 * dialog opened from a menu put the menu's lock back and nothing could be clicked any more.
 */
it('installs one copy of the overlay layer used by menus and dialogs', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, unknown> }
  const copies = Object.keys(lock.packages).filter((path) => path.endsWith('/@radix-ui/react-dismissable-layer'))
  expect(copies, 'update react-dialog and react-dropdown-menu together').toHaveLength(1)
})
