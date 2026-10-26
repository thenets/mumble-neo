// Vista lab (dev only, /vista-lab.html): every primitive of web/src/vista in
// the dark theme (a conversation-style window and a phone) and the light one
// (a settings-style window and a dialog), and the photo viewer's controls in
// both, on the wallpaper. "Swap themes" (or ?swap) turns each window into the
// other theme, so every primitive shows in both. Driven by the
// Playwright check in lab/check.mjs (`make vista-lab`), which also saves
// screenshots to compare with the design mocks.

import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import './lab.css'
import { BusyRing, DockItem, GlassWindow, LiveBadge, Menu, SegmentedDock, Select, Wallpaper, type MenuEntry } from '..'
import { Caret, WmpDefs, WmpLobeGlyph, WmpPlayGlyph } from '../icons'

/* ── Icons (stroke, 16px) ─────────────────────────────────────────────── */

const Ico = ({ d, size = 16, stroke = 'currentColor', fill = 'none' }: { d: string; size?: number; stroke?: string; fill?: string }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill={fill} stroke={stroke} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
)
const SCREEN = 'M1.5 2.5h13v9h-13zM5.5 14h5M8 11.5V14'
const MIC = 'M8 2a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0V4a2 2 0 0 0-2-2zM4 7.5a4 4 0 0 0 8 0M8 11.5V14M5.5 14h5'
const PHONES = 'M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11M2 10h3v4H2zM11 10h3v4h-3z'
const BARS = 'M1.5 8h1.5M4.5 5v6M7 3v10M9.5 5.5v5M12 7v2'
const POWER = 'M8 2v6M4.5 4.5a5 5 0 1 0 7 0'
const GEAR = 'M8 5.8a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4'
const BUBBLE = 'M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z'
const MENU3 = 'M2.5 4h11M2.5 8h11M2.5 12h11'
const PEOPLE = 'M6 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM1.5 13.5c.4-2.5 2.2-3.8 4.5-3.8s4.1 1.3 4.5 3.8M11 3.5a2.3 2.3 0 0 1 0 4.4M12.5 9.9c1.2.5 1.9 1.7 2 3.6'
const SEARCH = 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5l3.5 3.5'
const SPEAKER = 'M2.5 6h2.5l3-2.5v9L5 10H2.5zM10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6 6 0 0 1 0 9'

const PEOPLE_LIST = [
  { name: 'mira', initials: 'MI', color: 'linear-gradient(135deg,#e08a4a,#b4521c)', sharing: true },
  { name: 'jonas', initials: 'JO', color: 'linear-gradient(135deg,#7a6fd0,#4a3e9e)' },
  { name: 'tavi', initials: 'TA', color: 'linear-gradient(135deg,#4fb09a,#1e7a66)', muted: true },
  { name: 'alex (you)', initials: 'AL', color: 'linear-gradient(135deg,#5aa0e0,#23609e)' },
]

const DEVICES = [
  { value: 'default', label: 'Default — Headset Microphone (USB)' },
  { value: 'usb', label: 'Headset Microphone (USB Audio)' },
  { value: 'array', label: 'Microphone Array (Realtek)' },
  { value: 'line', label: 'Line In (Realtek)', disabled: true },
  { value: 'cam', label: 'Webcam Microphone (C920)' },
]
const NOISE = [
  { value: 'rnnoise', label: 'RNNoise', hint: 'recommended' },
  { value: 'deepfilter', label: 'DeepFilter' },
  { value: 'browser', label: 'Browser' },
  { value: 'off', label: 'Off' },
]

/* ── Dark: a conversation window ─────────────────────────────────────── */

type Theme = 'light' | 'dark'
const other = (t: Theme): Theme => (t === 'dark' ? 'light' : 'dark')

function DarkWindow({ speaking, theme }: { speaking: boolean; theme: Theme }) {
  const [sel, setSel] = useState('squad')
  const [muted, setMuted] = useState(false)
  const [deaf, setDeaf] = useState(false)
  const [aeIn, setAeIn] = useState(true)
  const [aeOut, setAeOut] = useState(false)
  const [device, setDevice] = useState('default')
  const [log, setLog] = useState('')
  const tree = [
    { id: 'root', label: 'Mumble Neo', depth: 0 },
    { id: 'lobby', label: 'Lobby', depth: 1, count: 3 },
    { id: 'gaming', label: 'Gaming', depth: 1 },
    { id: 'squad', label: 'Squad A', depth: 2, count: 4 },
    { id: 'music', label: 'Music', depth: 1, count: 2 },
  ]
  const serverMenu: MenuEntry[] = [
    { label: 'Server information', onSelect: () => setLog('Server information') },
    { label: 'Registered users', onSelect: () => setLog('Registered users') },
    { label: 'Ban list', disabled: true, onSelect: () => setLog('Ban list') },
    { kind: 'separator' },
    { label: 'Disconnect', onSelect: () => setLog('Disconnect') },
  ]
  const aeMenu: MenuEntry[] = [
    { kind: 'note', label: 'Applies to this browser only' },
    { kind: 'checkbox', label: 'Input', hint: 'your microphone', checked: aeIn, onChange: setAeIn },
    { kind: 'checkbox', label: 'Output', hint: 'what you hear', checked: aeOut, onChange: setAeOut },
  ]
  const youSpeaking = speaking && !muted && !deaf
  return (
    <GlassWindow
      title="Mumble Neo — Squad A"
      client={theme}
      className="lab-win lab-win--dark"
      data-lab="dark-window"
      toolbar={
        <>
          <div className="v-address">
            <Ico d="M2.5 2.5h11v4.5h-11zM2.5 9h11v4.5h-11z" stroke="var(--v-address-icon)" />
            <span>Mumble Neo</span>
            <Caret />
            <span>Gaming</span>
            <Caret />
            <span>Squad A</span>
          </div>
          <label className="v-field v-field--box lab-search">
            <span className="v-sr-only">Search chat</span>
            <input type="search" placeholder="Search chat" />
            <Ico d={SEARCH} stroke="var(--v-address-icon)" size={14} />
          </label>
        </>
      }
    >
      <nav className="v-cmdbar" aria-label="Commands">
        <Menu
          label="Server"
          items={serverMenu}
          trigger={(p) => (
            <button className="v-cmd" type="button" data-lab="server-menu" {...p}>
              Server
              <Caret />
            </button>
          )}
        />
        <button className="v-cmd" type="button">
          <Ico d={SCREEN} />
          Share screen
        </button>
        <button className="v-cmd" type="button" aria-pressed="true">
          <Ico d={BUBBLE} />
          Whisper
        </button>
        <button className="v-cmd" type="button">
          <Ico d={GEAR} />
          Settings
        </button>
        <span className="v-cmdbar__spacer" />
        <button className="v-cmd" type="button" aria-label="Help">
          <Ico d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1v.4M8 11.4h.01" />
        </button>
      </nav>
      <div className="lab-split">
        <aside className="lab-pane" aria-label="Channels">
          <div className="lab-pane-title">Channels</div>
          {tree.map((c) => (
            <button
              key={c.id}
              type="button"
              className="v-row lab-tree-row"
              style={{ paddingLeft: 4 + c.depth * 16 }}
              aria-current={sel === c.id ? 'true' : undefined}
              onClick={() => setSel(c.id)}
            >
              <Ico d={SPEAKER} stroke="#7fb8f0" />
              <span className="lab-grow">{c.label}</span>
              {c.count ? <span className="lab-faint">{c.count}</span> : null}
            </button>
          ))}
          <span className="lab-grow" />
          <div className="lab-conn">
            <span className="v-orb v-orb--on" aria-hidden="true" />
            Connected · WebTransport · 18 ms
          </div>
        </aside>
        <main className="lab-main">
          <h2 className="v-group-head">Speaking, LIVE and status</h2>
          <div className="lab-people">
            {PEOPLE_LIST.map((u, i) => {
              const talking = i === 0 ? speaking : i === 3 ? youSpeaking : false
              return (
                <div key={u.name} className="lab-person">
                  <div className={`v-tile v-speak${talking ? ' is-speaking' : ''}`} style={{ background: u.color }}>
                    {u.initials}
                    {u.sharing ? <LiveBadge variant="corner" /> : null}
                  </div>
                  <div>
                    <div className="lab-name">
                      {u.name} {u.sharing ? <LiveBadge /> : null}
                    </div>
                    <div className="lab-status">
                      <span className={`v-orb v-orb--voice${talking ? ' is-speaking' : ''}`} aria-hidden="true" />
                      {u.muted ? 'Muted' : talking ? 'Speaking' : 'Voice activity'}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          <h2 className="v-group-head">Buttons</h2>
          <div className="lab-row">
            <button className="v-btn v-btn--default" type="button">
              Watch
            </button>
            <button className="v-btn" type="button">
              Cancel
            </button>
            <button className="v-btn is-on" type="button">
              On
            </button>
            <button className="v-btn" type="button" disabled>
              Disabled
            </button>
            <button className="v-btn v-btn--blue" type="button">
              Send
            </button>
            <button className="v-btn v-btn--icon" type="button" aria-label="Attach a file">
              <Ico d="M11.5 7l-4.2 4.2a2.5 2.5 0 0 1-3.5-3.5l4.6-4.6a1.7 1.7 0 0 1 2.4 2.4l-4.5 4.5a.8.8 0 0 1-1.2-1.2L9 4.8" stroke="#b8c7d6" />
            </button>
            <SegmentedDock label="Quick actions" compact>
              <DockItem tone="amber" label="Join voice" icon={<Ico d={PHONES} size={18} />} />
              <DockItem label="Channels" icon={<Ico d={SPEAKER} size={17} />} />
              <DockItem label="Settings" icon={<Ico d={GEAR} size={17} />} />
              <DockItem narrow label="More options" icon={<Ico d="M3 2l5 6-5 6" size={10} />} />
            </SegmentedDock>
          </div>
          <h2 className="v-group-head">Fields and dropdown</h2>
          <div className="lab-form">
            <label htmlFor="d-name">Display name:</label>
            <input id="d-name" className="v-field" defaultValue="alex" />
            <label id="d-dev-label" htmlFor="d-dev">
              Input device:
            </label>
            <Select id="d-dev" labelledBy="d-dev-label" value={device} options={DEVICES} onChange={setDevice} className="lab-wide" />
            <label htmlFor="d-msg">Message:</label>
            <label className="v-field v-field--box">
              <input id="d-msg" placeholder="Message Squad A" />
            </label>
          </div>
          <h2 className="v-group-head">Progress and busy</h2>
          <div className="lab-form">
            <span>Normal</span>
            <div className="v-progress" role="progressbar" aria-label="Normal" aria-valuenow={64}>
              <div className="v-progress__fill" style={{ width: '64%' }} />
            </div>
            <span>Working</span>
            <div className="v-progress v-progress--indeterminate" role="progressbar" aria-label="Working">
              <div className="v-progress__fill" />
            </div>
            <span>Busy</span>
            <span className="lab-row">
              <BusyRing />
              Connecting to voice.example.org…
            </span>
          </div>
          <p className="lab-faint" aria-live="polite" data-lab="log">
            {log}
          </p>
        </main>
      </div>
      <footer className="lab-footer" aria-label="Your voice">
        <div className={`v-tile v-speak lab-you${youSpeaking ? ' is-speaking' : ''}`}>AL</div>
        <div className="lab-grow">
          <div className="lab-you-name">alex</div>
          <div className="lab-status">{deaf ? 'Deafened' : muted ? 'Muted' : 'Voice activity · Squad A'}</div>
        </div>
        <button className="v-btn v-btn--icon lab-30" type="button" aria-pressed={muted} aria-label={muted ? 'Unmute' : 'Mute'} onClick={() => setMuted(!muted)}>
          <Ico d={MIC} stroke="#b8c7d6" />
        </button>
        <button className="v-btn v-btn--icon lab-30" type="button" aria-pressed={deaf} aria-label={deaf ? 'Undeafen' : 'Deafen'} onClick={() => setDeaf(!deaf)}>
          <Ico d={PHONES} stroke="#b8c7d6" />
        </button>
        <Menu
          label="Auto-enhance"
          placement="up"
          items={aeMenu}
          className="lab-menu-wide"
          trigger={(p) => (
            <button className="v-btn lab-h30" type="button" data-lab="ae-menu" {...p}>
              <Ico d={BARS} stroke="#b8c7d6" />
              Auto-enhance
              <Caret />
            </button>
          )}
        />
        <button className="v-btn lab-h30" type="button">
          <Ico d={SCREEN} stroke="#b8c7d6" />
          Share screen
        </button>
        <button className="v-btn lab-h30" type="button">
          <Ico d={POWER} stroke="#c42b1c" />
          Disconnect
        </button>
      </footer>
    </GlassWindow>
  )
}

/* ── Light: a settings window ────────────────────────────────────────── */

function LightWindow({ theme }: { theme: Theme }) {
  const [tab, setTab] = useState(0)
  const [noise, setNoise] = useState('rnnoise')
  const [device, setDevice] = useState('usb')
  const [aeIn, setAeIn] = useState(false)
  const [more, setMore] = useState(false)
  const [gain, setGain] = useState(4)
  const [view, setView] = useState('details')
  const viewMenu: MenuEntry[] = [
    { kind: 'radio', label: 'Details', checked: view === 'details', onSelect: () => setView('details') },
    { kind: 'radio', label: 'Tiles', checked: view === 'tiles', onSelect: () => setView('tiles') },
    { kind: 'separator' },
    { label: 'Refresh', hint: 'F5', onSelect: () => undefined },
  ]
  return (
    <GlassWindow
      title="Mumble Neo — Settings"
      client={theme}
      className="lab-win lab-win--light"
      data-lab="light-window"
      toolbar={
        <div className="v-address v-address--light">
          <Ico d={GEAR} stroke="#2a5f8f" />
          <span>Settings</span>
          <Caret />
          <span>Voice</span>
        </div>
      }
    >
      <div className="lab-light">
        <h1 className="v-instruction">Choose how voice is sent and heard</h1>
        <p className="lab-secondary">Changes apply right away and are saved to this browser.</p>
        <div className="v-tabs" role="tablist" aria-label="Lab tabs">
          {['General', 'Members', 'Access'].map((t, i) => (
            <button key={t} type="button" role="tab" className="v-tab" aria-selected={tab === i} onClick={() => setTab(i)}>
              {t}
            </button>
          ))}
        </div>
        <div className="v-tabpanel lab-tabpanel" role="tabpanel">
          <h2 className="v-group-head">Input</h2>
          <div className="lab-form">
            <label id="l-dev-label" htmlFor="l-dev">
              Input device:
            </label>
            <Select id="l-dev" labelledBy="l-dev-label" value={device} options={DEVICES} onChange={setDevice} className="lab-wide" />
            <span>Mic level:</span>
            <div className="v-progress v-progress--static" role="img" aria-label="Microphone level">
              <div className="v-progress__fill" style={{ width: '54%' }} />
            </div>
          </div>
          <label className="v-check v-check--top lab-indent">
            <input type="checkbox" checked={aeIn} onChange={(e) => setAeIn(e.currentTarget.checked)} />
            <span>
              Auto-enhance input
              <span className="lab-note">Mumble Neo sets gain, noise suppression and echo cancellation for you.</span>
            </span>
          </label>
          {!aeIn ? (
            <div className="lab-adv v-reveal lab-indent">
              <div className="lab-adv-title">Advanced input settings</div>
              <div className="lab-form">
                <label htmlFor="l-gain">Input gain:</label>
                <div>
                  <input id="l-gain" className="v-range" type="range" min={-20} max={20} value={gain} onChange={(e) => setGain(Number(e.currentTarget.value))} />
                  <div className="v-ticks" aria-hidden="true" />
                </div>
                <label id="l-ns-label" htmlFor="l-ns">
                  Noise suppression:
                </label>
                <Select id="l-ns" labelledBy="l-ns-label" value={noise} options={NOISE} onChange={setNoise} className="lab-narrow" />
                <span />
                <label className="v-check">
                  <input type="checkbox" defaultChecked />
                  Echo cancellation
                </label>
                <span />
                <label className="v-check">
                  <input type="radio" name="lab-r" defaultChecked />
                  Voice activity
                </label>
              </div>
            </div>
          ) : null}
          <h2 className="v-group-head">Buttons and fields</h2>
          <div className="lab-row">
            <button className="v-btn v-btn--default" type="button">
              OK
            </button>
            <button className="v-btn" type="button">
              Cancel
            </button>
            <button className="v-btn" type="button" disabled>
              Apply
            </button>
            <button className="v-btn is-on" type="button">
              Pressed
            </button>
            <Menu
              label="View"
              items={viewMenu}
              trigger={(p) => (
                <button className="v-btn" type="button" data-lab="view-menu" {...p}>
                  View
                  <Caret />
                </button>
              )}
            />
            <input className="v-field" aria-label="Channel name" defaultValue="Squad A" />
          </div>
          <h2 className="v-group-head">Progress</h2>
          <div className="lab-form">
            <span>Normal</span>
            <div className="v-progress" role="progressbar" aria-label="Normal" aria-valuenow={64}>
              <div className="v-progress__fill" style={{ width: '64%' }} />
            </div>
            <span>Working</span>
            <div className="v-progress v-progress--indeterminate" role="progressbar" aria-label="Working">
              <div className="v-progress__fill" />
            </div>
            <span>Paused</span>
            <div className="v-progress v-progress--paused" role="progressbar" aria-label="Paused" aria-valuenow={41}>
              <div className="v-progress__fill" style={{ width: '41%' }} />
            </div>
            <span>Error</span>
            <div className="v-progress v-progress--error" role="progressbar" aria-label="Error" aria-valuenow={78}>
              <div className="v-progress__fill" style={{ width: '78%' }} />
            </div>
            <span>Busy</span>
            <span className="lab-row">
              <BusyRing label="Connecting" />
              Connecting to voice.example.org…
            </span>
          </div>
          <h2 className="v-group-head">Rows, links, expando</h2>
          <div className="lab-list">
            <div className="v-row lab-tree-row">Lobby</div>
            <div className="v-row lab-tree-row is-selected">Squad A</div>
            <div className="v-row lab-tree-row">Music</div>
          </div>
          <button type="button" className="v-cmdlink">
            <Ico d="M3 8h10M9.5 4.5L13 8l-3.5 3.5" stroke="#2e8b1e" size={18} />
            <span>
              <span className="v-cmdlink__title">Move everyone here</span>
              <span className="v-cmdlink__note">Pulls the whole Lobby into Squad A.</span>
            </span>
          </button>
          <button type="button" className="v-expando" aria-expanded={more} onClick={() => setMore(!more)} data-lab="expando">
            <span className="v-chev" aria-hidden="true" />
            {more ? 'Hide encryption details' : 'Encryption details'}
          </button>
          {more ? (
            <div className="lab-adv v-reveal">
              Key type: ECDSA P-256 · <a href="#lab">Copy fingerprint</a>
            </div>
          ) : null}
          <fieldset className="v-gbox">
            <legend>Group box</legend>
            <label className="v-check">
              <input type="checkbox" defaultChecked />
              Allow whispers
            </label>
          </fieldset>
        </div>
      </div>
      <div className="lab-cmdarea">
        <span className="lab-secondary">These settings live in this browser only.</span>
        <span className="lab-grow" />
        <button className="v-btn v-btn--default" type="button">
          Done
        </button>
      </div>
    </GlassWindow>
  )
}

/* ── Light: a small dialog ───────────────────────────────────────────── */

function LightDialog({ theme }: { theme: Theme }) {
  const [closed, setClosed] = useState(0)
  return (
    <GlassWindow
      title="Connect to Mumble Neo"
      client={theme}
      captions={['close']}
      onClose={() => setClosed((n) => n + 1)}
      className="lab-win lab-dialog"
      role="dialog"
      data-lab="dialog"
    >
      <div className="lab-light">
        <h1 className="v-instruction">Pick a name and talk</h1>
        <div className="lab-form">
          <label htmlFor="j-name">Display name:</label>
          <input id="j-name" className="v-field" defaultValue="alex" />
          <label htmlFor="j-srv">Server address:</label>
          <input id="j-srv" className="v-field" defaultValue="voice.example.org" />
        </div>
        <p className="lab-secondary" data-lab="closed">
          Close pressed {closed} times
        </p>
      </div>
      <div className="lab-cmdarea">
        <span className="lab-grow" />
        <button className="v-btn v-btn--default" type="button">
          Connect
        </button>
        <button className="v-btn" type="button">
          Cancel
        </button>
      </div>
    </GlassWindow>
  )
}

/* ── Dark: the phone layout ──────────────────────────────────────────── */

function Phone({ speaking, theme }: { speaking: boolean; theme: Theme }) {
  const [muted, setMuted] = useState(false)
  const [deaf, setDeaf] = useState(false)
  const [panel, setPanel] = useState<'none' | 'left' | 'right' | 'sheet'>('none')
  const [device, setDevice] = useState('default')
  return (
    <div className={`lab-phone v-${theme} v-touch`} data-lab="phone">
      <header className="lab-phone-head">
        <button className="v-orbbtn" type="button" aria-label="Channels" aria-expanded={panel === 'left'} onClick={() => setPanel('left')}>
          <Ico d={MENU3} size={20} />
        </button>
        <div className="lab-grow lab-phone-title">
          Squad A<span>Gaming · 4 in channel</span>
        </div>
        <button className="v-orbbtn" type="button" aria-label="People in this channel" aria-expanded={panel === 'right'} onClick={() => setPanel('right')}>
          <Ico d={PEOPLE} size={20} />
        </button>
      </header>
      <section className="lab-phone-strip" aria-label="In voice">
        {PEOPLE_LIST.map((u, i) => (
          <div key={u.name} className={`v-tile v-speak lab-big-tile${i === 0 && speaking ? ' is-speaking' : ''}`} style={{ background: u.color }}>
            {u.initials}
            {u.sharing ? <LiveBadge variant="corner" large /> : null}
          </div>
        ))}
      </section>
      <div className="lab-phone-body">
        <h2 className="v-group-head">Today</h2>
        <Select aria-label="Input device" touch value={device} options={DEVICES} onChange={setDevice} className="lab-full" theme={theme} />
        <div className="lab-row">
          <input className="v-field v-field--touch lab-grow" placeholder="Message Squad A" aria-label="Message Squad A" />
          <button className="v-btn v-btn--touch v-btn--blue v-btn--icon" type="button" aria-label="Send">
            <Ico d="M2 8l12-5.5-4 11-2.5-4.5z" fill="#fff" stroke="#fff" size={18} />
          </button>
        </div>
        <button className="v-btn v-btn--touch" type="button" onClick={() => setPanel('sheet')}>
          Open sheet
        </button>
      </div>
      <nav className="lab-phone-dock" aria-label="Voice controls">
        <SegmentedDock label="Voice controls">
          <DockItem label={muted ? 'Unmute' : 'Mute'} pressed={muted} onClick={() => setMuted(!muted)} icon={<Ico d={MIC} size={20} />} />
          <DockItem label={deaf ? 'Undeafen' : 'Deafen'} pressed={deaf} onClick={() => setDeaf(!deaf)} icon={<Ico d={PHONES} size={20} />} />
          <DockItem label="Enhance" aria-haspopup="dialog" onClick={() => setPanel('sheet')} icon={<Ico d={BARS} size={20} />} />
          <DockItem label="Share" icon={<Ico d={SCREEN} size={20} />} />
          <DockItem label="Leave" tone="amber" icon={<Ico d={POWER} size={20} />} />
        </SegmentedDock>
      </nav>
      {panel !== 'none' ? <button className="v-scrim" type="button" aria-label="Close panel" onClick={() => setPanel('none')} /> : null}
      <Drawer side="left" open={panel === 'left'} title="Channels">
        {['Lobby', 'Gaming', 'Squad A', 'Music'].map((c) => (
          <button key={c} type="button" className="v-row lab-srow" aria-current={c === 'Squad A' ? 'true' : undefined}>
            {c}
          </button>
        ))}
      </Drawer>
      <Drawer side="right" open={panel === 'right'} title="In this channel">
        {PEOPLE_LIST.map((u) => (
          <div key={u.name} className="lab-srow">
            {u.name}
          </div>
        ))}
      </Drawer>
      <div className={`v-sheet${panel === 'sheet' ? ' is-open' : ''}`} role="dialog" aria-label="Auto-enhance">
        <div className="v-sheet__grip" aria-hidden="true" />
        <div className="lab-sheet-body">
          <h2 className="v-group-head">Auto-enhance</h2>
          <label className="v-check">
            <input type="checkbox" defaultChecked />
            Input
          </label>
          <label className="v-check">
            <input type="checkbox" />
            Output
          </label>
        </div>
      </div>
    </div>
  )
}

function Drawer({ side, open, title, children }: { side: 'left' | 'right'; open: boolean; title: string; children: ReactNode }) {
  return (
    <aside className={`v-drawer v-drawer--${side}${open ? ' is-open' : ''}`} aria-label={title}>
      <h2 className="v-group-head lab-drawer-head">{title}</h2>
      {children}
    </aside>
  )
}

/* ── Light and dark: the photo viewer's strip and control bar ───────────── */

const ROUND: [string, string][] = [
  ['Previous', 'M9.5 3.5L5 8l4.5 4.5'],
  ['Next', 'M6.5 3.5L11 8l-4.5 4.5'],
  ['Rotate clockwise', 'M12.5 6A5 5 0 1 0 13 9.5M12.8 2.8V6H9.6'],
]

function ViewerControls() {
  const [zoom, setZoom] = useState(100)
  const [playing, setPlaying] = useState(false)
  return (
    <section className="lab-viewer" data-lab="viewer-controls" aria-label="Viewer controls">
      {(['light', 'dark'] as const).map((t) => (
        <div key={t} className={`v-${t} lab-viewer__pane`}>
          <div className="v-cmdbar v-cmdbar--blue" role="toolbar" aria-label={`Photo commands (${t})`}>
            <button className="v-cmd" type="button">
              File
              <Caret />
            </button>
            <button className="v-cmd" type="button" aria-pressed="true">
              Info
            </button>
            <span className="v-cmdbar__spacer" />
            <span className="v-cmdbar__text">1 of 3 pictures</span>
          </div>
          <div className="lab-viewer__stage">
            <div className="v-popup lab-viewer__pop">
              <span>{zoom}%</span>
              <input
                className="v-range v-range--vertical"
                type="range"
                min={10}
                max={800}
                step={5}
                value={zoom}
                aria-label={`Display size (${t})`}
                onChange={(e) => setZoom(Number(e.currentTarget.value))}
              />
            </div>
          </div>
          <div className="v-ctlbar" role="toolbar" aria-label={`Viewer controls (${t})`}>
            <button className="v-roundbtn" type="button" aria-label="Change the display size" aria-expanded="true" data-lab="roundbtn">
              <Ico d={SEARCH} stroke="currentColor" size={18} />
            </button>
            <span className="v-ctlbar__sep" aria-hidden="true" />
            <button className="v-roundbtn" type="button" aria-label="Previous" disabled>
              <Ico d={ROUND[0]![1]} stroke="currentColor" size={18} />
            </button>
            <button className="v-playorb" type="button" aria-label="Play" aria-pressed={playing} data-lab="playorb" onClick={() => setPlaying(!playing)}>
              <Ico d={playing ? 'M5 3.5v9M11 3.5v9' : 'M5.5 3.2v9.6L13 8z'} stroke="#fff" fill={playing ? 'none' : '#fff'} size={20} />
            </button>
            {ROUND.slice(1).map(([label, d]) => (
              <button key={label} className="v-roundbtn" type="button" aria-label={label}>
                <Ico d={d} stroke="currentColor" size={18} />
              </button>
            ))}
          </div>
        </div>
      ))}
      {(['dark', 'light'] as const).map((t) => (
      <div key={t} className={`v-${t} lab-viewer__wmp`}>
        <div className="v-wmpbar" role="toolbar" aria-label={`Media transport (${t})`} data-lab={t === 'dark' ? 'wmpbar' : 'wmpbar-light'}>
          {t === 'dark' ? <WmpDefs /> : null}
          <div className="v-wmpbar__rig">
            <span className="v-wmpbar__pill" aria-hidden="true" />
            <button className="v-wmpglyph lab-wmp__a" type="button" aria-label="Zoom">
              <svg viewBox="0 0 56 52" aria-hidden="true">
                <circle className="s" cx="24.5" cy="23" r="9.5" strokeWidth="6" />
                <path className="s" d="M31.5 30l7.5 7.5" strokeWidth="7" strokeLinecap="round" />
              </svg>
            </button>
            <span className="v-wmpbar__sep lab-wmp__sep" aria-hidden="true" />
            <div className="v-wmptrans lab-wmp__trans" role="group" aria-label="Navigation">
              <span className="v-wmptrans__caps" aria-hidden="true" />
              <button className="v-wmplobe v-wmplobe--prev" type="button" aria-label="Previous">
                <WmpLobeGlyph dir="prev" />
              </button>
              <button className="v-wmporb" type="button" aria-label="Play" aria-pressed={playing} onClick={() => setPlaying(!playing)}>
                <span className="v-wmporb__ball" aria-hidden="true" />
                <WmpPlayGlyph playing={playing} />
              </button>
              <button className="v-wmplobe v-wmplobe--next" type="button" aria-label="Next" disabled>
                <WmpLobeGlyph dir="next" />
              </button>
            </div>
          </div>
        </div>
      </div>
      ))}
    </section>
  )
}

/* ── The page ────────────────────────────────────────────────────────── */

function Lab() {
  const [speaking, setSpeaking] = useState(true)
  const [cycle, setCycle] = useState(true)
  const [reduce, setReduce] = useState(false)
  const [swap, setSwap] = useState(() => new URLSearchParams(location.search).has('swap'))
  const dark: Theme = swap ? 'light' : 'dark'
  useEffect(() => {
    if (!cycle) return
    const t = setInterval(() => setSpeaking((s) => !s), 1400)
    return () => clearInterval(t)
  }, [cycle])
  useEffect(() => {
    document.documentElement.toggleAttribute('data-reduce-motion', reduce)
  }, [reduce])
  return (
    <>
      <Wallpaper />
      <div className="lab-bar v-dark">
        <strong>Vista lab</strong>
        <label className="v-check">
          <input type="checkbox" checked={cycle} onChange={(e) => setCycle(e.currentTarget.checked)} data-lab="cycle" />
          Simulate speaking
        </label>
        <label className="v-check">
          <input type="checkbox" checked={speaking} onChange={(e) => setSpeaking(e.currentTarget.checked)} data-lab="speaking" />
          Speaking
        </label>
        <label className="v-check">
          <input type="checkbox" checked={reduce} onChange={(e) => setReduce(e.currentTarget.checked)} />
          Reduce motion
        </label>
        <label className="v-check">
          <input type="checkbox" checked={swap} onChange={(e) => setSwap(e.currentTarget.checked)} data-lab="swap" />
          Swap themes
        </label>
      </div>
      <div className="lab-grid">
        <DarkWindow speaking={speaking} theme={dark} />
        <LightWindow theme={other(dark)} />
        <Phone speaking={speaking} theme={dark} />
        <LightDialog theme={other(dark)} />
        <ViewerControls />
      </div>
    </>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Lab />
  </StrictMode>,
)
