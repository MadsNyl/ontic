// Tailwind and the effectcn theme, then the studio's canvas styles.
import "./styles/tailwind.css"
import "./styles/studio.css"
import { Effect, Layer } from "effect"
import { BrowserHost } from "effect/ui/html"
import { App } from "./App.ts"

Layer.launch(BrowserHost.mount(App, {}, document.getElementById("app")!)).pipe(Effect.runFork)
