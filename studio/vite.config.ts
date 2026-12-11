import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"

// Local and over the tailnet only: 127.0.0.1, never 0.0.0.0.
export default defineConfig({
  plugins: [tailwindcss()],
  server: { host: "127.0.0.1", port: 5179, strictPort: true, allowedHosts: [".ts.net"] },
  preview: { host: "127.0.0.1", port: 4174, allowedHosts: [".ts.net"] }
})
