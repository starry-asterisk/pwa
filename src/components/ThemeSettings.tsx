import { useId, useSyncExternalStore, type CSSProperties } from 'react'
import { Check, Monitor, Moon, Sun } from 'lucide-react'
import { accentColors, getAppearance, setAppearance, subscribeAppearance, themeModes } from '../lib/appearance'

const modeIcons = { system: Monitor, light: Sun, dark: Moon }

export default function ThemeSettings() {
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearance)
  const iconHelpId = useId()
  return <section className="settings-section">
    <h3>화면 모양</h3>
    <fieldset className="theme-options">
      <legend>화면 테마</legend>
      <div className="theme-mode-options">
        {themeModes.map(({ id, label }) => {
          const Icon = modeIcons[id]
          return <label key={id} className="theme-mode-option">
            <input type="radio" name="moa-theme-mode" checked={appearance.mode === id} onChange={() => setAppearance({ mode: id })} />
            <span><Icon size={17} aria-hidden="true" />{label}</span>
          </label>
        })}
      </div>
    </fieldset>
    <fieldset className="theme-options">
      <legend>포인트 색상</legend>
      <div className="theme-accent-options">
        {accentColors.map(({ id, label, color }) => <label key={id} className="theme-accent-option" data-accent={id} style={{ '--swatch': color } as CSSProperties}>
          <input aria-label={label} title={label} type="radio" name="moa-accent-color" checked={appearance.accent === id} onChange={() => setAppearance({ accent: id })} />
          <span aria-hidden="true"><Check size={16} /></span>
        </label>)}
      </div>
    </fieldset>
    {/Android/i.test(navigator.userAgent) && <>
      <label className="theme-install-icon">
        <input type="checkbox" aria-describedby={iconHelpId} checked={appearance.colorIcon} onChange={event => setAppearance({ colorIcon: event.target.checked })} />
        <span>실행 아이콘에도 포인트 색상 적용</span>
      </label>
      <p className="settings-help theme-install-icon-help" id={iconHelpId}>Android Chrome이 모아의 설치 정보를 갱신하면 하단 바에 포인트 색상이 자동으로 반영돼요. 실행 아이콘을 바꿀 때는 브라우저가 승인을 요청할 수 있어요.</p>
    </>}
  </section>
}
