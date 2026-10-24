// The Vista busy ring (wait cursor): a teal torus with a cyan light sweeping
// clockwise, 18 steps per 0.6 s; still under reduced motion. With a label it
// is a status the screen reader announces; without, it is decorative (say
// what is happening in text beside it).

export function BusyRing({ label, className }: { label?: string; className?: string }) {
  const cls = `v-busy${className ? ` ${className}` : ''}`
  return label ? <span className={cls} role="status" aria-label={label} /> : <span className={cls} aria-hidden="true" />
}
