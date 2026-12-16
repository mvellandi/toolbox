import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { accessSync, constants, readFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

async function until<T>(check: () => T | Promise<T>, description: string) {
  const end = Date.now() + 8_000
  while (Date.now() < end) {
    const result = await check()
    if (result) return result
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

/** An isolated browser profile for optional keyboard integration tests. */
export async function keyboardBrowser(binary: string, profile: string) {
  accessSync(binary, constants.X_OK)
  const chrome = spawn(binary, ["--headless", "--no-first-run", "--disable-background-networking", "--disable-component-update",
    "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" })
  const closed = once(chrome, "close")
  let socket: WebSocket | undefined
  async function close() {
    socket?.close()
    chrome.kill()
    await closed
  }
  try {
    const port = await until(() => {
      try { return readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0] }
      catch { return undefined }
    }, "Chrome")
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>
    const target = targets.find(({ type }) => type === "page")
    assert.ok(target)
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    socket = ws
    await once(ws, "open")
    let next = 0
    const waiting = new Map<number, (message: { result: unknown; error?: unknown }) => void>()
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result: unknown; error?: unknown }
      if (message.id !== undefined) waiting.get(message.id)?.(message)
    })
    function send<T = unknown>(method: string, params: Record<string, unknown> = {}) {
      const id = ++next
      return new Promise<T>((resolve, reject) => {
        const timeout = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out`)) }, 5000)
        waiting.set(id, ({ result, error }) => {
          clearTimeout(timeout)
          waiting.delete(id)
          if (error) reject(new Error(`${method}: ${JSON.stringify(error)}`))
          else resolve(result as T)
        })
        ws.send(JSON.stringify({ id, method, params }))
      })
    }
    async function read<T>(expression: string) {
      const value = await send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression, returnByValue: true })
      assert.equal(value.exceptionDetails, undefined, expression)
      return value.result.value
    }
    async function key(key: "Tab" | "Enter") {
      const windowsVirtualKeyCode = { Tab: 9, Enter: 13 }[key]
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode, ...(key === "Enter" && { text: "\r" }) })
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode })
    }
    async function focus(expression: string) {
      for (let tabs = 0; tabs < 60; tabs++) {
        if (await read<boolean>(`Boolean(${expression})`)) return
        await key("Tab")
      }
      throw new Error(`Tab order did not reach ${expression}`)
    }
    return {
      async navigate(url: string) { await send("Page.navigate", { url }) },
      async text(text: string) { await send("Input.insertText", { text }) },
      async find(text: string) {
        await until(() => read<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`), text)
      },
      async press(label: string) {
        await focus(`document.activeElement?.textContent === ${JSON.stringify(label)}`)
        await key("Enter")
      },
      async field(id: string) { await focus(`document.activeElement?.id === ${JSON.stringify(id)}`) },
      key, read, close
    }
  } catch (error) {
    await close()
    throw error
  }
}
