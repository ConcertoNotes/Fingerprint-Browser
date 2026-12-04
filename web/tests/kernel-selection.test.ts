import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { KernelInfo } from '../src/lib/api'
import {
  findNativeChromeKernel,
  isNativeChromiumKernel,
  knownRuntimeVersion,
  runtimeKernelVersion,
  selectRuntimeKernel,
} from '../src/lib/kernel-selection'
import {
  buildIsolationInputFromDraft,
  createDefaultFingerprintDraft,
  fingerprintDraftFromProfile,
  FingerprintStudio,
} from '../src/components/fingerprint-studio'

function kernel(overrides: Partial<KernelInfo> = {}): KernelInfo {
  return {
    id: 'system:chrome', name: 'Chrome', family: 'chromium', brand: 'chrome',
    version: '142.0.7444.175', major: 142, launch_mode: 'external', source: 'system',
    available: true, is_default: false, supported_versions: [142], description: '',
    ...overrides,
  }
}

test('native compatibility chooses installed Chrome without changing the catalog', () => {
  const custom = kernel({ id: 'custom:chrome', source: 'custom' })
  const system = kernel()
  const embedded = kernel({ id: 'embedded-chromium', source: 'builtin', launch_mode: 'embedded' })
  const edge = kernel({ id: 'system:edge', brand: 'edge' })
  const unavailable = kernel({ id: 'system:missing', available: false })
  const candidates = [embedded, edge, unavailable, custom, system]
  assert.equal(findNativeChromeKernel(candidates), system)
  assert.deepEqual(candidates, [embedded, edge, unavailable, custom, system])
  assert.equal(findNativeChromeKernel([embedded, edge, unavailable]), null)
  assert.equal(findNativeChromeKernel([custom]), custom)
  assert.equal(findNativeChromeKernel([]), null)
  assert.equal(isNativeChromiumKernel(embedded), false)
  assert.equal(isNativeChromiumKernel(edge), true)
})

test('switching runtimes and back preserves custom UA and all fingerprint settings', () => {
  const draft = {
    ...createDefaultFingerprintDraft(), kernelFamily: 'firefox' as const,
    kernelBrand: 'camoufox' as const, kernelVersion: 136, kernelId: 'camoufox:old',
    customUaEnabled: true, userAgent: 'old-ua', presetId: 'old-device', reallocateHardware: false,
    startupUrlsText: 'https://accounts.google.com/',
  }
  const selected = selectRuntimeKernel(draft, kernel())
  assert.equal(selected.kernelFamily, 'chromium')
  assert.equal(selected.kernelBrand, 'chrome')
  assert.equal(selected.kernelId, 'system:chrome')
  assert.equal(selected.kernelVersion, null)
  assert.equal(selected.customUaEnabled, true)
  assert.equal(selected.userAgent, 'old-ua')
  assert.equal(selected.presetId, 'old-device')
  assert.equal(selected.reallocateHardware, false)
  assert.equal(selected.startupUrlsText, draft.startupUrlsText)
  assert.equal(draft.kernelId, 'camoufox:old')
  assert.equal(draft.userAgent, 'old-ua')
  const embedded = selectRuntimeKernel(selected, kernel({ id: 'embedded-chromium', launch_mode: 'embedded' }))
  assert.equal(embedded.kernelId, null)
  assert.equal(embedded.kernelVersion, null)
  assert.equal(embedded.customUaEnabled, true)
  assert.equal(embedded.userAgent, draft.userAgent)
  const runtimeFields = new Set(['kernelFamily', 'kernelBrand', 'kernelVersion', 'kernelId'])
  for (const key of Object.keys(draft) as (keyof typeof draft)[]) {
    if (!runtimeFields.has(key)) assert.deepEqual(embedded[key], draft[key], `${key} must survive runtime changes`)
  }
  assert.equal(buildIsolationInputFromDraft(embedded, null, { isEdit: true }).fingerprint_overrides?.user_agent, 'old-ua')
})

test('Chromium version and unknown runtime information are never invented', () => {
  assert.equal(runtimeKernelVersion('chromium', 136), null)
  assert.equal(runtimeKernelVersion('chromium', null), null)
  assert.equal(runtimeKernelVersion('firefox', 136), 136)
  assert.equal(knownRuntimeVersion('unknown'), null)
  assert.equal(knownRuntimeVersion(''), null)
  assert.equal(knownRuntimeVersion(undefined), null)
  assert.equal(knownRuntimeVersion('134.0.6998.205'), '134.0.6998.205')
  const markup = renderToStaticMarkup(createElement(FingerprintStudio, {
    draft: { ...createDefaultFingerprintDraft(), kernelVersion: 136 },
    onChange: () => { throw new Error('Rendering must not change stored profiles') },
    mode: 'edit',
  }))
  assert.ok(markup.includes('Use built-in browser'))
  assert.ok(!markup.includes('Native Chrome compatibility mode'))
  assert.ok(markup.includes('Actual runtime version'))
  assert.ok(markup.includes('Version not detected'))
  assert.ok(!markup.includes('Chrome 136'))
  assert.ok(!markup.includes('Chrome 132'))
})

test('editing an existing profile preserves its full language list until explicitly changed', () => {
  const languages = ['pt-PT', 'pt', 'en-US']
  const profile = { isolation: { languages, os: 'macos' } } as Parameters<typeof fingerprintDraftFromProfile>[0]
  const draft = fingerprintDraftFromProfile(profile)
  assert.equal(draft.languagesKey, 'pt-PT')
  const native = selectRuntimeKernel(draft, kernel())
  assert.deepEqual(buildIsolationInputFromDraft(native, null, { isEdit: true }).languages, languages)
  const edited = { ...native, languagesKey: 'en-US', savedLanguages: null }
  assert.deepEqual(buildIsolationInputFromDraft(edited, null, { isEdit: true }).languages, ['en-US', 'en'])
})

test('create, edit and batch requests all clear legacy Chromium simulated versions', () => {
  for (const opts of [{}, { isEdit: true }, { isBatch: true }]) {
    const draft = { ...createDefaultFingerprintDraft(), kernelVersion: 136 }
    const payload = buildIsolationInputFromDraft(draft, null, opts)
    assert.equal(payload.kernel_version, null)
  }
  const native = selectRuntimeKernel(createDefaultFingerprintDraft(), kernel())
  const payload = buildIsolationInputFromDraft(native, null, { isEdit: true })
  assert.equal(payload.kernel_family, 'chromium')
  assert.equal(payload.kernel_brand, 'chrome')
  assert.equal(payload.kernel_id, 'system:chrome')
  assert.equal(payload.kernel_version, null)
  assert.equal(payload.fingerprint_overrides?.user_agent, undefined)
  const gecko = selectRuntimeKernel(native, kernel({
    id: 'system:firefox', family: 'firefox', brand: 'firefox', major: 136,
  }))
  assert.equal(buildIsolationInputFromDraft(gecko, null).kernel_version, 136)
})
