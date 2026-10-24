// The aurora wallpaper behind the glass: a teal-to-navy gradient with soft
// green and blue light, and two streaks drifting slowly across it (still
// under reduced motion). Decorative. main.tsx renders one behind the app;
// `contained` fills a positioned box instead (labs, previews).

export function Wallpaper({ contained = false }: { contained?: boolean }) {
  return (
    <div className={`v-wallpaper${contained ? ' v-wallpaper--contained' : ''}`} aria-hidden="true">
      <div className="v-wallpaper__streak v-wallpaper__streak--a" />
      <div className="v-wallpaper__streak v-wallpaper__streak--b" />
    </div>
  )
}
