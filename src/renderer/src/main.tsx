import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './index.css'

// Apply the saved direction before the first paint, so the window never
// flashes the other palette on launch.
try {
  const saved = localStorage.getItem('renamer-theme')
  document.documentElement.dataset.theme = saved === 'darkroom' ? 'darkroom' : 'paper'
} catch {
  document.documentElement.dataset.theme = 'paper'
}

const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element #root was not found in index.html')
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
)
