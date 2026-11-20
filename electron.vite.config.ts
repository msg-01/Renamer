import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// electron-vite builds the three Electron layers independently:
//   src/main/index.ts       -> out/main/index.js       (Node, full FS access)
//   src/preload/index.ts    -> out/preload/index.js    (secure IPC bridge)
//   src/renderer/index.html -> out/renderer/           (React + Tailwind UI)
export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    plugins: [react(), tailwindcss()]
  }
})
