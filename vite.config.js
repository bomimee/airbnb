import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // The local and test databases and the browser tests' results. The
    // databases write all the time: watching them keeps the CPU busy and
    // reloads the page for nothing (PLAN #190).
    watch: { ignored: ['**/.test-tools/**'] },
  },
})
