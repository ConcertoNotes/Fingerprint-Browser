'use client'

import { useState } from 'react'
import { Cpu, LoaderCircle, Plus, Settings2, ShieldCheck, Sparkles, TriangleAlert } from 'lucide-react'

import {
  buildIsolationInputFromDraft,
  fingerprintDraftFromProfile,
  FingerprintStudio,
  type FingerprintDraft,
} from '@/components/fingerprint-studio'
import { useI18n } from '@/components/i18n-provider'
import { Modal } from '@/components/modal'
import { useToast } from '@/components/toast'
import {
  groupsAPI,
  isStaleWrite,
  profileFingerprintHash,
  profileKernelLabel,
  profileOsLabel,
  profilesAPI,
  type Group,
  type IsolationPreview,
  type Profile,
} from '@/lib/api'

interface Props {
  profile: Profile | null
  groups: Group[]
  isRunning?: boolean
  onClose: () => void
  onSaved: () => void | Promise<void>
  onGroupCreated?: (group: Group) => void
}

/** Full AdsPower-style profile editor: edit metadata, switch kernel & OS platform, and tune all fingerprint parameters. */
export function EditBrowserModal({ profile, groups, isRunning = false, onClose, onSaved, onGroupCreated }: Props) {
  if (!profile) return null
  return (
    <EditBrowserModalContent
      key={`${profile.id}-${profile.row_version}`}
      profile={profile}
      groups={groups}
      isRunning={isRunning}
      onClose={onClose}
      onSaved={onSaved}
      onGroupCreated={onGroupCreated}
    />
  )
}

function EditBrowserModalContent({
  profile,
  groups,
  isRunning,
  onClose,
  onSaved,
  onGroupCreated,
}: {
  profile: Profile
  groups: Group[]
  isRunning: boolean
  onClose: () => void
  onSaved: () => void | Promise<void>
  onGroupCreated?: (group: Group) => void
}) {
  const { t } = useI18n()
  const toast = useToast()

  const [activeTab, setActiveTab] = useState<'general' | 'fingerprint'>('fingerprint')
  const [name, setName] = useState(profile.name)
  const [group, setGroup] = useState(profile.group ?? '')
  const [tagsText, setTagsText] = useState((profile.tags ?? []).join(', '))
  const [notes, setNotes] = useState(profile.notes ?? '')
  const [ipDriftGuard, setIpDriftGuard] = useState(profile.ip_drift_guard ?? true)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')

  const [draft, setDraft] = useState<FingerprintDraft>(() => fingerprintDraftFromProfile(profile))
  const [preview, setPreview] = useState<IsolationPreview | null>(null)
  const [saving, setSaving] = useState(false)
  const [reoptimizing, setReoptimizing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fpHash = profileFingerprintHash(profile)
  const kernelLabel = profileKernelLabel(profile)
  const osLabel = profileOsLabel(profile)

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

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!name.trim() || saving) return
    setSaving(true)
    setError(null)
    try {
      const tags = tagsText
        .split(/[,，]/)
        .map(tag => tag.trim())
        .filter(Boolean)

      const isolation = buildIsolationInputFromDraft(draft, preview, { isEdit: true })
      await profilesAPI.updateProfile(profile.id, {
        name: name.trim(),
        group: group || null,
        tags,
        notes: notes.trim() || null,
        ip_drift_guard: ipDriftGuard,
        isolation,
        row_version: profile.row_version,
      })
      toast(
        'ok',
        t('Browser saved'),
        isRunning
          ? t('{name} updated. Restart the window to apply new kernel/fingerprint settings.', { name: name.trim() })
          : name.trim(),
      )
      await onSaved()
      onClose()
    } catch (err) {
      setError(
        isStaleWrite(err)
          ? t('This browser changed elsewhere. Close and reload before saving.')
          : t(err instanceof Error ? err.message : String(err)),
      )
    } finally {
      setSaving(false)
    }
  }

  async function handleReoptimize() {
    if (reoptimizing) return
    setReoptimizing(true)
    try {
      await profilesAPI.reoptimizeProfile(profile.id)
      toast('ok', t('Cloud isolation policy applied'), profile.name)
      await onSaved()
    } catch (err) {
      toast('error', t('Action failed'), t(err instanceof Error ? err.message : String(err)))
    } finally {
      setReoptimizing(false)
    }
  }

  return (
    <Modal
      open
      title={t('Edit {name}', { name: profile.name })}
      subtitle={[fpHash, kernelLabel, osLabel].filter(Boolean).join(' · ')}
      width={760}
      onClose={() => { if (!saving) onClose() }}
      footer={
        <>
          <button
            type="button"
            className="btn btn-default mr-auto"
            disabled={reoptimizing || saving}
            onClick={handleReoptimize}
          >
            {reoptimizing ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : <Sparkles size={12} className="text-signal" aria-hidden="true" />}
            {t('Re-optimize policy')}
          </button>
          <button type="button" className="btn btn-default" disabled={saving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button
            type="submit"
            form="edit-browser-form"
            className="btn btn-primary"
            disabled={saving || !name.trim()}
          >
            {saving && <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />}
            {t('Save changes')}
          </button>
        </>
      }
    >
      <form id="edit-browser-form" onSubmit={save} className="space-y-4">
        {isRunning && (
          <div className="flex items-center gap-2 rounded-xl border border-warn/30 bg-warn-shade/60 px-3 py-2 text-[12px] text-warn">
            <TriangleAlert size={14} className="shrink-0" aria-hidden="true" />
            <span>{t('This browser is currently running. Kernel, OS, and fingerprint changes take effect after restarting the window.')}</span>
          </div>
        )}

        {/* Section Switcher */}
        <div className="grid grid-cols-2 rounded-xl border border-line bg-sidebar p-1 text-[12px]">
          <button
            type="button"
            onClick={() => setActiveTab('fingerprint')}
            className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all ${
              activeTab === 'fingerprint' ? 'bg-surface text-ink shadow-xs ring-1 ring-line' : 'text-ink-dim hover:text-ink'
            }`}
          >
            <Cpu size={13} aria-hidden="true" />
            {t('Kernel, OS & fingerprint')}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('general')}
            className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition-all ${
              activeTab === 'general' ? 'bg-surface text-ink shadow-xs ring-1 ring-line' : 'text-ink-dim hover:text-ink'
            }`}
          >
            <Settings2 size={13} aria-hidden="true" />
            {t('General & organization')}
          </button>
        </div>

        {activeTab === 'fingerprint' ? (
          <FingerprintStudio
            draft={draft}
            onChange={setDraft}
            mode="edit"
            existingProfile={profile}
            defaultAdvancedOpen
            onPreviewChange={setPreview}
          />
        ) : (
          <div className="space-y-4">
            <div>
              <label className="field-label" htmlFor="edit-browser-name">{t('Browser name')}</label>
              <input
                id="edit-browser-name"
                className="field"
                value={name}
                maxLength={100}
                onChange={event => setName(event.target.value)}
                data-modal-autofocus
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="field-label mb-0" htmlFor="edit-browser-group">{t('Group')}</label>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-signal hover:underline"
                    onClick={() => setCreatingGroup(v => !v)}
                  >
                    <Plus size={11} aria-hidden="true" />
                    {t('New group')}
                  </button>
                </div>
                {creatingGroup ? (
                  <div className="flex gap-1.5">
                    <input
                      className="field h-[32px] py-0 text-[12px]"
                      value={newGroupName}
                      onChange={event => setNewGroupName(event.target.value)}
                      placeholder={t('Group name')}
                      maxLength={60}
                    />
                    <button type="button" className="btn btn-primary h-[32px] shrink-0 px-2.5 text-[11.5px]" onClick={createGroupInline} disabled={!newGroupName.trim()}>
                      {t('Create')}
                    </button>
                  </div>
                ) : (
                  <select
                    id="edit-browser-group"
                    className="field"
                    value={group}
                    onChange={event => setGroup(event.target.value)}
                  >
                    <option value="">{t('Ungrouped')}</option>
                    {groups.map(item => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label className="field-label" htmlFor="edit-browser-tags">{t('Tags')}</label>
                <input
                  id="edit-browser-tags"
                  className="field"
                  value={tagsText}
                  onChange={event => setTagsText(event.target.value)}
                  placeholder={t('Separate tags with commas')}
                />
              </div>
            </div>

            <div>
              <label className="field-label" htmlFor="edit-browser-notes">{t('Memo')}</label>
              <textarea
                id="edit-browser-notes"
                className="field min-h-[72px] resize-y"
                value={notes}
                onChange={event => setNotes(event.target.value)}
                placeholder={t('Account notes, purpose, or reminders…')}
              />
            </div>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-line bg-sidebar/70 px-3.5 py-2.5 text-[12.5px] text-ink">
              <input
                type="checkbox"
                checked={ipDriftGuard}
                onChange={event => setIpDriftGuard(event.target.checked)}
                className="accent-signal"
              />
              <span>{t('Exit IP drift guard (block launch if exit IP or country changes)')}</span>
            </label>

            <div className="rounded-xl border border-line bg-sidebar/60 p-3 text-[12px] text-ink-dim">
              <div className="flex items-center gap-2 font-medium text-ink">
                <ShieldCheck size={14} className="text-ok" aria-hidden="true" />
                <span>{t('Isolation storage partition')}</span>
              </div>
              <p className="mt-1 font-mono text-[11px] text-ink-faint">
                {`${profile.id} · ${profile.isolation_summary?.policy_version ?? 'builtin'}`}
              </p>
            </div>
          </div>
        )}

        {error && <p className="text-[12px] text-danger" role="alert">{error}</p>}
      </form>
    </Modal>
  )
}
