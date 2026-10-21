import type { DesktopBridge } from '../../shared/provider'

declare global {
  interface Window {
    desktop: DesktopBridge
  }
}

export {}