// Re-run `apply` whenever an observable it read changes (as the apps' own
// track helpers).

import Observation

@MainActor
func track(_ apply: @escaping @MainActor () -> Void) {
    withObservationTracking {
        apply()
    } onChange: {
        Task { @MainActor in track(apply) }
    }
}
