// Administration > Server settings: General, Voice and media, Text and
// files, Limits, after the Admin mock. The form shows the live ServerConfig
// until you edit it; Revert drops the edits, Apply (in the page's footer)
// sends what changed through the saveServerConfig seam. The draft lives in
// SettingsPage (useServerConfigDraft) so it survives switching sections.

import { useState } from 'react'
import type { ServerConfig } from '../../contracts/domain'
import { useApp } from '../../state/app'
import { Select } from '../../vista'
import { Group } from '../settingsLayout'
import { SAVE_UNAVAILABLE, saveServerConfig } from './saveServerConfig'
import {
  bandwidthOptions,
  formFromConfig,
  isServerConfigDirty,
  serverConfigChanges,
  validateServerConfig,
  type ServerConfigErrors,
  type ServerConfigForm,
} from './serverConfigForm'
import { useSaveServerConfig } from './useSaveServerConfig'
import './admin.css'

export interface ServerConfigDraft {
  config: ServerConfig | null
  /** What the form shows: your edits, else the live config. */
  form: ServerConfigForm | null
  set: (patch: Partial<ServerConfigForm>) => void
  dirty: boolean
  errors: ServerConfigErrors
  valid: boolean
  busy: boolean
  revert: () => void
  apply: () => void
}

export function useServerConfigDraft(): ServerConfigDraft {
  const config = useApp((s) => s.config)
  const [draft, setDraft] = useState<ServerConfigForm | null>(null)
  const [busy, save] = useSaveServerConfig()
  const form = draft ?? (config ? formFromConfig(config) : null)
  const dirty = !!(config && draft && isServerConfigDirty(config, draft))
  const errors = draft ? validateServerConfig(draft) : {}
  const valid = Object.keys(errors).length === 0
  return {
    config,
    form,
    set: (patch) => {
      if (form) setDraft({ ...form, ...patch })
    },
    dirty,
    errors,
    valid,
    busy,
    revert: () => setDraft(null),
    apply: () => {
      if (!config || !draft || !valid) return
      void save(serverConfigChanges(config, draft)).then((ok) => ok && setDraft(null))
    },
  }
}

/** The footer's Revert / Apply for this section. */
export function ServerSettingsActions({ d, touch }: { d: ServerConfigDraft; touch: boolean }) {
  const btn = `v-btn${touch ? ' v-btn--touch' : ''}`
  const canSave = saveServerConfig !== null
  return (
    <>
      {d.dirty && !canSave ? <span className="adm-saving">{SAVE_UNAVAILABLE}</span> : null}
      <button type="button" className={btn} disabled={!d.dirty || d.busy} onClick={d.revert}>
        Revert
      </button>
      <button type="button" className={`${btn}${d.dirty && d.valid && canSave ? ' v-btn--default' : ''}`} disabled={!d.dirty || !d.valid || d.busy || !canSave} onClick={d.apply}>
        Apply
      </button>
    </>
  )
}

export function AdminServerSettings({ d, touch }: { d: ServerConfigDraft; touch: boolean }) {
  const f = d.form
  if (!f) return <p className="set-text">The server has not sent its settings yet.</p>
  const e = d.errors
  const num = (id: string, key: keyof ServerConfigForm, unit: string, label?: string, width = 'adm-num') => (
    <>
      <input
        id={id}
        className={`v-field ${width}`}
        type="text"
        inputMode="decimal"
        value={f[key] as string}
        aria-label={label}
        aria-invalid={e[key] ? true : undefined}
        aria-describedby={e[key] ? `${id}-err` : undefined}
        onChange={(ev) => d.set({ [key]: ev.currentTarget.value })}
      />
      {unit ? <span className="adm-unit">{unit}</span> : null}
    </>
  )
  const err = (id: string, key: keyof ServerConfigForm) =>
    e[key] ? (
      <p className="adm-error" id={`${id}-err`} role="alert">
        {e[key]}
      </p>
    ) : null

  return (
    <>
      <Group title="General">
        <div className="adm-props adm-props--wide">
          <label className="adm-props__label" htmlFor="ss-name">
            Server name:
          </label>
          <div>
            <input
              id="ss-name"
              className="v-field adm-field"
              type="text"
              value={f.serverName}
              aria-invalid={e.serverName ? true : undefined}
              aria-describedby={e.serverName ? 'ss-name-err' : undefined}
              onChange={(ev) => d.set({ serverName: ev.currentTarget.value })}
            />
            {err('ss-name', 'serverName')}
          </div>
          <label className="adm-props__label" htmlFor="ss-max">
            Max users:
          </label>
          <div>
            <div className="adm-pair">{num('ss-max', 'maxUsers', 'people at once')}</div>
            {err('ss-max', 'maxUsers')}
          </div>
          <span />
          <label className="v-check v-check--top set-check">
            <input type="checkbox" checked={f.registeredOnly} onChange={(ev) => d.set({ registeredOnly: ev.currentTarget.checked })} />
            <span>
              <span className="set-check__label">Registered users only</span>
              <span className="set-check__hint">People without a registered key cannot connect.</span>
            </span>
          </label>
        </div>
      </Group>

      <Group title="Voice and media">
        <div className="adm-props adm-props--wide">
          <label className="adm-props__label" id="ss-bw-l" htmlFor="ss-bw">
            Max bandwidth per person:
          </label>
          <Select
            id="ss-bw"
            labelledBy="ss-bw-l"
            className="set-select set-select--short"
            touch={touch}
            value={String(f.maxBandwidth)}
            options={bandwidthOptions(f.maxBandwidth)}
            onChange={(v) => d.set({ maxBandwidth: Number(v) })}
          />
          <span />
          <label className="v-check set-check">
            <input type="checkbox" checked={f.allowRecording} onChange={(ev) => d.set({ allowRecording: ev.currentTarget.checked })} />
            Allow recording (people see a REC badge)
          </label>
          <span />
          <label className="v-check set-check">
            <input type="checkbox" checked={f.screenShareEnabled} onChange={(ev) => d.set({ screenShareEnabled: ev.currentTarget.checked })} />
            Allow screen sharing
          </label>
        </div>
      </Group>

      <Group title="Text and files">
        <div className="adm-props adm-props--wide">
          <label className="adm-props__label" htmlFor="ss-tl">
            Text message length:
          </label>
          <div>
            <div className="adm-pair">{num('ss-tl', 'textMessageLength', 'characters')}</div>
            {err('ss-tl', 'textMessageLength')}
          </div>
          <label className="adm-props__label" htmlFor="ss-att">
            Max attachment size:
          </label>
          <div>
            <div className="adm-pair">{num('ss-att', 'maxAttachmentMb', 'MB (0 turns attachments off)')}</div>
            {err('ss-att', 'maxAttachmentMb')}
          </div>
          <label className="adm-props__label" htmlFor="ss-av">
            Max avatar size:
          </label>
          <div>
            <div className="adm-pair">{num('ss-av', 'maxAvatarKb', 'KB')}</div>
            {err('ss-av', 'maxAvatarKb')}
          </div>
        </div>
      </Group>

      <Group title="Limits">
        <div className="adm-props adm-props--wide">
          <label className="adm-props__label" htmlFor="ss-rate">
            Message rate limit:
          </label>
          <div>
            <div className="adm-pair">
              {num('ss-rate', 'messageLimit', 'messages per second, with bursts of')}
              {num('ss-burst', 'messageBurst', '', 'Burst size')}
            </div>
            {err('ss-rate', 'messageLimit')}
            {err('ss-burst', 'messageBurst')}
          </div>
          <label className="adm-props__label" htmlFor="ss-nest">
            Channel nesting limit:
          </label>
          <div>
            <div className="adm-pair">{num('ss-nest', 'channelNestingLimit', 'levels below Root')}</div>
            {err('ss-nest', 'channelNestingLimit')}
          </div>
        </div>
      </Group>
      {saveServerConfig === null ? (
        <p className="adm-note" role="note">
          {SAVE_UNAVAILABLE} You can still edit and check the values; Apply turns on once the server can take them.
        </p>
      ) : null}
    </>
  )
}
