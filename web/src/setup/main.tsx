import React from 'react'
import { createRoot } from 'react-dom/client'
import { SetupWizard } from './SetupWizard.js'
import './setup.css'

createRoot(document.getElementById('root')!).render(<SetupWizard />)
