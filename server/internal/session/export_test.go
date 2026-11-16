package session

// BlobsInFlight is the declared size of every upload being received (the
// figure -blob-uploads-in-flight-bytes caps), for tests that must know the
// server reserved an upload before racing another against it.
func (m *Manager) BlobsInFlight() int64 { return m.blobs.inFlight.Load() }
