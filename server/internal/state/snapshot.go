package state

// Wave 2 (agent 8) owns this file.

// publishVoice rebuilds the voice.Snapshot from current state (normal routes:
// channel + links where the sender has Speak + listeners; voice targets
// 1..30; deafened recipients excluded; KeepPosition when plugin contexts
// match) and publishes it on the router. Called at most once per drain.
func (a *Actor) publishVoice() {}
