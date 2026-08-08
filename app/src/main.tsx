import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import AppV2 from './AppV2'
import TicketSkin from './v2/skins/TicketSkin'
import { loadDevDeployment } from './v2/devChain'
import './styles.css'

const root = createRoot(document.getElementById('root')!)

// Local dev fork (sim/dev.sh) takes over the app shell whenever it's found running, so
// `npm run dev` against a live sim/dev.sh needs no env configuration at all. TicketSkin is the
// chosen design; the earlier explorations live in archive/skins/ (outside the compile path) for
// reference. Otherwise the app always renders the v2 lottery pool shell.
void loadDevDeployment().then((devDeployment) => {
  root.render(
    <StrictMode>
      {devDeployment ? <TicketSkin /> : <AppV2 />}
    </StrictMode>,
  )
})
