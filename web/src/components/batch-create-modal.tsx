'use client'

import { useEffect, useMemo, useState } from 'react'
import { Check, Layers, LoaderCircle, Plus, Search, Sparkles } from 'lucide-react'

import {
  buildIsolationInputFromDraft,
  createDefaultFingerprintDraft,
  FingerprintStudio,
  type FingerprintDraft,
} from '@/components/fingerprint-studio'
import { useI18n } from '@/components/i18n-provider'
import { Modal } from '@/components/modal'
import { useToast } from '@/components/toast'
import {
  groupsAPI,
  profilesAPI,
  type BatchProfileCreateResult,
  type Group,
  type IsolationPreview,
} from '@/lib/api'
import { networkAPI, type NetworkNode } from '@/lib/network-api'
import { flag, maskIp } from '@/lib/network-map'

interface Props {
  open: boolean
  groups: Group[]
  onClose: () => void
  onCreated: (result: BatchProfileCreateResult) => void | Promise<void>
  onGroupCreated?: (group: Group) => void
}

export function BatchCreateModal({ open, groups, onClose, onCreated, onGroupCreated }: Props) {
  if (!open) return null
  return (
    <BatchCreateModalContent
      groups={groups}
      onClose={onClose}
      onCreated={onCreated}
      onGroupCreated={onGroupCreated}
    />
  )
}

function BatchCreateModalContent({
  groups,
  onClose,
  onCreated,
  onGroupCreated,
}: Omit<Props, 'open'>) {
  const { t } = useI18n()
  const toast = useToast()

  const [namePrefix, setNamePrefix] = useState('Profile')
  const [count, setCount] = useState(5)
  const [startIndex, setStartIndex] = useState(1)
  const [group, setGroup] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [notes, setNotes] = useState('')
  const [ipDriftGuard, setIpDriftGuard] = useState(true)

  const [nodeAssignment, setNodeAssignment] = useState<'none' | 'unique_only' | 'round_robin'>('none')
  const [nodes, setNodes] = useState<NetworkNode[]>([])
  const [maskIps, setMaskIps] = useState(false)
  const [nodeSearch, setNodeSearch] = useState('')
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([])

  const [draft, setDraft] = useState<FingerprintDraft>(() => createDefaultFingerprintDraft())
  const [preview, setPreview] = useState<IsolationPreview | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const useNodes = nodeAssignment !== 'none'
  const hasEnoughNodes = !useNodes || selectedNodeIds.length >= (nodeAssignment === 'unique_only' ? count : 1)

  useEffect(() => {
    if (!useNodes) return
    let active = true
    Promise.all([networkAPI.nodes({ limit: 500 }), networkAPI.status()])
      .then(([nodeRes, statusRes]) => {
        if (!active) return
        setNodes(nodeRes.nodes.filter(n => n.status === 'active'))
        setMaskIps(statusRes.settings.mask_exit_ips)
      })
      .catch(() => {})
    return () => { active = false }
  }, [useNodes])

  const filteredNodes = useMemo(() => {
    const q = nodeSearch.trim().toLowerCase()
    return nodes
      .filter(node => {
        if (!q) return true
        return [node.name, node.check?.exit_ip, node.check?.city, node.check?.country_iso, node.subscription_name]
          .some(v => v && v.toLowerCase().includes(q))
      })
      .sort((a, b) => {
        const aBound = a.bound_count ?? a.profile_count ?? 0
        const bBound = b.bound_count ?? b.profile_count ?? 0
        if (aBound !== bBound) return aBound - bBound
        return (a.check?.latency_ms ?? 99999) - (b.check?.latency_ms ?? 99999)
      })
  }, [nodes, nodeSearch])

  const previewRange = useMemo(() => {
    const clean = namePrefix.trim() || 'Profile'
    const safeCount = Math.max(1, Math.min(50, count))
    const safeStart = Math.max(1, startIndex)
    const width = Math.max(2, String(safeStart + safeCount - 1).length)
    const first = `${clean}-${String(safeStart).padStart(width, '0')}`
    const last = `${clean}-${String(safeStart + safeCount - 1).padStart(width, '0')}`
    return safeCount === 1 ? first : `${first} … ${last}`
  }, [namePrefix, count, startIndex])

  function toggleNode(nodeId: string) {
    setSelectedNodeIds(prev =>
      prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId],
    )
  }

  function autoPickUnusedNodes() {
    const unused = filteredNodes
      .filter(n => (n.bound_count ?? n.profile_count ?? 0) === 0)
      .slice(0, count)
      .map(n => n.id)
    setSelectedNodeIds(unused)
  }

  async function createGroupInline() {
    const trimmed = newGroupName.trim()
    if (!trimmed) return
    try {
      const created = await groupsAPI.create({ name: trimmed })
      onGroupCreated?.(created)
      setGroup(created.id)
      setNewGroupName('')
      setCreatingGroup(false)
      toast('ok', t('Group created'), created.name)
    } catch (err) {
      toast('error', t('Could not create group'), t(err instanceof Error ? err.message : String(err)))
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!namePrefix.trim() || submitting || !hasEnoughNodes) return
    setSubmitting(true)
    setError(null)
    try {
      const tags = tagsText
        .split(/[,，]/)
        .map(tag => tag.trim())
        .filter(Boolean)

      const isolation = buildIsolationInputFromDraft(draft, preview, { isBatch: true })
      const res = await profilesAPI.batchCreateProfiles({
        name_prefix: namePrefix.trim(),
        count: Math.max(1, Math.min(50, count)),
        start_index: Math.max(1, startIndex),
        group: group || null,
        tags,
        notes: notes.trim() || null,
        isolation,
        node_ids: nodeAssignment === 'none' ? [] : selectedNodeIds,
        node_assignment: nodeAssignment,
        ip_drift_guard: ipDriftGuard,
      })
      await onCreated(res)
      onClose()
    } catch (err) {
      setError(t(err instanceof Error ? err.message : String(err)))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open
      title={t('Batch create isolated browsers')}
      subtitle={t('Generate up to 50 profiles with unique deduplicated hardware fingerprints in one click')}
      width={940}
      onClose={() => { if (!submitting) onClose() }}
      footer={
        <>
          <span className="mr-auto font-mono text-[11.5px] text-ink-dim">
            {t('Will create {count} browsers', { count: Math.max(1, Math.min(50, count)) })}: <strong className="text-ink">{previewRange}</strong>
          </span>
          <button type="button" className="btn btn-default" disabled={submitting} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button
            type="submit"
            form="batch-create-form"
            className="btn btn-primary"
            disabled={submitting || !namePrefix.trim() || !hasEnoughNodes}
          >
            {submitting ? <LoaderCircle size={13} className="animate-spin" /> : <Layers size={13} />}
            {t('Batch create ({count})', { count: Math.max(1, Math.min(50, count)) })}
          </button>
        </>
      }
    >
      <form id="batch-create-form" onSubmit={handleSubmit} className="grid gap-4 lg:grid-cols-2">
        {/* Left Column: Naming, Quantity, Organization & Proxy Allocation */}
        <div className="space-y-3.5">
          <div className="grid grid-cols-3 gap-2.5">
            <div className="col-span-2">
              <label className="field-label" htmlFor="batch-prefix">{t('Name prefix')}</label>
              <input
                id="batch-prefix"
                className="field"
                value={namePrefix}
                maxLength={80}
                onChange={e => setNamePrefix(e.target.value)}
                placeholder="US-Shop"
                data-modal-autofocus
              />
            </div>
            <div>
              <label className="field-label" htmlFor="batch-start">{t('Start index')}</label>
              <input
                id="batch-start"
                type="number"
                min={1}
                max={9999}
                className="field font-mono"
                value={startIndex}
                onChange={e => setStartIndex(Math.max(1, Number(e.target.value) || 1))}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="field-label mb-0" htmlFor="batch-count">{t('Quantity (1–50)')}</label>
              <div className="flex gap-1">
                {[3, 5, 10, 20].map(preset => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setCount(preset)}
                    className={`cursor-pointer rounded-md px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                      count === preset ? 'bg-signal text-white' : 'bg-raised text-ink-dim hover:text-ink'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="batch-count"
              type="number"
              min={1}
              max={50}
              className="field font-mono"
              value={count}
              onChange={e => setCount(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="field-label mb-0">{t('Group')}</label>
                <button
                  type="button"
                  onClick={() => setCreatingGroup(v => !v)}
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-signal hover:underline"
                >
                  <Plus size={10} />{t('New group')}
                </button>
              </div>
              {creatingGroup ? (
                <div className="flex gap-1">
                  <input
                    className="field h-[32px] py-0 text-[12px]"
                    value={newGroupName}
                    onChange={e => setNewGroupName(e.target.value)}
                    placeholder={t('Name')}
                  />
                  <button type="button" className="btn btn-primary h-[32px] px-2 text-[11.5px]" onClick={createGroupInline} disabled={!newGroupName.trim()}>
                    {t('Add')}
                  </button>
                </div>
              ) : (
                <select className="field h-[32px] py-0 text-[12.5px]" value={group} onChange={e => setGroup(e.target.value)}>
                  <option value="">{t('Ungrouped')}</option>
                  {groups.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              )}
            </div>
            <div>
              <label className="field-label">{t('Tags')}</label>
              <input
                className="field h-[32px] py-0 text-[12.5px]"
                value={tagsText}
                onChange={e => setTagsText(e.target.value)}
                placeholder={t('shop, ads')}
              />
            </div>
          </div>

          <div>
            <label className="field-label">{t('Memo')}</label>
            <input
              className="field"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder={t('Shared memo for this batch…')}
            />
          </div>

          {/* Proxy Node Batch Assignment */}
          <div className="rounded-xl border border-line bg-canvas/65 p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-ink">{t('Network connection')}</span>
              {useNodes && (
                <button
                  type="button"
                  onClick={autoPickUnusedNodes}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-signal hover:underline"
                >
                  <Sparkles size={11} />
                  {t('Auto-pick {count} unused', { count })}
                </button>
              )}
            </div>

            <div className="grid grid-cols-3 rounded-lg border border-line bg-surface p-0.5 text-[11px]">
              {([
                { value: 'none', label: t('Direct connection') },
                { value: 'unique_only', label: t('1-to-1 exclusive') },
                { value: 'round_robin', label: t('Round-robin') },
              ] as const).map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={nodeAssignment === opt.value}
                  onClick={() => setNodeAssignment(opt.value)}
                  className={`cursor-pointer rounded-md py-1 font-medium transition-colors ${
                    nodeAssignment === opt.value ? 'bg-signal text-white' : 'text-ink-dim hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {useNodes ? (
              <>
                <div className="relative">
                  <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
                  <input
                    className="field h-[28px] py-0 pl-7 text-[11.5px]"
                    value={nodeSearch}
                    onChange={e => setNodeSearch(e.target.value)}
                    placeholder={t('Filter proxy nodes…')}
                  />
                </div>
                <div className="max-h-[168px] divide-y divide-line overflow-y-auto rounded-lg border border-line bg-surface">
                  {filteredNodes.length === 0 ? (
                    <p className="py-4 text-center text-[11.5px] text-ink-faint">{t('No active proxy nodes available')}</p>
                  ) : (
                    filteredNodes.slice(0, 120).map(node => {
                      const picked = selectedNodeIds.includes(node.id)
                      const bound = node.bound_count ?? node.profile_count ?? 0
                      return (
                        <button
                          key={node.id}
                          type="button"
                          onClick={() => toggleNode(node.id)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11.5px] transition-colors ${
                            picked ? 'bg-signal-shade/60' : 'hover:bg-raised/60'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${picked ? 'border-signal bg-signal text-white' : 'border-line-strong'}`}>
                              {picked && <Check size={9} strokeWidth={3} />}
                            </span>
                            <span>{flag(node.check?.country_iso) || '🌐'}</span>
                            <span className="truncate font-medium text-ink">{node.name}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-ink-dim">
                            {bound > 0 && <span className="rounded bg-warn-shade px-1 text-warn">{bound}</span>}
                            <span>{maskIp(node.check?.exit_ip, maskIps)}</span>
                          </span>
                        </button>
                      )
                    })
                  )}
                </div>
                <p className="text-[10.5px] text-ink-faint">
                  {t('{selected} node(s) selected for {count} browser(s).', { selected: selectedNodeIds.length, count })}
                </p>
              </>
            ) : <p className="text-[11.5px] text-ink-dim">{t('Uses your system proxy and VPN settings. Websites see the IP of the selected route.')}</p>}
          </div>

          {useNodes && <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
            <input
              type="checkbox"
              checked={ipDriftGuard}
              onChange={e => setIpDriftGuard(e.target.checked)}
              className="accent-signal"
            />
            <span>{t('Exit IP drift guard (block launch if exit IP or country changes)')}</span>
          </label>}
        </div>

        {/* Right Column: Kernel, OS Platform & Fingerprint Template */}
        <div className="space-y-3">
          <FingerprintStudio
            draft={draft}
            onChange={setDraft}
            mode="batch"
            defaultAdvancedOpen={false}
            onPreviewChange={setPreview}
          />
          {error && <p className="text-[12px] text-danger" role="alert">{error}</p>}
        </div>
      </form>
    </Modal>
  )
}
