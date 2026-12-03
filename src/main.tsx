import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { initializeAppearance } from './lib/appearance'
import './theme.css'
import './styles.css'
import './mobile-system-bar.css'

initializeAppearance()
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
