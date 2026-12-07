import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

function Dashboard() {
  const [data, update] = useState(null)
  const [offline, setOffline] = useState(false)
  const [filter, setFilter] = useState('All requests')
  useEffect(() => {
    let active = true
    let timer
    async function refresh() {
      try {
        const response = await fetch('/api/activity', {
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) throw Error()
        const activity = await response.json()
        if (active) {
          update(activity)
          setOffline(false)
        }
      } catch {
        if (active) setOffline(true)
      }
      if (active) timer = setTimeout(refresh, 2000)
    }
    refresh()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [])
  const rows = data?.recent || []
  const latencies = rows.map((r) => r.latency_ms).sort((a, b) => a - b)
  const metrics = [
    ['Requests', data ? rows.length : '—'],
    [
      'Success rate',
      rows.length
        ? Math.round(
            (100 * rows.filter((r) => r.status === 200).length) / rows.length,
          ) + '%'
        : '—',
    ],
    [
      'P95 latency',
      rows.length ? latencies[Math.ceil(rows.length * 0.95) - 1] + ' ms' : '—',
    ],
    [
      'Reported tokens',
      rows.some((r) => r.total_tokens !== null)
        ? rows
            .reduce((sum, r) => sum + (r.total_tokens || 0), 0)
            .toLocaleString()
        : '—',
    ],
  ]
  const visible =
    filter === 'Errors' ? rows.filter((r) => r.status >= 400) : rows
  const cached = rows.filter((r) =>
    ['semantic', 'exact'].includes(r.cache),
  ).length
  const spend = new Map()
  for (const row of rows) {
    const name = row.consumer || 'default'
    if (row.cost_nano_usd == null || spend.get(name) === null)
      spend.set(name, null)
    else spend.set(name, (spend.get(name) || 0) + row.cost_nano_usd)
  }
  return (
    <>
      <header>
        <div className="brand">
          <b aria-hidden="true">Λ</b>Aether
        </div>
        <span>Gateway console</span>
      </header>
      <main>
        <section className="intro">
          <div>
            <p className="label">Traffic monitor</p>
            <h1>Gateway overview</h1>
            <p>Activity across the latest 100 provider requests.</p>
          </div>
          <div className={'status ' + (offline ? 'offline' : '')}>
            {offline ? 'Connection lost' : data ? 'Live feed' : 'Connecting…'}
          </div>
        </section>
        <section className="metrics" aria-label="Traffic metrics">
          {metrics.map(([name, value]) => (
            <article key={name}>
              <p>{name}</p>
              <strong>{value}</strong>
            </article>
          ))}
        </section>
        <section className="operations" aria-label="Gateway controls">
          <div>
            <h2>Provider circuits</h2>
            {data?.providers?.map((p) => (
              <p key={p.name}>
                {p.name} <strong>{p.state}</strong>
              </p>
            ))}
            <small>Redis · {data?.redis || 'connecting'}</small>
          </div>
          <div>
            <h2>Cache hit rate</h2>
            <p>
              <strong>
                {rows.length
                  ? Math.round((100 * cached) / rows.length) + '%'
                  : '—'}
              </strong>
            </p>
            <small>{cached} responses served from cache</small>
          </div>
          <div>
            <h2>Usage cost by consumer</h2>
            {spend.size ? (
              [...spend].map(([name, cost]) => (
                <p key={name}>
                  {name}{' '}
                  <strong>
                    {cost === null ? 'Unpriced' : '$' + (cost / 1e9).toFixed(6)}
                  </strong>
                </p>
              ))
            ) : (
              <small>Waiting for usage</small>
            )}
          </div>
        </section>
        <section className="panel">
          <div className="bar">
            <h2>Request activity</h2>
            <select
              aria-label="Filter requests"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option>All requests</option>
              <option>Errors</option>
            </select>
          </div>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {[
                    'Time',
                    'Trace',
                    'Consumer',
                    'Model / route',
                    'Status',
                    'Cache',
                    'Gateway',
                    'Provider',
                    'Tokens',
                  ].map((s) => (
                    <th key={s}>{s}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr key={r.id}>
                    <td>{new Date(r.created_at).toLocaleTimeString()}</td>
                    <td title={r.trace_id}>
                      <code>{(r.trace_id || r.id).slice(0, 8)}</code>
                    </td>
                    <td>{r.consumer}</td>
                    <td>
                      {r.model}
                      <small>{r.provider || '—'}</small>
                    </td>
                    <td>
                      <span className={r.status === 200 ? 'ok' : 'bad'}>
                        {r.status}
                      </span>
                    </td>
                    <td>{r.cache}</td>
                    <td>{r.gateway_ms} ms</td>
                    <td>{r.provider_ms} ms</td>
                    <td>{r.total_tokens ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!visible.length && (
            <div className="empty">
              <strong>
                {offline
                  ? 'Gateway unreachable'
                  : !data
                    ? 'Loading activity…'
                    : filter === 'Errors'
                      ? 'No errors in this window'
                      : 'Waiting for the first request'}
              </strong>
              {data && filter !== 'Errors' && (
                <p>
                  Send a completion to <code>/v1/chat/completions</code> to see
                  it here.
                </p>
              )}
            </div>
          )}
          <footer>
            <span>{data?.persistence ?? 'Connecting…'}</span>
            <span>{data?.dropped ?? '—'} dropped log writes</span>
          </footer>
        </section>
      </main>
    </>
  )
}
createRoot(document.getElementById('root')).render(<Dashboard />)
