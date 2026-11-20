import { useState } from 'react'

export default function App() {
  const [version, setVersion] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function readVersion() {
    try {
      setError(null)
      setVersion(await window.renamer.getAppVersion())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 px-6 text-slate-100">
      <section className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900/60 p-10 text-center shadow-2xl">
        <p className="text-xs font-semibold uppercase tracking-[0.25em] text-emerald-400">
          Renamer
        </p>
        <h1 className="mt-4 text-3xl font-bold tracking-tight">Hello World</h1>
        <p className="mt-3 text-sm leading-6 text-slate-400">
          Bulk folder renaming, built for safety and reversibility.
        </p>

        <button
          type="button"
          onClick={readVersion}
          className="mt-8 rounded-lg bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-slate-950 transition-colors hover:bg-emerald-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
        >
          Check app version
        </button>

        {version && (
          <p className="mt-5 text-sm text-slate-300">
            Electron app version: <span className="font-mono text-emerald-300">{version}</span>
          </p>
        )}
        {error && <p className="mt-5 text-sm text-red-400">IPC error: {error}</p>}

        <p className="mt-8 border-t border-slate-800 pt-5 text-xs text-slate-500">
          Main process · Preload bridge · React renderer · Tailwind CSS
        </p>
      </section>
    </main>
  )
}
