import React from 'react'
import ReactDOM from 'react-dom/client'
import iptvIcon from '../../../assets/iptv-icon.svg'
import App from './App'
import './styles.css'

interface RendererErrorState {
  error: Error | null
}

class RendererErrorBoundary extends React.Component<React.PropsWithChildren, RendererErrorState> {
  state: RendererErrorState = { error: null }

  static getDerivedStateFromError(error: Error): RendererErrorState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('IPTV renderer failed:', error, info.componentStack)
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return <main className="renderer-fallback"><div className="modal-icon"><img className="fallback-logo" src={iptvIcon} alt="" /></div><h1>IPTV encountered an app error.</h1><p>Your provider login is unchanged. Share the diagnostic below so we can fix the cause.</p><pre className="renderer-error-detail">{this.state.error.name}: {this.state.error.message}</pre><button className="submit-button" onClick={() => window.location.reload()} type="button">Reload app</button></main>
    }
    return this.props.children
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RendererErrorBoundary><App /></RendererErrorBoundary>
  </React.StrictMode>,
)