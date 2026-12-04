'use client'

import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Dices,
  Globe,
  HardDrive,
  Layers,
  LoaderCircle,
  Monitor,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  TriangleAlert,
} from 'lucide-react'

import { useI18n } from '@/components/i18n-provider'
import {
  guessHostOs,
  kernelsAPI,
  OS_LABELS,
  profilesAPI,
  shortGpuName,
  type CanvasPolicy,
  type DevicePreset,
  type DoNotTrackMode,
  type FontsPolicy,
  type GeolocationMode,
  type IsolationCreateInput,
  type IsolationPreview,
  type IsolationTier,
  type KernelBrand,
  type KernelCatalog,
  type KernelFamily,
  type LocaleMode,
  type MediaDevicesPolicy,
  type NoisePolicy,
  type OsArchitecture,
  type Profile,
  type SpeechVoicesPolicy,
  type TimezoneMode,
  type WebRtcPolicy,
} from '@/lib/api'
import {
  isNativeChromiumKernel,
  knownRuntimeVersion,
  runtimeKernelVersion,
  selectRuntimeKernel,
} from '@/lib/kernel-selection'

export interface FingerprintDraft {
  kernelFamily: KernelFamily
  kernelBrand: KernelBrand
  kernelVersion: number | null
  kernelId: string | null
  os: 'windows' | 'macos'
  osVersion: string
  architecture: OsArchitecture
  tier: IsolationTier
  presetId: string | null
  reallocateHardware: boolean
  // Identity & Network
  customUaEnabled: boolean
  userAgent: string
  timezoneMode: TimezoneMode
  timezone: string
  localeMode: LocaleMode
  languagesKey: string
  savedLanguages: string[] | null
  geolocationMode: GeolocationMode
  geoLat: string
  geoLon: string
  geoAccuracy: string
  webrtcPolicy: WebRtcPolicy
  installWebrtcGuard: boolean
  // Hardware & Rendering
  screenPreset: string
  customScreenW: string
  customScreenH: string
  devicePixelRatio: string
  hardwareConcurrency: string
  deviceMemory: string
  webglPolicy: NoisePolicy
  customWebglEnabled: boolean
  webglVendor: string
  webglRenderer: string
  canvasPolicy: CanvasPolicy
  audioPolicy: NoisePolicy
  clientRectsPolicy: NoisePolicy
  // Advanced & Startup
  fontsPolicy: FontsPolicy
  mediaDevicesPolicy: MediaDevicesPolicy
  audioInputs: number
  audioOutputs: number
  videoInputs: number
  speechVoicesPolicy: SpeechVoicesPolicy
  doNotTrack: DoNotTrackMode
  portScanProtection: boolean
  portScanAllowlistText: string
  deviceName: string
  macAddress: string
  startupUrlsText: string
}

export const TIMEZONE_OPTIONS: { value: string; label: string }[] = [
  { value: 'America/Los_Angeles', label: 'UTC-8 · Los Angeles (美国西部)' },
  { value: 'America/New_York', label: 'UTC-5 · New York (美国东部)' },
  { value: 'America/Chicago', label: 'UTC-6 · Chicago (美国中部)' },
  { value: 'America/Toronto', label: 'UTC-5 · Toronto (多伦多)' },
  { value: 'Europe/London', label: 'UTC+0 · London (伦敦)' },
  { value: 'Europe/Berlin', label: 'UTC+1 · Berlin (柏林)' },
  { value: 'Europe/Paris', label: 'UTC+1 · Paris (巴黎)' },
  { value: 'Europe/Amsterdam', label: 'UTC+1 · Amsterdam (阿姆斯特丹)' },
  { value: 'Asia/Tokyo', label: 'UTC+9 · Tokyo (东京)' },
  { value: 'Asia/Seoul', label: 'UTC+9 · Seoul (首尔)' },
  { value: 'Asia/Singapore', label: 'UTC+8 · Singapore (新加坡)' },
  { value: 'Asia/Hong_Kong', label: 'UTC+8 · Hong Kong (香港)' },
  { value: 'Asia/Taipei', label: 'UTC+8 · Taipei (台北)' },
  { value: 'Asia/Shanghai', label: 'UTC+8 · Shanghai (上海)' },
  { value: 'Australia/Sydney', label: 'UTC+10 · Sydney (悉尼)' },
  { value: 'America/Sao_Paulo', label: 'UTC-3 · São Paulo (圣保罗)' },
]

export const LANGUAGE_PRESETS: { key: string; label: string; values: string[] }[] = [
  { key: 'en-US', label: 'English (US) · en-US', values: ['en-US', 'en'] },
  { key: 'en-GB', label: 'English (UK) · en-GB', values: ['en-GB', 'en'] },
  { key: 'en-CA', label: 'English (Canada) · en-CA', values: ['en-CA', 'en'] },
  { key: 'en-AU', label: 'English (Australia) · en-AU', values: ['en-AU', 'en'] },
  { key: 'ja-JP', label: '日本語 · ja-JP', values: ['ja-JP', 'ja', 'en-US'] },
  { key: 'ko-KR', label: '한국어 · ko-KR', values: ['ko-KR', 'ko', 'en-US'] },
  { key: 'de-DE', label: 'Deutsch · de-DE', values: ['de-DE', 'de', 'en'] },
  { key: 'fr-FR', label: 'Français · fr-FR', values: ['fr-FR', 'fr', 'en'] },
  { key: 'es-ES', label: 'Español · es-ES', values: ['es-ES', 'es', 'en'] },
  { key: 'zh-TW', label: '繁體中文 · zh-TW', values: ['zh-TW', 'zh', 'en'] },
  { key: 'zh-HK', label: '繁體中文 (香港) · zh-HK', values: ['zh-HK', 'zh', 'en'] },
  { key: 'zh-CN', label: '简体中文 · zh-CN', values: ['zh-CN', 'zh', 'en'] },
]

const SCREEN_PRESETS_BY_OS: Record<'windows' | 'macos', { value: string; label: string; dpr: number }[]> = {
  macos: [
    { value: 'preset', label: '跟随设备预设', dpr: 2 },
    { value: '1512x982', label: '1512 × 982 (MacBook Pro 14")', dpr: 2 },
    { value: '1728x1117', label: '1728 × 1117 (MacBook Pro 16")', dpr: 2 },
    { value: '1470x956', label: '1470 × 956 (MacBook Air 13")', dpr: 2 },
    { value: '1440x900', label: '1440 × 900 (Retina)', dpr: 2 },
    { value: '1680x1050', label: '1680 × 1050', dpr: 2 },
    { value: '2560x1440', label: '2560 × 1440 (Studio Display)', dpr: 2 },
    { value: '1920x1080', label: '1920 × 1080', dpr: 2 },
    { value: 'custom', label: '自定义分辨率…', dpr: 2 },
  ],
  windows: [
    { value: 'preset', label: '跟随设备预设', dpr: 1 },
    { value: '1920x1080', label: '1920 × 1080 (Full HD)', dpr: 1 },
    { value: '2560x1440', label: '2560 × 1440 (2K QHD)', dpr: 1 },
    { value: '1536x864', label: '1536 × 864 (125% Laptop)', dpr: 1.25 },
    { value: '1600x900', label: '1600 × 900 (HD+)', dpr: 1 },
    { value: '1920x1200', label: '1920 × 1200 (16:10)', dpr: 1.25 },
    { value: '3440x1440', label: '3440 × 1440 (Ultrawide)', dpr: 1 },
    { value: '3840x2160', label: '3840 × 2160 (4K UHD)', dpr: 1.5 },
    { value: 'custom', label: '自定义分辨率…', dpr: 1 },
  ],
}

const WINDOWS_VERSIONS = [
  { value: '15.0.0', label: 'Windows 11' },
  { value: '10.0.0', label: 'Windows 10' },
]

const MACOS_VERSIONS = [
  { value: '15.4.0', label: 'macOS 15 Sequoia' },
  { value: '14.7.2', label: 'macOS 14 Sonoma' },
  { value: '13.6.9', label: 'macOS 13 Ventura' },
]

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(arr)
  } else {
    for (let i = 0; i < bytes; i += 1) arr[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('').toUpperCase()
}

export function randomDeviceNameForOs(os: 'windows' | 'macos'): string {
  const tok = randomHex(3)
  return os === 'macos' ? `MacBook-Pro-${tok.slice(0, 4)}` : `DESKTOP-${tok}`
}

export function randomMacAddress(): string {
  const bytes = new Uint8Array(6)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 6; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[0] = (bytes[0] & 0xfe) | 0x02
  return Array.from(bytes, b => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
}

export function createDefaultFingerprintDraft(): FingerprintDraft {
  const host = guessHostOs()
  const os: 'windows' | 'macos' = host === 'windows' ? 'windows' : 'macos'
  return {
    kernelFamily: 'chromium',
    kernelBrand: 'chrome',
    kernelVersion: null,
    kernelId: null,
    os,
    osVersion: os === 'macos' ? '15.4.0' : '15.0.0',
    architecture: os === 'macos' ? 'arm' : 'x86',
    tier: 'strict',
    presetId: null,
    reallocateHardware: false,
    customUaEnabled: false,
    userAgent: '',
    timezoneMode: 'fixed',
    timezone: 'America/Los_Angeles',
    localeMode: 'fixed',
    languagesKey: 'en-US',
    savedLanguages: null,
    geolocationMode: 'follow_exit',
    geoLat: '34.0522',
    geoLon: '-118.2437',
    geoAccuracy: '35',
    webrtcPolicy: 'block',
    installWebrtcGuard: true,
    screenPreset: 'preset',
    customScreenW: os === 'macos' ? '1512' : '1920',
    customScreenH: os === 'macos' ? '982' : '1080',
    devicePixelRatio: '',
    hardwareConcurrency: '',
    deviceMemory: '',
    webglPolicy: 'stable_hardware',
    customWebglEnabled: false,
    webglVendor: '',
    webglRenderer: '',
    canvasPolicy: 'stable_hardware',
    audioPolicy: 'stable_hardware',
    clientRectsPolicy: 'stable_hardware',
    fontsPolicy: 'os_preset',
    mediaDevicesPolicy: 'spoof',
    audioInputs: 1,
    audioOutputs: 2,
    videoInputs: 1,
    speechVoicesPolicy: 'os_preset',
    doNotTrack: 'default',
    portScanProtection: true,
    portScanAllowlistText: '',
    deviceName: '',
    macAddress: '',
    startupUrlsText: '',
  }
}

export function fingerprintDraftFromProfile(profile: Profile): FingerprintDraft {
  const base = createDefaultFingerprintDraft()
  const iso = profile.isolation
  const summary = profile.isolation_summary
  const pin = (iso?.pinned_fingerprint ?? {}) as Record<string, unknown>

  const rawOs = summary?.os ?? iso?.os ?? profile.browser_settings?.os ?? base.os
  const os: 'windows' | 'macos' = rawOs === 'windows' ? 'windows' : 'macos'
  const kernelFamily: KernelFamily = summary?.kernel_family ?? iso?.kernel_family ?? 'chromium'
  const kernelBrand: KernelBrand =
    summary?.kernel_brand ?? iso?.kernel_brand ?? (kernelFamily === 'firefox' ? 'camoufox' : 'chrome')
  const rawLangs = summary?.languages ?? iso?.languages ?? ['en-US', 'en']
  const primaryLang = rawLangs[0] ?? 'en-US'
  const matchedLang = primaryLang
  const geo = summary?.geolocation ?? iso?.geolocation ?? null
  const media = (pin.media_devices && typeof pin.media_devices === 'object'
    ? (pin.media_devices as Record<string, number>)
    : null)

  const rawArch = summary?.architecture ?? iso?.architecture ?? pin.architecture
  const architecture: OsArchitecture =
    rawArch === 'x86' ? 'x86' : rawArch === 'arm' ? 'arm' : (os === 'macos' ? 'arm' : 'x86')

  return {
    ...base,
    kernelFamily,
    kernelBrand,
    kernelVersion: runtimeKernelVersion(kernelFamily, iso?.kernel_version),
    kernelId: summary?.kernel_id ?? iso?.kernel_id ?? null,
    os,
    osVersion:
      summary?.os_version ??
      iso?.os_version ??
      (typeof pin.platform_version === 'string' ? pin.platform_version : os === 'macos' ? '15.4.0' : '15.0.0'),
    architecture,
    tier: summary?.tier ?? iso?.tier ?? 'strict',
    presetId: summary?.preset_id ?? iso?.preset_id ?? null,
    reallocateHardware: false,
    customUaEnabled: false,
    userAgent: summary?.user_agent ?? (typeof pin.user_agent === 'string' ? pin.user_agent : ''),
    timezoneMode: summary?.timezone_mode ?? iso?.timezone_mode ?? 'fixed',
    timezone: summary?.timezone ?? iso?.timezone ?? 'America/Los_Angeles',
    localeMode: summary?.locale_mode ?? iso?.locale_mode ?? 'fixed',
    languagesKey: matchedLang,
    savedLanguages: [...rawLangs],
    geolocationMode: summary?.geolocation_mode ?? iso?.geolocation_mode ?? 'follow_exit',
    geoLat: geo?.latitude != null ? String(geo.latitude) : '34.0522',
    geoLon: geo?.longitude != null ? String(geo.longitude) : '-118.2437',
    geoAccuracy: geo?.accuracy != null ? String(geo.accuracy) : '35',
    webrtcPolicy: summary?.webrtc_policy ?? iso?.webrtc_policy ?? 'block',
    installWebrtcGuard: summary?.install_webrtc_guard ?? iso?.install_webrtc_guard ?? true,
    screenPreset: 'preset',
    customScreenW: typeof pin.screen_width === 'number' ? String(pin.screen_width) : (os === 'macos' ? '1512' : '1920'),
    customScreenH: typeof pin.screen_height === 'number' ? String(pin.screen_height) : (os === 'macos' ? '982' : '1080'),
    devicePixelRatio: '',
    hardwareConcurrency: '',
    deviceMemory: '',
    webglPolicy: summary?.webgl_policy ?? iso?.webgl_policy ?? 'stable_hardware',
    customWebglEnabled: false,
    webglVendor: summary?.vendor ?? (typeof pin.webgl_vendor === 'string' ? pin.webgl_vendor : ''),
    webglRenderer: summary?.gpu ?? (typeof pin.webgl_renderer === 'string' ? pin.webgl_renderer : ''),
    canvasPolicy: summary?.canvas_policy ?? iso?.canvas_policy ?? 'stable_hardware',
    audioPolicy: summary?.audio_policy ?? iso?.audio_policy ?? 'stable_hardware',
    clientRectsPolicy: summary?.client_rects_policy ?? iso?.client_rects_policy ?? 'stable_hardware',
    fontsPolicy: summary?.fonts_policy ?? iso?.fonts_policy ?? 'os_preset',
    mediaDevicesPolicy: summary?.media_devices_policy ?? iso?.media_devices_policy ?? 'spoof',
    audioInputs: media?.audioinput ?? 1,
    audioOutputs: media?.audiooutput ?? 2,
    videoInputs: media?.videoinput ?? 1,
    speechVoicesPolicy: summary?.speech_voices_policy ?? iso?.speech_voices_policy ?? 'os_preset',
    doNotTrack: summary?.do_not_track ?? iso?.do_not_track ?? 'default',
    portScanProtection: summary?.port_scan_protection ?? iso?.port_scan_protection ?? true,
    portScanAllowlistText: (summary?.port_scan_allowlist ?? iso?.port_scan_allowlist ?? []).join(', '),
    deviceName: summary?.device_name ?? iso?.device_name ?? (typeof pin.device_name === 'string' ? pin.device_name : ''),
    macAddress: summary?.mac_address ?? iso?.mac_address ?? (typeof pin.mac_address === 'string' ? pin.mac_address : ''),
    startupUrlsText: (summary?.startup_urls ?? iso?.startup_urls ?? []).join('\n'),
  }
}

export function buildIsolationInputFromDraft(
  draft: FingerprintDraft,
  preview: IsolationPreview | null,
  opts: { isBatch?: boolean; isEdit?: boolean } = {},
): IsolationCreateInput {
  const langPreset = LANGUAGE_PRESETS.find(item => item.key === draft.languagesKey) ?? LANGUAGE_PRESETS[0]
  const allowlist = draft.portScanAllowlistText
    .split(/[,，\s]+/)
    .map(part => Number(part.trim()))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= 65535)
  const startupUrls = draft.startupUrlsText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)

  const overrides: Record<string, unknown> = {}
  if (draft.customUaEnabled && draft.userAgent.trim()) {
    overrides.user_agent = draft.userAgent.trim()
  }
  if (draft.screenPreset === 'custom') {
    const sw = Number(draft.customScreenW)
    const sh = Number(draft.customScreenH)
    if (Number.isInteger(sw) && sw >= 800 && sw <= 7680 && Number.isInteger(sh) && sh >= 600 && sh <= 4320) {
      overrides.screen_width = sw
      overrides.screen_height = sh
    }
  } else if (draft.screenPreset !== 'preset' && draft.screenPreset.includes('x')) {
    const [wStr, hStr] = draft.screenPreset.split('x')
    const sw = Number(wStr)
    const sh = Number(hStr)
    if (Number.isInteger(sw) && Number.isInteger(sh)) {
      overrides.screen_width = sw
      overrides.screen_height = sh
    }
  }
  if (draft.devicePixelRatio) {
    const dpr = Number(draft.devicePixelRatio)
    if (Number.isFinite(dpr) && dpr >= 1 && dpr <= 3) {
      overrides.device_pixel_ratio = dpr
    }
  }
  if (draft.hardwareConcurrency) {
    const cores = Number(draft.hardwareConcurrency)
    if (Number.isInteger(cores) && cores >= 2 && cores <= 32) {
      overrides.hardware_concurrency = cores
    }
  }
  if (draft.deviceMemory) {
    const mem = Number(draft.deviceMemory)
    if (Number.isInteger(mem) && mem >= 2 && mem <= 32) {
      overrides.device_memory = mem
    }
  }
  if (draft.customWebglEnabled) {
    if (draft.webglVendor.trim()) overrides.webgl_vendor = draft.webglVendor.trim()
    if (draft.webglRenderer.trim()) overrides.webgl_renderer = draft.webglRenderer.trim()
  }
  if (draft.mediaDevicesPolicy === 'spoof') {
    overrides.media_devices = {
      audioinput: draft.audioInputs,
      audiooutput: draft.audioOutputs,
      videoinput: draft.videoInputs,
    }
  }

  const lat = Number(draft.geoLat)
  const lon = Number(draft.geoLon)
  const acc = Number(draft.geoAccuracy)
  const geolocation =
    draft.geolocationMode === 'custom' && Number.isFinite(lat) && Number.isFinite(lon)
      ? { latitude: lat, longitude: lon, accuracy: Number.isFinite(acc) && acc > 0 ? acc : 35 }
      : null

  return {
    os: draft.os,
    os_version: draft.osVersion || null,
    architecture: draft.architecture,
    kernel_family: draft.kernelFamily,
    kernel_brand: draft.kernelBrand,
    kernel_version: runtimeKernelVersion(draft.kernelFamily, draft.kernelVersion),
    kernel_id: draft.kernelId,
    tier: draft.tier,
    preset_id: opts.isBatch
      ? null
      : (draft.presetId ?? preview?.isolation.preset_id ?? preview?.summary.preset_id ?? null),
    webrtc_policy: draft.webrtcPolicy,
    canvas_policy: draft.canvasPolicy,
    webgl_policy: draft.webglPolicy,
    audio_policy: draft.audioPolicy,
    client_rects_policy: draft.clientRectsPolicy,
    fonts_policy: draft.fontsPolicy,
    media_devices_policy: draft.mediaDevicesPolicy,
    speech_voices_policy: draft.speechVoicesPolicy,
    locale_mode: draft.localeMode,
    languages: draft.savedLanguages ?? langPreset.values,
    timezone_mode: draft.timezoneMode,
    timezone: draft.timezoneMode === 'fixed' ? draft.timezone : null,
    geolocation_mode: draft.geolocationMode,
    geolocation,
    do_not_track: draft.doNotTrack,
    port_scan_protection: draft.portScanProtection,
    port_scan_allowlist: allowlist,
    device_name: opts.isBatch ? null : (draft.deviceName.trim() || null),
    mac_address: opts.isBatch ? null : (draft.macAddress.trim() || null),
    startup_urls: startupUrls,
    install_webrtc_guard: draft.installWebrtcGuard,
    fingerprint_overrides: Object.keys(overrides).length > 0 ? overrides : null,
    reallocate_hardware: opts.isEdit ? draft.reallocateHardware : undefined,
  }
}

interface FingerprintStudioProps {
  draft: FingerprintDraft
  onChange: (next: FingerprintDraft) => void
  mode: 'create' | 'edit' | 'batch'
  existingProfile?: Profile | null
  defaultAdvancedOpen?: boolean
  onPreviewChange?: (preview: IsolationPreview | null) => void
}

type AdvancedTab = 'network' | 'hardware' | 'advanced'

export function FingerprintStudio({
  draft,
  onChange,
  mode,
  existingProfile = null,
  defaultAdvancedOpen = false,
  onPreviewChange,
}: FingerprintStudioProps) {
  const { t } = useI18n()
  const fieldId = useId()
  const [catalog, setCatalog] = useState<KernelCatalog | null>(null)
  const [loadingCatalog, setLoadingCatalog] = useState(true)
  const [catalogError, setCatalogError] = useState(false)
  const [preview, setPreview] = useState<IsolationPreview | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(mode !== 'edit')
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(defaultAdvancedOpen)
  const [advTab, setAdvTab] = useState<AdvancedTab>('network')

  // Preset picker drawer
  const [pickerOpen, setPickerOpen] = useState(false)
  const [presets, setPresets] = useState<DevicePreset[]>([])
  const [loadingPresets, setLoadingPresets] = useState(false)
  const [presetSearch, setPresetSearch] = useState('')

  useEffect(() => {
    let active = true
    kernelsAPI
      .list()
      .then(data => { if (active) setCatalog(data) })
      .catch(() => { if (active) setCatalogError(true) })
      .finally(() => { if (active) setLoadingCatalog(false) })
    return () => { active = false }
  }, [])

  const fetchPreview = useCallback(
    async (
      next: Pick<
        FingerprintDraft,
        'os' | 'osVersion' | 'architecture' | 'kernelFamily' | 'kernelBrand' | 'kernelVersion' | 'kernelId' | 'tier' | 'presetId'
      >,
      excludePresetId?: string | null,
    ) => {
      setLoadingPreview(true)
      setPreviewError(null)
      try {
        const data = await profilesAPI.isolationPreview({
          os: next.os,
          os_version: next.osVersion,
          architecture: next.architecture,
          kernel_family: next.kernelFamily,
          kernel_brand: next.kernelBrand,
          kernel_version: runtimeKernelVersion(next.kernelFamily, next.kernelVersion),
          kernel_id: next.kernelId,
          tier: next.tier,
          preset_id: excludePresetId ? null : next.presetId,
          exclude_preset_id: excludePresetId ?? undefined,
        })
        setPreview(data)
        onPreviewChange?.(data)
      } catch (err) {
        setPreviewError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingPreview(false)
      }
    },
    [onPreviewChange],
  )

  // Initial preview load for create & batch modes
  useEffect(() => {
    if (mode === 'edit') return
    let active = true
    profilesAPI
      .isolationPreview({
        os: draft.os,
        os_version: draft.osVersion,
        architecture: draft.architecture,
        kernel_family: draft.kernelFamily,
        kernel_brand: draft.kernelBrand,
        kernel_version: runtimeKernelVersion(draft.kernelFamily, draft.kernelVersion),
        kernel_id: draft.kernelId,
        tier: draft.tier,
        preset_id: draft.presetId,
      })
      .then(data => {
        if (!active) return
        setPreview(data)
        onPreviewChange?.(data)
      })
      .catch(err => {
        if (active) setPreviewError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (active) setLoadingPreview(false)
      })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadPresets = useCallback(async (targetDraft: FingerprintDraft) => {
    setLoadingPresets(true)
    try {
      const list = await profilesAPI.fingerprintPresets({
        os: targetDraft.os,
        kernel_family: targetDraft.kernelFamily,
        kernel_brand: targetDraft.kernelBrand,
        kernel_version: runtimeKernelVersion(targetDraft.kernelFamily, targetDraft.kernelVersion),
      })
      setPresets(list)
    } catch {
      setPresets([])
    } finally {
      setLoadingPresets(false)
    }
  }, [])

  const update = useCallback(
    (patch: Partial<FingerprintDraft>) => {
      onChange({ ...draft, ...patch })
    },
    [draft, onChange],
  )

  const handleKernelFamilyChange = (family: KernelFamily) => {
    const brand: KernelBrand = family === 'firefox' ? 'camoufox' : 'chrome'
    const familyKernels = (catalog?.kernels ?? []).filter(k => k.family === family && k.available)
    const preferredKernel =
      family === 'chromium'
        ? 'embedded-chromium'
        : (familyKernels.find(k => k.brand === 'camoufox')?.id ?? familyKernels[0]?.id ?? null)
    const matchedKernel = familyKernels.find(k => k.id === preferredKernel)
    const next: FingerprintDraft = {
      ...draft,
      kernelFamily: family,
      kernelBrand: matchedKernel?.brand ?? brand,
      kernelId: preferredKernel === 'embedded-chromium' ? null : preferredKernel,
      kernelVersion: family === 'firefox' && matchedKernel?.major ? matchedKernel.major : null,
    }
    onChange(next)
    if (mode !== 'edit' || next.reallocateHardware) {
      void fetchPreview(next)
    }
  }

  const handleOsChange = (nextOs: 'windows' | 'macos') => {
    const nextOsVersion = nextOs === 'macos' ? '15.4.0' : '15.0.0'
    const nextArch: OsArchitecture = nextOs === 'macos' ? 'arm' : 'x86'
    const next: FingerprintDraft = {
      ...draft,
      os: nextOs,
      osVersion: nextOsVersion,
      architecture: nextArch,
      presetId: null,
      screenPreset: 'preset',
      customUaEnabled: false,
      customWebglEnabled: false,
      reallocateHardware: mode === 'edit' ? true : draft.reallocateHardware,
    }
    onChange(next)
    void fetchPreview(next)
    if (pickerOpen) void loadPresets(next)
  }

  const handleSubPlatformChange = (patch: Partial<FingerprintDraft>) => {
    const next: FingerprintDraft = {
      ...draft,
      ...patch,
      presetId: null,
      reallocateHardware: mode === 'edit' ? true : draft.reallocateHardware,
    }
    onChange(next)
    void fetchPreview(next)
  }

  const handleRandomizeDevice = () => {
    const currentPresetId = draft.presetId ?? preview?.isolation.preset_id ?? preview?.summary.preset_id ?? null
    const next: FingerprintDraft = {
      ...draft,
      presetId: null,
      customWebglEnabled: false,
      reallocateHardware: mode === 'edit' ? true : draft.reallocateHardware,
      deviceName: randomDeviceNameForOs(draft.os),
      macAddress: randomMacAddress(),
    }
    onChange(next)
    void fetchPreview(next, currentPresetId)
  }

  const handlePickPreset = (preset: DevicePreset) => {
    const next: FingerprintDraft = {
      ...draft,
      presetId: preset.id,
      os: preset.os === 'windows' ? 'windows' : 'macos',
      osVersion: preset.os_version || draft.osVersion,
      architecture: preset.architecture === 'x86' ? 'x86' : 'arm',
      screenPreset: 'preset',
      customWebglEnabled: false,
      reallocateHardware: mode === 'edit' ? true : draft.reallocateHardware,
    }
    onChange(next)
    setPickerOpen(false)
    void fetchPreview(next)
  }

  const familyKernels = useMemo(
    () => (catalog?.kernels ?? []).filter(k => k.family === draft.kernelFamily),
    [catalog, draft.kernelFamily],
  )
  const availableFamilyKernels = useMemo(
    () => familyKernels.filter(k => k.available),
    [familyKernels],
  )
  const selectedKernelId = draft.kernelId ?? (draft.kernelFamily === 'chromium' ? 'embedded-chromium' : '')
  const selectedKernel = catalog?.kernels.find(k => k.id === selectedKernelId) ?? null
  const nativeChromium = isNativeChromiumKernel(selectedKernel)
  const embeddedKernel = catalog?.kernels.find(k => k.id === 'embedded-chromium' && k.available)
  const actualKernelVersion = knownRuntimeVersion(selectedKernel?.version)
  const versionChoices = useMemo(() => {
    if (draft.kernelFamily !== 'firefox') return []
    const detected = availableFamilyKernels.map(k => k.major).filter((m): m is number => Boolean(m))
    const base = catalog?.supported_firefox_majors ?? []
    return [...new Set([...detected, ...base])].sort((a, b) => b - a)
  }, [catalog, draft.kernelFamily, availableFamilyKernels])

  const handleRuntimeKernelChange = (kernelId: string) => {
    const picked = catalog?.kernels.find(k => k.id === kernelId && k.available)
    if (!picked) return
    const next = selectRuntimeKernel(draft, picked)
    onChange(next)
    setPickerOpen(false)
    if (!isNativeChromiumKernel(picked) && (mode !== 'edit' || next.reallocateHardware)) {
      void fetchPreview(next)
    }
  }

  const filteredPresets = useMemo(() => {
    const q = presetSearch.trim().toLowerCase()
    if (!q) return presets
    return presets.filter(item =>
      [item.id, item.gpu, item.screen, item.os_label, item.fingerprint_hash]
        .some(v => v && v.toLowerCase().includes(q)),
    )
  }, [presets, presetSearch])

  // Summary card values: prefer fresh preview if fetched, else existing profile summary
  const summary = preview?.summary ?? (mode === 'edit' ? existingProfile?.isolation_summary ?? null : null)
  const displayHash = summary?.fingerprint_hash ?? existingProfile?.fingerprint_hash ?? ''
  const displayScreen =
    draft.screenPreset === 'custom'
      ? `${draft.customScreenW}×${draft.customScreenH}`
      : draft.screenPreset !== 'preset'
        ? draft.screenPreset.replace('x', '×')
        : (summary?.screen?.replace('x', '×') ?? (draft.os === 'macos' ? '1512×982' : '1920×1080'))
  const displayCores = draft.hardwareConcurrency || String(summary?.hardware_concurrency ?? 8)
  const displayMem = draft.deviceMemory || String(summary?.device_memory ?? 8)
  const displayGpu = draft.customWebglEnabled && draft.webglRenderer.trim()
    ? shortGpuName(draft.webglRenderer)
    : shortGpuName(summary?.gpu ?? existingProfile?.fingerprint?.gpu)
  const displayUa = draft.customUaEnabled && draft.userAgent.trim()
    ? draft.userAgent.trim()
    : (summary?.user_agent ?? existingProfile?.fingerprint?.user_agent ?? '')
  const firefoxMissing = draft.kernelFamily === 'firefox' && availableFamilyKernels.length === 0

  return (
    <section
      aria-label={t('Kernel & fingerprint studio')}
      className="rounded-xl border border-line bg-canvas/65 p-3.5 space-y-3"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck size={14} className="text-ok" aria-hidden="true" />
          <span className="text-[12.5px] font-semibold text-ink">{t('Browser kernel & fingerprint')}</span>
        </div>
        {mode !== 'batch' && !nativeChromium && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-dim transition-colors hover:border-line-strong hover:text-ink"
              onClick={() => {
                const nextOpen = !pickerOpen
                setPickerOpen(nextOpen)
                if (nextOpen) void loadPresets(draft)
              }}
            >
              <Layers size={11} aria-hidden="true" />
              {t('Device presets')}
            </button>
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-signal transition-colors hover:bg-signal-shade"
              disabled={loadingPreview}
              onClick={handleRandomizeDevice}
            >
              <RefreshCw size={11} className={loadingPreview ? 'animate-spin' : ''} aria-hidden="true" />
              {t('Switch real device')}
            </button>
          </div>
        )}
      </div>

      {/* Browser kernel family; the actual executable is selected below. */}
      <div className="space-y-2">
        <span className="block text-[10.5px] font-semibold uppercase tracking-[0.04em] text-ink-faint">
          {t('Browser kernel')}
        </span>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => handleKernelFamilyChange('chromium')}
            className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-left transition-all ${
              draft.kernelFamily === 'chromium'
                ? 'border-signal/60 bg-signal-shade/65 ring-1 ring-signal/25'
                : 'border-line bg-surface hover:border-line-strong'
            }`}
          >
            <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[12px] font-bold ${
              draft.kernelFamily === 'chromium' ? 'bg-signal text-white' : 'bg-raised text-ink-dim'
            }`}>
              {'Cr'}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-[12px] font-semibold text-ink">{t('Chromium kernel')}</span>
              <span className="block truncate text-[10.5px] text-ink-dim">{t('In-app browser with profile settings')}</span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleKernelFamilyChange('firefox')}
            className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-left transition-all ${
              draft.kernelFamily === 'firefox'
                ? 'border-warn/60 bg-warn-shade/55 ring-1 ring-warn/25'
                : 'border-line bg-surface hover:border-line-strong'
            }`}
          >
            <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[12px] font-bold ${
              draft.kernelFamily === 'firefox' ? 'bg-warn-dot text-white' : 'bg-raised text-ink-dim'
            }`}>
              {'Fx'}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-[12px] font-semibold text-ink">{t('Firefox / Camoufox')}</span>
              <span className="block truncate text-[10.5px] text-ink-dim">{t('Gecko engine · Isolated window')}</span>
            </span>
          </button>
        </div>

        <div className="rounded-lg border border-signal/30 bg-signal-shade/40 px-2.5 py-2 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-ink">{t('Keep browsing inside the app')}</span>
            <button
              type="button"
              className="btn btn-default h-auto min-h-[28px] px-2.5 py-1 text-[11.5px]"
              disabled={!embeddedKernel || selectedKernelId === embeddedKernel.id}
              onClick={() => { if (embeddedKernel) handleRuntimeKernelChange(embeddedKernel.id) }}
              aria-describedby={`${fieldId}-embedded-status`}
            >
              {t('Use built-in browser')}
              {selectedKernelId === 'embedded-chromium' && <Check size={12} aria-hidden="true" />}
            </button>
          </div>
          <p id={`${fieldId}-embedded-status`} className="text-[11px] leading-relaxed text-ink-dim">
            {loadingCatalog
              ? t('Scanning installed browser kernels…')
              : catalogError
                ? t('Could not load the browser catalog. Open Settings → Kernel Center and rescan before selecting a native browser.')
                : t('The built-in browser keeps tabs inside the app, applies this environment’s fingerprint settings, and reuses its own cookies and selected proxy. Save and restart to apply a change.')}
          </p>
        </div>

        {/* Runtime identity: Chromium versions come from the executable, not a spoof list. */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div>
            <label htmlFor={`${fieldId}-brand`} className="mb-1 block text-[10.5px] text-ink-faint">
              {draft.kernelFamily === 'chromium' && !nativeChromium ? t('Brand label (not browser engine)') : t('Kernel brand')}
            </label>
            <select
              id={`${fieldId}-brand`}
              className="field h-[28px] py-0 text-[11.5px]"
              value={draft.kernelBrand}
              disabled={nativeChromium}
              onChange={e => {
                const nextBrand = e.target.value as KernelBrand
                const next = { ...draft, kernelBrand: nextBrand }
                onChange(next)
                if (mode !== 'edit') void fetchPreview(next)
              }}
            >
              {draft.kernelFamily === 'chromium' ? (
                <>
                  <option value="chrome">{'Google Chrome'}</option>
                  <option value="edge">{'Microsoft Edge'}</option>
                </>
              ) : (
                <>
                  <option value="camoufox">{t('Camoufox (antidetect)')}</option>
                  <option value="firefox">{'Firefox'}</option>
                </>
              )}
            </select>
          </div>

          <div>
            <label htmlFor={`${fieldId}-version`} className="mb-1 block text-[10.5px] text-ink-faint">
              {draft.kernelFamily === 'chromium' ? t('Actual runtime version') : t('Kernel version')}
            </label>
            {draft.kernelFamily === 'chromium' ? (
              <input
                id={`${fieldId}-version`}
                className="field h-[28px] py-0 text-[11.5px]"
                value={actualKernelVersion ?? t('Version not detected')}
                readOnly
              />
            ) : (
              <select
                id={`${fieldId}-version`}
                className="field h-[28px] py-0 text-[11.5px]"
                value={draft.kernelVersion ?? ''}
                onChange={e => {
                  const ver = e.target.value ? Number(e.target.value) : null
                  const next = { ...draft, kernelVersion: ver }
                  onChange(next)
                  if (mode !== 'edit') void fetchPreview(next)
                }}
              >
                <option value="">{t('Auto-match')}</option>
                {versionChoices.map(v => (
                  <option key={v} value={v}>{`Gecko ${v}`}</option>
                ))}
              </select>
            )}
          </div>

          <div>
            <label htmlFor={`${fieldId}-runtime`} className="mb-1 block text-[10.5px] text-ink-faint">{t('Runtime engine')}</label>
            <select
              id={`${fieldId}-runtime`}
              className="field h-[28px] py-0 text-[11.5px]"
              value={selectedKernelId}
              onChange={e => handleRuntimeKernelChange(e.target.value)}
            >
              {draft.kernelFamily === 'chromium' && (
                <option value="embedded-chromium">{t('Built-in single-window')}</option>
              )}
              {availableFamilyKernels
                .filter(k => k.id !== 'embedded-chromium')
                .map(k => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
              {draft.kernelFamily === 'firefox' && availableFamilyKernels.length === 0 && (
                <option value="">{t('No local Gecko kernel detected')}</option>
              )}
              {draft.kernelId && !availableFamilyKernels.some(k => k.id === draft.kernelId) && (
                <option value={draft.kernelId} disabled>{t('Selected runtime unavailable')}</option>
              )}
            </select>
          </div>
        </div>

        {draft.kernelFamily === 'chromium' && !nativeChromium && (
          <p className="text-[11px] leading-relaxed text-ink-dim">
            {t('Embedded mode uses Electron Chromium, not installed Chrome or Edge. Brand labels do not change the engine; its reported version follows the actual runtime.')}
          </p>
        )}
        {nativeChromium && (
          <div className="space-y-1.5 rounded-lg border border-warn/30 bg-warn-shade/60 px-2.5 py-2 text-[11px] leading-relaxed text-warn" role="note">
            <p className="font-semibold">{t('Native browser: real device information')}</p>
            <p>{t('Chrome / Edge uses its real browser version, operating system, hardware, language and timezone. Fingerprint overrides and fingerprint-based unlinkability do not apply in this mode.')}</p>
            <p>{t('A separate profile directory and the selected proxy are retained. Existing embedded-browser cookies are not migrated. Sign in manually again; Google may still reject the login.')}</p>
          </div>
        )}

        {firefoxMissing && (
          <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-shade/60 px-2.5 py-2 text-[11px] text-warn">
            <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="flex-1">
              {t('No local Camoufox or Firefox executable detected yet. Configure a kernel path in ')}
              <Link href="/settings/" className="font-semibold underline">
                {t('Settings → Kernel Center')}
              </Link>
              {t(' before launching this profile.')}
            </span>
          </div>
        )}
      </div>

      {nativeChromium ? (
        <div>
          <label htmlFor={`${fieldId}-native-startup`} className="field-label">{t('Startup URLs (one per line)')}</label>
          <textarea
            id={`${fieldId}-native-startup`}
            rows={2}
            className="field resize-y font-mono text-[11px]"
            value={draft.startupUrlsText}
            onChange={e => update({ startupUrlsText: e.target.value })}
            placeholder="https://accounts.google.com/"
            spellCheck={false}
          />
        </div>
      ) : (
        <>
      {/* 2. System Platform Selector (Windows / macOS + Sub-platform Version & Arch) */}
      <div className="space-y-2">
        <span className="block text-[10.5px] font-semibold uppercase tracking-[0.04em] text-ink-faint">
          {t('Operating system platform')}
        </span>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => handleOsChange('windows')}
            className={`flex cursor-pointer items-center justify-between rounded-xl border px-3 py-2 text-[12px] font-medium transition-all ${
              draft.os === 'windows'
                ? 'border-signal/60 bg-signal text-white shadow-[0_2px_10px_-3px_rgba(124,123,255,0.5)]'
                : 'border-line bg-surface text-ink-dim hover:border-line-strong hover:text-ink'
            }`}
          >
            <span className="flex items-center gap-2">
              <span className="font-mono text-[11px] opacity-85">{'WIN'}</span>
              <span>Windows</span>
            </span>
            <span className={`text-[10.5px] ${draft.os === 'windows' ? 'text-white/80' : 'text-ink-faint'}`}>
              {'Win10 / Win11'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleOsChange('macos')}
            className={`flex cursor-pointer items-center justify-between rounded-xl border px-3 py-2 text-[12px] font-medium transition-all ${
              draft.os === 'macos'
                ? 'border-signal/60 bg-signal text-white shadow-[0_2px_10px_-3px_rgba(124,123,255,0.5)]'
                : 'border-line bg-surface text-ink-dim hover:border-line-strong hover:text-ink'
            }`}
          >
            <span className="flex items-center gap-2">
              <span className="font-mono text-[11px] opacity-85">{'MAC'}</span>
              <span>macOS</span>
            </span>
            <span className={`text-[10.5px] ${draft.os === 'macos' ? 'text-white/80' : 'text-ink-faint'}`}>
              {'M1–M4 / Intel'}
            </span>
          </button>
        </div>

        {/* OS Version + Chip Architecture + Isolation Tier */}
        <div className={`grid gap-2 ${draft.os === 'macos' ? 'grid-cols-3' : 'grid-cols-2'}`}>
          <div>
            <label className="mb-1 block text-[10.5px] text-ink-faint">{t('OS version')}</label>
            <select
              className="field h-[28px] py-0 text-[11.5px]"
              value={draft.osVersion}
              onChange={e => handleSubPlatformChange({ osVersion: e.target.value })}
            >
              {(draft.os === 'windows' ? WINDOWS_VERSIONS : MACOS_VERSIONS).map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {draft.os === 'macos' && (
            <div>
              <label className="mb-1 block text-[10.5px] text-ink-faint">{t('CPU architecture')}</label>
              <select
                className="field h-[28px] py-0 text-[11.5px]"
                value={draft.architecture}
                onChange={e => handleSubPlatformChange({ architecture: e.target.value as OsArchitecture })}
              >
                <option value="arm">{'Apple Silicon (ARM64)'}</option>
                <option value="x86">{'Intel (x86_64)'}</option>
              </select>
            </div>
          )}

          <div>
            <label className="mb-1 block text-[10.5px] text-ink-faint">{t('Isolation tier')}</label>
            <div className="grid h-[28px] grid-cols-2 rounded-lg border border-line bg-surface p-0.5 text-[11px]">
              {(['strict', 'standard'] as IsolationTier[]).map(choice => (
                <button
                  key={choice}
                  type="button"
                  onClick={() => update({ tier: choice })}
                  className={`cursor-pointer rounded-md font-medium transition-colors ${
                    draft.tier === choice ? 'bg-signal text-white' : 'text-ink-dim hover:text-ink'
                  }`}
                >
                  {choice === 'strict' ? t('Strict') : t('Standard')}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 3. Real-Device Hardware Preview Card */}
      <div className="rounded-lg border border-line bg-surface p-2.5">
        {loadingPreview && !summary ? (
          <div className="flex items-center gap-2 py-2 text-[12px] text-ink-dim">
            <LoaderCircle size={13} className="animate-spin text-signal" aria-hidden="true" />
            {t('Allocating unique real device…')}
          </div>
        ) : previewError ? (
          <p className="text-[11.5px] text-danger">{t(previewError)}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {displayHash && mode !== 'batch' && (
                  <span className="rounded-md bg-sidebar px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ink ring-1 ring-line">
                    {displayHash}
                  </span>
                )}
                <span className="inline-flex items-center gap-1 rounded-full bg-ok-shade px-2 py-0.5 text-[10.5px] font-medium text-ok">
                  <Sparkles size={10} aria-hidden="true" />
                  {mode === 'batch' ? t('Auto-deduplicated per browser') : t('Deduplicated')}
                </span>
                {mode === 'edit' && draft.reallocateHardware && (
                  <span className="rounded-full bg-signal-shade px-2 py-0.5 text-[10.5px] font-medium text-signal">
                    {t('New device pending save')}
                  </span>
                )}
              </div>
              <span className="font-mono text-[10.5px] text-ink-faint">
                {draft.kernelFamily === 'chromium'
                  ? `Chromium ${actualKernelVersion ?? t('Version not detected')}`
                  : `${draft.kernelBrand.toUpperCase()} ${draft.kernelVersion ?? 'AUTO'}`}
              </span>
            </div>

            <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11.5px] text-ink-dim">
              <span className="flex items-center gap-1.5 truncate">
                <Monitor size={11} className="shrink-0 text-ink-faint" aria-hidden="true" />
                <span className="font-mono text-ink">{displayScreen}</span>
              </span>
              <span className="flex items-center gap-1.5 truncate">
                <Cpu size={11} className="shrink-0 text-ink-faint" aria-hidden="true" />
                <span className="font-mono text-ink">
                  {t('{count} cores', { count: displayCores })} · {displayMem} GB
                </span>
              </span>
              <span className="col-span-2 truncate font-mono text-[11px] text-ink-dim" title={displayGpu}>
                {OS_LABELS[draft.os]} · {displayGpu}
              </span>
            </div>
          </>
        )}
      </div>

      {/* Inline Device Preset Picker Drawer */}
      {pickerOpen && mode !== 'batch' && (
        <div className="dialog-in rounded-xl border border-signal/30 bg-surface p-2.5 space-y-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
              <input
                className="field h-[28px] py-0 pl-7 text-[11.5px]"
                value={presetSearch}
                onChange={e => setPresetSearch(e.target.value)}
                placeholder={t('Search GPU, resolution, or OS version…')}
              />
            </div>
            <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">
              {filteredPresets.length}
            </span>
          </div>

          <div className="max-h-[170px] divide-y divide-line overflow-y-auto rounded-lg border border-line bg-canvas/50">
            {loadingPresets ? (
              <div className="flex items-center justify-center gap-2 py-5 text-[11.5px] text-ink-dim">
                <LoaderCircle size={12} className="animate-spin text-signal" />
                {t('Loading device presets…')}
              </div>
            ) : filteredPresets.length === 0 ? (
              <p className="py-4 text-center text-[11.5px] text-ink-faint">{t('No matching device presets')}</p>
            ) : (
              filteredPresets.map(preset => {
                const selected = (draft.presetId ?? summary?.preset_id) === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handlePickPreset(preset)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] transition-colors ${
                      selected ? 'bg-signal-shade/65' : 'hover:bg-raised/60'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono font-medium text-ink">
                          {shortGpuName(preset.gpu)}
                        </span>
                        {selected && <Check size={11} className="shrink-0 text-signal" />}
                        {preset.in_use && (
                          <span className="shrink-0 rounded bg-warn-shade px-1 text-[9.5px] text-warn">
                            {t('In use')}
                          </span>
                        )}
                      </div>
                      <p className="truncate font-mono text-[10px] text-ink-faint">
                        {`${preset.os_label ?? OS_LABELS[preset.os]} · ${preset.screen} · ${preset.hardware_concurrency}C/${preset.device_memory ?? 8}G`}
                      </p>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </div>
      )}

      {/* Active Policy Pills */}
      <div className="flex flex-wrap gap-1.5">
        <span className="pill bg-surface text-[10.5px] text-ink-dim">
          <span className="h-1.5 w-1.5 rounded-full bg-signal" aria-hidden="true" />
          {draft.timezoneMode === 'fixed' ? draft.timezone.split('/').pop()?.replace('_', ' ') : t('Timezone follows exit IP')}
        </span>
        <span className="pill bg-surface text-[10.5px] text-ink-dim">
          <span className="h-1.5 w-1.5 rounded-full bg-signal" aria-hidden="true" />
          {draft.localeMode === 'fixed' ? draft.languagesKey : t('Language follows exit IP')}
        </span>
        <span className={`pill text-[10.5px] ${draft.webrtcPolicy === 'block' ? 'border-ok/25 bg-ok-shade/70 text-ok' : 'bg-surface text-ink-dim'}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${draft.webrtcPolicy === 'block' ? 'bg-ok-dot' : 'bg-warn-dot'}`} aria-hidden="true" />
          {`WebRTC: ${draft.webrtcPolicy}`}
        </span>
        {draft.portScanProtection && (
          <span className="pill border-ok/25 bg-ok-shade/70 text-[10.5px] text-ok">
            <span className="h-1.5 w-1.5 rounded-full bg-ok-dot" aria-hidden="true" />
            {t('Port scan guard')}
          </span>
        )}
      </div>

      {/* 4. Collapsible Full AdsPower-Style Fingerprint Settings */}
      <button
        type="button"
        onClick={() => setAdvancedOpen(v => !v)}
        className="flex w-full cursor-pointer items-center justify-between border-t border-line pt-2.5 text-[11.5px] font-medium text-signal hover:underline"
      >
        <span className="inline-flex items-center gap-1.5">
          <Sliders size={12} aria-hidden="true" />
          {t('Advanced fingerprint parameters (UA, Timezone, Geo, WebGL, Audio, Fonts, Startup URLs)')}
        </span>
        {advancedOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
      </button>

      {advancedOpen && (
        <div className="space-y-3 pt-1">
          {/* Sub-Tabs */}
          <div className="grid grid-cols-3 rounded-lg border border-line bg-surface p-0.5 text-[11px]">
            {([
              { id: 'network', label: t('Identity & Geo'), icon: Globe },
              { id: 'hardware', label: t('Hardware & GPU'), icon: HardDrive },
              { id: 'advanced', label: t('Privacy & Startup'), icon: Shield },
            ] as const).map(tab => {
              const Icon = tab.icon
              const active = advTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setAdvTab(tab.id)}
                  className={`flex cursor-pointer items-center justify-center gap-1 rounded-md py-1 font-medium transition-colors ${
                    active ? 'bg-raised text-ink shadow-xs ring-1 ring-line' : 'text-ink-dim hover:text-ink'
                  }`}
                >
                  <Icon size={11} aria-hidden="true" />
                  <span>{tab.label}</span>
                </button>
              )
            })}
          </div>

          {advTab === 'network' && (
            <div className="space-y-2.5 text-[11.5px]">
              {/* User-Agent */}
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="field-label mb-0">{'User-Agent'}</label>
                  <label className="inline-flex cursor-pointer items-center gap-1 text-[10.5px] text-ink-dim">
                    <input
                      type="checkbox"
                      checked={draft.customUaEnabled}
                      onChange={e => update({ customUaEnabled: e.target.checked, userAgent: draft.userAgent || displayUa })}
                      className="accent-signal"
                    />
                    {t('Custom UA')}
                  </label>
                </div>
                <textarea
                  rows={2}
                  disabled={!draft.customUaEnabled}
                  className="field resize-none font-mono text-[10.5px]"
                  value={draft.customUaEnabled ? draft.userAgent : displayUa}
                  onChange={e => update({ userAgent: e.target.value })}
                  spellCheck={false}
                />
              </div>

              {/* Timezone */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('Timezone mode')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.timezoneMode}
                    onChange={e => update({ timezoneMode: e.target.value as TimezoneMode })}
                  >
                    <option value="fixed">{t('Fixed timezone')}</option>
                    <option value="follow_exit">{t('Follow exit IP')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('Timezone')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    disabled={draft.timezoneMode !== 'fixed'}
                    value={draft.timezone}
                    onChange={e => update({ timezone: e.target.value })}
                  >
                    {TIMEZONE_OPTIONS.map(tz => (
                      <option key={tz.value} value={tz.value}>{tz.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Language */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('Language mode')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.localeMode}
                    onChange={e => update({ localeMode: e.target.value as LocaleMode })}
                  >
                    <option value="fixed">{t('Fixed language')}</option>
                    <option value="follow_exit">{t('Follow exit IP')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('Browser language')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    disabled={draft.localeMode !== 'fixed'}
                    value={draft.languagesKey}
                    onChange={e => update({ languagesKey: e.target.value, savedLanguages: null })}
                  >
                    {draft.savedLanguages && (
                      <option value={draft.languagesKey}>{draft.savedLanguages.join(', ')}</option>
                    )}
                    {LANGUAGE_PRESETS.filter(lang => !draft.savedLanguages || lang.key !== draft.languagesKey).map(lang => (
                      <option key={lang.key} value={lang.key}>{lang.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Geolocation */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('Geolocation')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.geolocationMode}
                    onChange={e => update({ geolocationMode: e.target.value as GeolocationMode })}
                  >
                    <option value="follow_exit">{t('Follow exit IP')}</option>
                    <option value="custom">{t('Custom coordinates')}</option>
                    <option value="prompt">{t('Ask (browser prompt)')}</option>
                    <option value="block">{t('Block completely')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('WebRTC policy')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.webrtcPolicy}
                    onChange={e => update({ webrtcPolicy: e.target.value as WebRtcPolicy })}
                  >
                    <option value="block">{t('Block completely')}</option>
                    <option value="spoof_exit">{t('Spoof as exit IP')}</option>
                    <option value="forward">{t('Forward through proxy')}</option>
                    <option value="real">{t('Real (not recommended)')}</option>
                  </select>
                </div>
              </div>

              {draft.geolocationMode === 'custom' && (
                <div className="grid grid-cols-3 gap-2 rounded-lg border border-line bg-surface p-2">
                  <div>
                    <label className="field-label">{t('Latitude')}</label>
                    <input
                      className="field h-[28px] py-0 font-mono text-[11.5px]"
                      value={draft.geoLat}
                      onChange={e => update({ geoLat: e.target.value })}
                      placeholder="34.0522"
                    />
                  </div>
                  <div>
                    <label className="field-label">{t('Longitude')}</label>
                    <input
                      className="field h-[28px] py-0 font-mono text-[11.5px]"
                      value={draft.geoLon}
                      onChange={e => update({ geoLon: e.target.value })}
                      placeholder="-118.2437"
                    />
                  </div>
                  <div>
                    <label className="field-label">{t('Accuracy (m)')}</label>
                    <input
                      className="field h-[28px] py-0 font-mono text-[11.5px]"
                      value={draft.geoAccuracy}
                      onChange={e => update({ geoAccuracy: e.target.value })}
                      placeholder="35"
                    />
                  </div>
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink">
                <input
                  type="checkbox"
                  checked={draft.installWebrtcGuard}
                  onChange={e => update({ installWebrtcGuard: e.target.checked })}
                  className="accent-signal"
                />
                <span>{t('Install built-in WebRTC & DNS leak guard extension')}</span>
              </label>
            </div>
          )}

          {advTab === 'hardware' && (
            <div className="space-y-2.5 text-[11.5px]">
              {/* Screen & DPR */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('Screen resolution')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.screenPreset}
                    onChange={e => update({ screenPreset: e.target.value })}
                  >
                    {SCREEN_PRESETS_BY_OS[draft.os].map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('Pixel ratio (DPR)')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.devicePixelRatio}
                    onChange={e => update({ devicePixelRatio: e.target.value })}
                  >
                    <option value="">{t('Follow preset')}</option>
                    <option value="1">{t('1x (Standard)')}</option>
                    <option value="1.25">{t('1.25x (Windows Scaled)')}</option>
                    <option value="1.5">{t('1.5x (4K Scaled)')}</option>
                    <option value="2">{t('2x (Retina)')}</option>
                  </select>
                </div>
              </div>

              {draft.screenPreset === 'custom' && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="field-label">{t('Width (px)')}</label>
                    <input
                      type="number"
                      min={800}
                      max={7680}
                      className="field h-[28px] py-0 font-mono text-[11.5px]"
                      value={draft.customScreenW}
                      onChange={e => update({ customScreenW: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label">{t('Height (px)')}</label>
                    <input
                      type="number"
                      min={600}
                      max={4320}
                      className="field h-[28px] py-0 font-mono text-[11.5px]"
                      value={draft.customScreenH}
                      onChange={e => update({ customScreenH: e.target.value })}
                    />
                  </div>
                </div>
              )}

              {/* CPU & Memory */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('CPU concurrency')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.hardwareConcurrency}
                    onChange={e => update({ hardwareConcurrency: e.target.value })}
                  >
                    <option value="">{t('Follow preset')}</option>
                    {[4, 6, 8, 10, 12, 16].map(c => (
                      <option key={c} value={String(c)}>{t('{count} cores', { count: c })}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('Device memory')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.deviceMemory}
                    onChange={e => update({ deviceMemory: e.target.value })}
                  >
                    <option value="">{t('Follow preset')}</option>
                    {[2, 4, 8].map(m => (
                      <option key={m} value={String(m)}>{m} GB</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Canvas / WebGL / Audio / ClientRects Noise Matrix */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('Canvas protection')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.canvasPolicy}
                    onChange={e => update({ canvasPolicy: e.target.value as CanvasPolicy })}
                  >
                    <option value="stable_hardware">{t('Stable hardware noise')}</option>
                    <option value="session_noise">{t('Session noise')}</option>
                    <option value="off">{t('Off (real)')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('WebGL image & metadata')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.webglPolicy}
                    onChange={e => update({ webglPolicy: e.target.value as NoisePolicy })}
                  >
                    <option value="stable_hardware">{t('Stable hardware noise')}</option>
                    <option value="session_noise">{t('Session noise')}</option>
                    <option value="off">{t('Off (real)')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('AudioContext')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.audioPolicy}
                    onChange={e => update({ audioPolicy: e.target.value as NoisePolicy })}
                  >
                    <option value="stable_hardware">{t('Stable hardware noise')}</option>
                    <option value="session_noise">{t('Session noise')}</option>
                    <option value="off">{t('Off (real)')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('ClientRects')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.clientRectsPolicy}
                    onChange={e => update({ clientRectsPolicy: e.target.value as NoisePolicy })}
                  >
                    <option value="stable_hardware">{t('Stable hardware noise')}</option>
                    <option value="session_noise">{t('Session noise')}</option>
                    <option value="off">{t('Off (real)')}</option>
                  </select>
                </div>
              </div>

              {/* Optional Custom WebGL Vendor / Renderer */}
              <div className="space-y-1.5 rounded-lg border border-line bg-surface p-2">
                <label className="flex cursor-pointer items-center gap-2 text-[11px] font-medium text-ink">
                  <input
                    type="checkbox"
                    checked={draft.customWebglEnabled}
                    onChange={e =>
                      update({
                        customWebglEnabled: e.target.checked,
                        webglVendor: draft.webglVendor || summary?.vendor || '',
                        webglRenderer: draft.webglRenderer || summary?.gpu || '',
                      })
                    }
                    className="accent-signal"
                  />
                  <span>{t('Custom WebGL Vendor / Renderer')}</span>
                </label>
                {draft.customWebglEnabled && (
                  <div className="grid grid-cols-1 gap-1.5 pt-1">
                    <input
                      className="field h-[26px] py-0 font-mono text-[11px]"
                      value={draft.webglVendor}
                      onChange={e => update({ webglVendor: e.target.value })}
                      placeholder="Google Inc. (NVIDIA)"
                    />
                    <input
                      className="field h-[26px] py-0 font-mono text-[11px]"
                      value={draft.webglRenderer}
                      onChange={e => update({ webglRenderer: e.target.value })}
                      placeholder="ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)"
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {advTab === 'advanced' && (
            <div className="space-y-2.5 text-[11.5px]">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="field-label">{t('Fonts fingerprint')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.fontsPolicy}
                    onChange={e => update({ fontsPolicy: e.target.value as FontsPolicy })}
                  >
                    <option value="os_preset">{t('Match OS font list')}</option>
                    <option value="off">{t('Off (host fonts)')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('SpeechVoices')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.speechVoicesPolicy}
                    onChange={e => update({ speechVoicesPolicy: e.target.value as SpeechVoicesPolicy })}
                  >
                    <option value="os_preset">{t('Match OS voices')}</option>
                    <option value="off">{t('Off (real)')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('MediaDevices')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.mediaDevicesPolicy}
                    onChange={e => update({ mediaDevicesPolicy: e.target.value as MediaDevicesPolicy })}
                  >
                    <option value="spoof">{t('Spoof virtual devices')}</option>
                    <option value="block">{t('Hide all devices')}</option>
                    <option value="real">{t('Real')}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">{t('Do Not Track (DNT)')}</label>
                  <select
                    className="field h-[28px] py-0 text-[11.5px]"
                    value={draft.doNotTrack}
                    onChange={e => update({ doNotTrack: e.target.value as DoNotTrackMode })}
                  >
                    <option value="default">{t('Default')}</option>
                    <option value="on">{t('Enable (1)')}</option>
                    <option value="off">{t('Disable (0)')}</option>
                  </select>
                </div>
              </div>

              {draft.mediaDevicesPolicy === 'spoof' && (
                <div className="grid grid-cols-3 gap-2 rounded-lg border border-line bg-surface p-2">
                  <div>
                    <label className="field-label">{t('Microphones')}</label>
                    <input
                      type="number"
                      min={0}
                      max={4}
                      className="field h-[26px] py-0 font-mono text-[11.5px]"
                      value={draft.audioInputs}
                      onChange={e => update({ audioInputs: Math.max(0, Math.min(4, Number(e.target.value) || 0)) })}
                    />
                  </div>
                  <div>
                    <label className="field-label">{t('Speakers')}</label>
                    <input
                      type="number"
                      min={0}
                      max={4}
                      className="field h-[26px] py-0 font-mono text-[11.5px]"
                      value={draft.audioOutputs}
                      onChange={e => update({ audioOutputs: Math.max(0, Math.min(4, Number(e.target.value) || 0)) })}
                    />
                  </div>
                  <div>
                    <label className="field-label">{t('Cameras')}</label>
                    <input
                      type="number"
                      min={0}
                      max={4}
                      className="field h-[26px] py-0 font-mono text-[11.5px]"
                      value={draft.videoInputs}
                      onChange={e => update({ videoInputs: Math.max(0, Math.min(4, Number(e.target.value) || 0)) })}
                    />
                  </div>
                </div>
              )}

              {/* Port Scan Protection */}
              <div className="space-y-1.5 rounded-lg border border-line bg-surface p-2">
                <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink">
                  <input
                    type="checkbox"
                    checked={draft.portScanProtection}
                    onChange={e => update({ portScanProtection: e.target.checked })}
                    className="accent-signal"
                  />
                  <span>{t('Port scan protection (block localhost / 127.0.0.1 probing)')}</span>
                </label>
                {draft.portScanProtection && (
                  <input
                    className="field h-[26px] py-0 font-mono text-[11px]"
                    value={draft.portScanAllowlistText}
                    onChange={e => update({ portScanAllowlistText: e.target.value })}
                    placeholder={t('Optional allowed local ports, e.g. 3000, 8080')}
                  />
                )}
              </div>

              {/* Device Name & MAC Address */}
              {mode !== 'batch' && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label className="field-label mb-0">{t('Device name')}</label>
                      <button
                        type="button"
                        onClick={() => update({ deviceName: randomDeviceNameForOs(draft.os) })}
                        className="inline-flex cursor-pointer items-center gap-0.5 text-[10px] text-signal hover:underline"
                      >
                        <Dices size={10} />{t('Random')}
                      </button>
                    </div>
                    <input
                      className="field h-[28px] py-0 font-mono text-[11px]"
                      value={draft.deviceName}
                      onChange={e => update({ deviceName: e.target.value })}
                      placeholder={draft.os === 'macos' ? 'MacBook-Pro-A1B2' : 'DESKTOP-7F2C9A'}
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label className="field-label mb-0">{t('MAC address')}</label>
                      <button
                        type="button"
                        onClick={() => update({ macAddress: randomMacAddress() })}
                        className="inline-flex cursor-pointer items-center gap-0.5 text-[10px] text-signal hover:underline"
                      >
                        <Dices size={10} />{t('Random')}
                      </button>
                    </div>
                    <input
                      className="field h-[28px] py-0 font-mono text-[11px]"
                      value={draft.macAddress}
                      onChange={e => update({ macAddress: e.target.value })}
                      placeholder="02:A4:9C:1B:6E:08"
                    />
                  </div>
                </div>
              )}

              {/* Startup URLs */}
              <div>
                <label className="field-label">{t('Startup URLs (one per line)')}</label>
                <textarea
                  rows={2}
                  className="field resize-y font-mono text-[11px]"
                  value={draft.startupUrlsText}
                  onChange={e => update({ startupUrlsText: e.target.value })}
                  placeholder={'https://browserleaks.com/ip\nhttps://whoer.net'}
                  spellCheck={false}
                />
              </div>
            </div>
          )}
        </div>
      )}
        </>
      )}
    </section>
  )
}
