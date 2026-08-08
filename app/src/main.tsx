import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import AppV2 from './AppV2'
import TicketSkin from './v2/skins/TicketSkin'
import { loadDevDeployment } from './v2/devChain'
import './styles.css'

const root = createRoot(document.getElementById('root')!)

// Local dev fork (sim/dev.sh) takes over the app shell whenever it's found running, so
// `npm run dev` against a live sim/dev.sh needs no env configuration at all. TicketSkin
// (`v2/skins/TicketSkin.tsx`) is the chosen design; earlier design explorations have been
// removed. Otherwise the app always renders the v2 lottery pool shell.
void loadDevDeployment().then((devDeployment) => {
  root.render(
    <StrictMode>
      {devDeployment ? <TicketSkin /> : <AppV2 />}
    </StrictMode>,
  )
})
