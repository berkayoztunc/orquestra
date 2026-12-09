
export function HeroDecor(): JSX.Element {
  return (
    <div className="relative z-10 flex size-[124px] items-center justify-center">
      <img src="/brand/orquestra-v07/1-app-icon.svg" alt="Orquestra" className="h-full w-full" />
    </div>
  )
}



export function TopFade(): JSX.Element {
  return (
    <div
      className="pointer-events-none absolute left-0 right-0 top-0 z-0 h-[600px]"
      style={{
        background: 'linear-gradient(to bottom, rgb(var(--rgb-highlight) / 0.55), transparent)',
      }}
      aria-hidden="true"
    />
  )
}
