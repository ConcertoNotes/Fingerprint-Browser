import type { KernelBrand, KernelFamily, KernelInfo } from './api'

/** Chromium is always the selected executable's real version, never a UA-only version. */
export function runtimeKernelVersion(family: KernelFamily, requested: number | null | undefined): number | null {
  return family === 'chromium' ? null : requested ?? null
}

export function knownRuntimeVersion(version: string | null | undefined): string | null {
  const value = version?.trim()
  return value && /^\d+(?:\.|$)/.test(value) ? value : null
}

export function isNativeChromiumKernel(kernel: KernelInfo | null | undefined): boolean {
  return kernel?.family === 'chromium' && kernel.launch_mode === 'external'
}

/** Prefer the OS installation; never silently fall back to embedded Chromium or Edge. */
export function findNativeChromeKernel(kernels: readonly KernelInfo[]): KernelInfo | null {
  const candidates = kernels.filter(kernel =>
    kernel.available && isNativeChromiumKernel(kernel) && kernel.brand === 'chrome',
  )
  return candidates.find(kernel => kernel.source === 'system') ?? candidates[0] ?? null
}

export interface RuntimeKernelSelection {
  kernelFamily: KernelFamily
  kernelBrand: KernelBrand
  kernelVersion: number | null
  kernelId: string | null
  customUaEnabled: boolean
  userAgent: string
}

/** Select only a runtime descriptor; do not launch, migrate cookies, or rotate saved hardware. */
export function selectRuntimeKernel<T extends RuntimeKernelSelection>(draft: T, kernel: KernelInfo): T {
  return {
    ...draft,
    kernelFamily: kernel.family,
    kernelBrand: kernel.brand,
    kernelVersion: runtimeKernelVersion(kernel.family, kernel.major),
    kernelId: kernel.launch_mode === 'embedded' ? null : kernel.id,
  }
}
