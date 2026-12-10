package libneo

import (
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// Send sends msg (a neo.v1.ClientMessage) on the control stream and returns
// the request id the core assigned (> 0; msg's own req is overwritten), or
// an error code: ErrInvalid for a buffer that is not a ClientMessage with a
// body, ErrState when no session is connected, ErrWait when the control
// queue is full (the message was not sent). The reply, if any, comes as a
// SERVER_MESSAGE event carrying the same req.
//
// A VoiceTargetSet also updates the E2EE audience of that target at once
// (e2ee/client ProposeTarget), settled by the server's Result.
// CameraStart, CameraStop and CameraWatch are ErrInvalid: the core owns
// the camera's state (CameraStart, CameraWatch, ...).
func (c *Client) Send(msg []byte) int64 {
	var m pb.ClientMessage
	if err := proto.Unmarshal(msg, &m); err != nil || m.GetMsg() == nil {
		return ErrInvalid
	}
	if m.GetHello() != nil || m.GetAuthenticate() != nil {
		return ErrInvalid // the core runs the handshake
	}
	if m.GetCameraStart() != nil || m.GetCameraStop() != nil || m.GetCameraWatch() != nil {
		return ErrInvalid // the core owns the camera (neo_camera_*)
	}
	s := c.sess.Load()
	if s == nil || !s.synced.Load() {
		return ErrState
	}
	return s.send(&m)
}
