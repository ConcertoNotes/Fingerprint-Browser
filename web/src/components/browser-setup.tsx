'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  CheckCircle2,
  Cpu,
  ExternalLink,
  LoaderCircle,
  Plus,
  RefreshCw,
  Star,
  Trash2,
  TriangleAlert,
} from 'lucide-react'

import { useI18n } from '@/components/i18n-provider'
import { useToast } from '@/components/toast'
import { useWorkspace } from '@/components/workspace-provider'
import {
  kernelsAPI,
  type KernelBrand,
  type KernelCatalog,
  type KernelFamily,
  type KernelInfo,
} from '@/lib/api'
import { isNativeChromiumKernel, knownRuntimeVersion } from '@/lib/kernel-selection'

/** Multi-kernel management center in Settings (Chromium + Camoufox/Firefox + Custom binaries). */
export function BrowserSetup({ onCreate }: { firstProfile?: boolean; onCreate?: () => void }) {
  const { t } = useI18n()
  const toast = useToast()
  const { engineInfo } = useWorkspace()

  const [catalog, setCatalog] = useState<KernelCatalog | null>(null)
  const [loading, setLoading] = useState(!onCreate)
  const [adding, setAdding] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  const [customName, setCustomName] = useState('')
  const [customFamily, setCustomFamily] = useState<KernelFamily>('firefox')
  const [customBrand, setCustomBrand] = useState<KernelBrand>('camoufox')
  const [customPath, setCustomPath] = useState('')
  const [customVersion, setCustomVersion] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const loadKernels = useCallback(async () => {
    setLoading(true)
    try {
      setCatalog(await kernelsAPI.list())
    } catch {
      // Keep fallback visible
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (onCreate) return
    let active = true
    kernelsAPI
      .list()
      .then(data => { if (active) setCatalog(data) })
      .catch(() => {})
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [onCreate])

  // On the main browser workspace (`onCreate` provided), built-in Chromium is always ready.
  if (onCreate) return null

  async function handleSetDefault(kernel: KernelInfo) {
    setBusyId(kernel.id)
    try {
      await kernelsAPI.setDefault(kernel.id)
      toast('ok', t('Default kernel updated'), kernel.name)
      await loadKernels()
    } catch (err) {
      toast('error', t('Action failed'), t(err instanceof Error ? err.message : String(err)))
    } finally {
      setBusyId(null)
    }
  }

  async function handleRemoveCustom(kernel: KernelInfo) {
    setBusyId(kernel.id)
    try {
      await kernelsAPI.removeCustom(kernel.id)
      toast('ok', t('Custom kernel removed'), kernel.name)
      await loadKernels()
    } catch (err) {
      toast('error', t('Action failed'), t(err instanceof Error ? err.message : String(err)))
    } finally {
      setBusyId(null)
    }
  }

  async function handleAddCustom(event: React.FormEvent) {
    event.preventDefault()
    if (!customName.trim() || !customPath.trim() || submitting) return
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await kernelsAPI.registerCustom({
        name: customName.trim(),
        family: customFamily,
        brand: customBrand,
        executable_path: customPath.trim(),
        version: customVersion.trim() || null,
      })
      toast('ok', t('Custom kernel registered'), created.name)
      setCustomName('')
      setCustomPath('')
      setCustomVersion('')
      setAdding(false)
      await loadKernels()
    } catch (err) {
      setFormError(t(err instanceof Error ? err.message : String(err)))
    } finally {
      setSubmitting(false)
    }
  }

  const kernels = catalog?.kernels ?? []
  const chromiumCount = kernels.filter(k => k.family === 'chromium' && k.available).length
  const firefoxCount = kernels.filter(k => k.family === 'firefox' && k.available).length

  return (
    <section aria-label={t('Kernel management center')}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
            {t('Kernel management center')}
          </h2>
          <p className="mt-0.5 text-[12px] text-ink-dim">
            {t('Manage built-in Chromium, local Camoufox / Firefox Gecko engines, and custom browser executables.')}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="btn btn-default h-[28px] px-2.5 text-[11.5px]"
            disabled={loading}
            onClick={() => void loadKernels()}
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            {t('Rescan')}
          </button>
          <button
            type="button"
            className="btn btn-primary h-[28px] px-2.5 text-[11.5px]"
            onClick={() => { setAdding(v => !v); setFormError(null) }}
          >
            <Plus size={12} aria-hidden="true" />
            {t('Add custom kernel')}
          </button>
        </div>
      </div>
      <p className="mb-3 text-[11.5px] leading-relaxed text-ink-dim">
        {t('Use the built-in browser to keep tabs and fingerprint settings inside the app. External browsers open separate windows and may not apply those settings. Changing the default does not modify existing profiles.')}
      </p>

      {/* Summary Strip */}
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[11.5px]">
        <span className="pill border-ok/25 bg-ok-shade/70 text-ok">
          <CheckCircle2 size={11} aria-hidden="true" />
          {`${t('Chromium kernel')}: ${chromiumCount}${engineInfo?.chromiumVersion ? ` (${t('Built-in')} ${engineInfo.chromiumVersion})` : ''}`}
        </span>
        <span className={`pill ${firefoxCount > 0 ? 'border-ok/25 bg-ok-shade/70 text-ok' : 'border-warn/25 bg-warn-shade/70 text-warn'}`}>
          <Cpu size={11} aria-hidden="true" />
          {`${t('Firefox / Camoufox')}: ${firefoxCount}`}
        </span>
      </div>

      {/* Add Custom Kernel Form */}
      {adding && (
        <form onSubmit={handleAddCustom} className="panel mb-3 space-y-3 p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-[13px] font-semibold text-ink">{t('Register custom browser kernel')}</h3>
            <span className="text-[11px] text-ink-faint">{t('Supports .app bundles on macOS or .exe binaries on Windows')}</span>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-3">
            <div>
              <label className="field-label">{t('Display name')}</label>
              <input
                className="field h-[32px] py-0 text-[12px]"
                value={customName}
                onChange={e => setCustomName(e.target.value)}
                placeholder={t('e.g. Camoufox 158 Custom')}
              />
            </div>
            <div>
              <label className="field-label">{t('Kernel family')}</label>
              <select
                className="field h-[32px] py-0 text-[12px]"
                value={customFamily}
                onChange={e => {
                  const fam = e.target.value as KernelFamily
                  setCustomFamily(fam)
                  setCustomBrand(fam === 'firefox' ? 'camoufox' : 'chrome')
                }}
              >
                <option value="firefox">{t('Firefox / Camoufox (Gecko)')}</option>
                <option value="chromium">{t('Chromium (Chrome / Edge)')}</option>
              </select>
            </div>
            <div>
              <label className="field-label">{t('Kernel brand')}</label>
              <select
                className="field h-[32px] py-0 text-[12px]"
                value={customBrand}
                onChange={e => setCustomBrand(e.target.value as KernelBrand)}
              >
                {customFamily === 'firefox' ? (
                  <>
                    <option value="camoufox">{'Camoufox'}</option>
                    <option value="firefox">{'Firefox'}</option>
                  </>
                ) : (
                  <>
                    <option value="chrome">{'Chrome'}</option>
                    <option value="edge">{'Edge'}</option>
                  </>
                )}
              </select>
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-4">
            <div className="sm:col-span-3">
              <label className="field-label">{t('Executable or .app path')}</label>
              <input
                className="field h-[32px] py-0 font-mono text-[12px]"
                value={customPath}
                onChange={e => setCustomPath(e.target.value)}
                placeholder="/Applications/Firefox.app or C:\Program Files\Mozilla Firefox\firefox.exe"
                spellCheck={false}
              />
            </div>
            <div>
              <label className="field-label">{t('Version (optional)')}</label>
              <input
                className="field h-[32px] py-0 font-mono text-[12px]"
                value={customVersion}
                onChange={e => setCustomVersion(e.target.value)}
                placeholder={t('Auto-detect')}
              />
            </div>
          </div>

          {formError && <p className="text-[12px] text-danger" role="alert">{formError}</p>}

          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-default h-[30px]" onClick={() => setAdding(false)}>
              {t('Cancel')}
            </button>
            <button
              type="submit"
              className="btn btn-primary h-[30px]"
              disabled={submitting || !customName.trim() || !customPath.trim()}
            >
              {submitting && <LoaderCircle size={12} className="animate-spin" />}
              {t('Verify & add')}
            </button>
          </div>
        </form>
      )}

      {/* Kernel List */}
      <div className="panel divide-y divide-line overflow-hidden">
        {loading && kernels.length === 0 ? (
          <div className="flex items-center gap-2 px-4 py-5 text-[12px] text-ink-dim">
            <LoaderCircle size={14} className="animate-spin text-signal" />
            {t('Scanning installed browser kernels…')}
          </div>
        ) : (
          kernels.map(kernel => {
            const busy = busyId === kernel.id
            const isFirefox = kernel.family === 'firefox'
            const runtimeVersion = knownRuntimeVersion(
              kernel.launch_mode === 'embedded' ? engineInfo?.chromiumVersion || kernel.version : kernel.version,
            )
            return (
              <div key={kernel.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span
                    className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl font-mono text-[11.5px] font-bold ${
                      !kernel.available
                        ? 'bg-danger-shade text-danger'
                        : isFirefox
                          ? 'bg-warn-shade text-warn'
                          : 'bg-signal-shade text-signal'
                    }`}
                  >
                    {isFirefox ? 'Fx' : 'Cr'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-semibold text-ink">{kernel.name}</p>
                      <span className="rounded-full bg-raised px-2 py-0.5 font-mono text-[10.5px] text-ink-dim">
                        {kernel.launch_mode === 'embedded' ? t('Embedded tabs') : t('External window')}
                      </span>
                      <span className="rounded-full bg-canvas px-2 py-0.5 font-mono text-[10.5px] text-ink-faint ring-1 ring-line">
                        {runtimeVersion ? `v${runtimeVersion}` : t('Version not detected')}
                      </span>
                      {kernel.is_default && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-ok-shade px-2 py-0.5 text-[10.5px] font-medium text-ok">
                          <Star size={10} />{t('Default')}
                        </span>
                      )}
                      {!kernel.available && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-danger-shade px-2 py-0.5 text-[10.5px] font-medium text-danger">
                          <TriangleAlert size={10} />{t('Missing')}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-ink-dim">
                      {kernel.launch_mode === 'embedded'
                        ? t('Embedded Electron Chromium. Uses the actual runtime version; changing a brand label does not install Chrome, Edge, or another engine version.')
                        : isNativeChromiumKernel(kernel)
                          ? t('Native browser with separate profile storage and the selected proxy. Uses real device information; fingerprint overrides do not apply. Login compatibility must be verified manually.')
                          : t(kernel.description)}
                    </p>
                    {kernel.executable_path && (
                      <p className="mt-0.5 truncate font-mono text-[10.5px] text-ink-faint" title={kernel.executable_path}>
                        <ExternalLink size={10} className="mr-1 inline" aria-hidden="true" />
                        {kernel.executable_path}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {!kernel.is_default && kernel.available && (
                    <button
                      type="button"
                      className="btn btn-default h-[28px] px-2.5 text-[11.5px]"
                      disabled={busy}
                      onClick={() => handleSetDefault(kernel)}
                    >
                      {busy && <LoaderCircle size={11} className="animate-spin" />}
                      {t('Set as default')}
                    </button>
                  )}
                  {kernel.source === 'custom' && (
                    <button
                      type="button"
                      className="btn btn-ghost h-[28px] w-[28px] p-0 hover:text-danger"
                      disabled={busy}
                      onClick={() => handleRemoveCustom(kernel)}
                      aria-label={t('Remove custom kernel')}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}
