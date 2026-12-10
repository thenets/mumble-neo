package main

import "github.com/thenets/mumble-neo/server/internal/app"

// newBackend is the factory main uses. The Backend seam and Run live in
// internal/app so the integration harness (internal/neotest) runs the same
// code path as this binary; change the backend there, not here.
var newBackend app.BackendFactory = app.NewSessionBackend
