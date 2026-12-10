// Administration > Server settings: General, Voice and media, Text and
// files, Limits, after the Admin mock. The form shows the live ServerConfig
// until you edit it; Revert drops the edits, Apply (in the page's footer)
// sends what changed with ServerConfigSet (saveServerConfig.ts); a value the
// server refuses shows under its field. The draft lives in
// SettingsPage (useServerConfigDraft) so it survives switching sections.

import { useEffect, useRef, useState } from 'react'
import type { ServerConfig } from '../../contracts/domain'
import { useApp } from '../../state/app'
import { Select } from '../../vista'
import { Group } from '../settingsLayout'
import { toast } from '../Toast'
import {
  bandwidthOptions,
  formFieldOf,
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
  const [serverErrors, setServerErrors] = useState<ServerConfigErrors>({})
  // After a successful Apply: the config the change was sent against, until the broadcast replaces it.
  const [awaiting, setAwaiting] = useState<ServerConfig | null>(null)
  const latest = useRef(config)
  latest.current = config
  const [busy, save] = useSaveServerConfig()
  const form = draft ?? (config ? formFromConfig(config) : null)
  const dirty = !!(config && draft && isServerConfigDirty(config, draft))
  const own = draft ? validateServerConfig(draft) : {}
  const valid = Object.keys(own).length === 0

  // The form's baseline follows the live config: once the broadcast lands
  // (or a moment passes without one), the edits are the config and go.
  useEffect(() => {
    if (!awaiting) return
    const done = () => {
      setDraft(null)
      setAwaiting(null)
    }
    if (config !== awaiting) return done()
    const t = setTimeout(done, 3000)
    return () => clearTimeout(t)
  }, [config, awaiting])

  return {
    config,
    form,
    set: (patch) => {
      if (!form) return
      setDraft({ ...form, ...patch })
      setServerErrors((e) => {
        const next = { ...e }
        for (const k of Object.keys(patch) as (keyof ServerConfigForm)[]) delete next[k]
        return next
      })
    },
    dirty,
    errors: { ...own, ...serverErrors },
    valid,
    busy,
    revert: () => {
      setDraft(null)
      setServerErrors({})
    },
    apply: () => {
      if (!config || !draft || !valid) return
      const sentAgainst = config
      void save(serverConfigChanges(config, draft)).then((r) => {
        if (r.ok) {
          setServerErrors({})
          if (latest.current !== sentAgainst) setDraft(null)
          else setAwaiting(sentAgainst)
          return
        }
        const key = r.field ? formFieldOf(r.field) : null
        if (key && r.message) setServerErrors({ [key]: r.message })
        else if (r.message) toast(r.message, { kind: 'error' })
      })
    },
  }
}

/** The footer's Revert / Apply for this section. */
export function ServerSettingsActions({ d, touch }: { d: ServerConfigDraft; touch: boolean }) {
  const btn = `v-btn${touch ? ' v-btn--touch' : ''}`
  return (
    <>
      <button type="button" className={btn} disabled={!d.dirty || d.busy} onClick={d.revert}>
        Revert
      </button>
      <button type="button" className={`${btn}${d.dirty && d.valid ? ' v-btn--default' : ''}`} disabled={!d.dirty || !d.valid || d.busy} onClick={d.apply}>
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
        value={(f[key] as string | null) ?? ''}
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
              className="v-field adm-field adm-field--name"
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
          <span />
          <label className="v-check set-check">
            <input type="checkbox" checked={f.cameraEnabled} onChange={(ev) => d.set({ cameraEnabled: ev.currentTarget.checked })} />
            Allow cameras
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
          {f.maxRegisteredUsers !== null && (
            <>
              <label className="adm-props__label" htmlFor="ss-reg">
                Registered accounts:
              </label>
              <div>
                <div className="adm-pair">{num('ss-reg', 'maxRegisteredUsers', 'at most (0 = no limit)')}</div>
                {err('ss-reg', 'maxRegisteredUsers')}
              </div>
            </>
          )}
        </div>
      </Group>
    </>
  )
}
