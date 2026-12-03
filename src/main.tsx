import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { initializeAppearance } from './lib/appearance'
import { initializeInstalledAppearance } from './lib/installed-appearance'
import './theme.css'
import './styles.css'
import './mobile-system-bar.css'

initializeAppearance()
initializeInstalledAppearance()
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
