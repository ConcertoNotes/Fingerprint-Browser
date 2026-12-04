'use client'

import { useEffect, useState } from 'react'
import { Check, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react'

import { useI18n } from '@/components/i18n-provider'
import { getDesktopBridge, type RuntimeFingerprintInspection } from '@/lib/desktop-bridge'

export function RuntimeFingerprintCheck({ profileId, tabId }: { profileId: string; tabId: string | null }) {
  const { t } = useI18n()
  const displayValue = (value: string | null) => value === 'true' ? t('Yes') : value === 'false' ? t('No') : value ?? '—'
  const [result, setResult] = useState<RuntimeFingerprintInspection | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let cancelled = false
    const pending = Promise.resolve().then(() => {
      const bridge = getDesktopBridge()
      if (!bridge?.inspectFingerprint || !tabId) {
        throw new Error('Restart the updated desktop app and open a website to inspect its fingerprint.')
      }
      return bridge.inspectFingerprint(profileId, tabId)
    })
    pending.then(next => {
      if (!cancelled) setResult(next)
    }).catch(err => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setChecking(false)
    })
    return () => { cancelled = true }
  }, [profileId, tabId, revision])

  return (
    <section aria-label={t('Page fingerprint check')} className="mb-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[12px] font-semibold text-ink">{t('Page fingerprint check')}</h3>
        <button type="button" className="btn btn-default h-[28px] px-2 text-[11px]" disabled={checking} onClick={() => {
          setChecking(true)
          setResult(null)
          setError(null)
          setRevision(value => value + 1)
        }}>
          {checking ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={12} aria-hidden="true" />}
          {t('Check again')}
        </button>
      </div>
      <p className="text-[11px] leading-relaxed text-ink-dim">
        {t('Compares the current page with this running session. Saved edits apply after restart. This check does not cover workers, all frames, or website login acceptance.')}
      </p>
      {checking && <p role="status" className="text-[11px] text-ink-dim">{t('Reading the current page…')}</p>}
      {error && <p role="alert" className="rounded-lg border border-warn/30 bg-warn-shade p-2 text-[11px] text-warn">{t(error)}</p>}
      {result && (
        <>
          <p className="text-[10.5px] text-ink-dim">
            {`Chromium ${result.chromiumVersion} · ${new Date(result.checkedAt).toLocaleTimeString()}`}
          </p>
          {!result.debuggerAttached && (
            <p role="alert" className="text-[11px] text-warn">{t('The profile settings connection is detached. Restart this environment before continuing.')}</p>
          )}
          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full table-fixed text-left text-[11px]">
              <thead className="bg-canvas text-ink-dim">
                <tr>
                  <th scope="col" className="w-[25%] p-2 font-medium">{t('Parameter')}</th>
                  <th scope="col" className="w-[29%] p-2 font-medium">{t('Running configuration')}</th>
                  <th scope="col" className="w-[29%] p-2 font-medium">{t('Page observation')}</th>
                  <th scope="col" className="w-[17%] p-2 font-medium">{t('Status')}</th>
                </tr>
              </thead>
              <tbody>
                {result.checks.map(row => (
                  <tr key={row.key} className="border-t border-line align-top">
                    <th scope="row" className="break-words p-2 font-medium text-ink">{t(row.label)}</th>
                    <td className="break-all p-2 font-mono text-ink-dim">{displayValue(row.expected)}</td>
                    <td className="break-all p-2 font-mono text-ink">{displayValue(row.observed)}</td>
                    <td className="p-2">
                      <span className={`inline-flex flex-wrap items-center gap-1 ${row.status === 'match' ? 'text-ok' : 'text-warn'}`}>
                        {row.status === 'match' ? <Check size={12} aria-hidden="true" /> : <TriangleAlert size={12} aria-hidden="true" />}
                        {t(row.status === 'match' ? 'Matches' : row.status === 'mismatch' ? 'Differs' : 'Unavailable')}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}
