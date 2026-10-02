package mumble

import (
	"errors"
	"fmt"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// Mumble's plugin message ceiling. MAX_DATA_LENGTH and MAX_DATA_ID_LENGTH are
// compile-time constants in murmur (src/MumbleConstants.h) and are not
// configurable on any server, so these are facts rather than settings.
const (
	// MaxPluginDataLength is the largest PluginDataTransmission.data the server
	// will relay.
	MaxPluginDataLength = 1000
	// MaxPluginDataIDLength is the largest dataID it will relay.
	MaxPluginDataIDLength = 100
)

var (
	// ErrPluginDataTooLarge means the payload exceeds the server's hard limit.
	// The server drops such a message without notifying the sender, so catching
	// it here is the difference between a clear error and silence.
	ErrPluginDataTooLarge = errors.New("mumble: plugin message exceeds the server's 1000 byte limit")
	// ErrPluginDataIDTooLarge is the dataID equivalent.
	ErrPluginDataIDTooLarge = errors.New("mumble: plugin dataID exceeds the server's 100 byte limit")
	// ErrNoPluginDataID is returned when a message would be dropped by the
	// server for having no discriminator.
	ErrNoPluginDataID = errors.New("mumble: plugin message requires a dataID")
)

// PluginMessage is an inbound plugin message.
//
// Mumble has no first-class screen-share protocol. The official client ships a
// plugin that rides this channel, so anything a plugin can send arrives here
// untouched. The gateway deliberately does not interpret it.
type PluginMessage struct {
	// Sender is the Mumble session id of the originator. This is authoritative:
	// murmur overwrites whatever the sender claimed, so it cannot be spoofed.
	Sender uint32
	// DataID is the plugin-specific discriminator.
	DataID string
	// Data is the opaque payload.
	Data []byte
}

func (PluginMessage) isMumbleEvent() {}

// SendPluginMessage relays data to the named sessions.
//
// Recipients must be listed explicitly: Mumble's PluginDataTransmission carries
// a receiverSessions list and murmur forwards only to the sessions in it, so an
// empty list silently delivers nothing. That is a property of the protocol, not an
// oversight, and TestEmptyRecipientListReachesNobody pins it.
//
// The limits are checked here rather than left to the server, which discards
// over-sized and unlabelled messages without telling anyone.
func (c *Client) SendPluginMessage(receivers []uint32, dataID string, data []byte) error {
	return c.SendPluginMessageAs(0, receivers, dataID, data)
}

// SendPluginMessageAs is SendPluginMessage with an explicit sender session.
//
// It exists for the spoofing test, not for normal use. Setting senderSession does
// not make a message look like it came from somewhere else: murmur overwrites the
// field with the authenticated sender before relaying.
func (c *Client) SendPluginMessageAs(senderSession uint32, receivers []uint32, dataID string, data []byte) error {
	if dataID == "" {
		return ErrNoPluginDataID
	}
	if len(dataID) > MaxPluginDataIDLength {
		return fmt.Errorf("%w: %d bytes, limit %d", ErrPluginDataIDTooLarge, len(dataID), MaxPluginDataIDLength)
	}
	if len(data) > MaxPluginDataLength {
		return fmt.Errorf("%w: %d bytes, limit %d", ErrPluginDataTooLarge, len(data), MaxPluginDataLength)
	}
	if len(receivers) == 0 {
		// Not an error, because sending to nobody is a legitimate no-op. But it
		// must be loud in the documentation, because the alternative is a
		// sharer that appears to transmit and reaches nobody.
		c.cfg.Log.Debug("plugin message has no recipients; the server will discard it",
			"dataID", dataID)
	}

	msg := &MumbleProto.PluginDataTransmission{
		ReceiverSessions: receivers,
		Data:             data,
		DataID:           proto.String(dataID),
	}
	if senderSession != 0 {
		msg.SenderSession = proto.Uint32(senderSession)
	}
	return c.cc.send(TypePluginDataTx, msg)
}

// handlePluginMessage decodes an inbound plugin message.
//
// The payload is copied rather than aliased: it points into the reader's frame
// buffer, which is reused for the next message.
func (c *Client) handlePluginMessage(body []byte) error {
	var m MumbleProto.PluginDataTransmission
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode plugin message: %w", err)
	}
	if len(m.Data) == 0 && m.GetDataID() == "" {
		return nil
	}

	data := make([]byte, len(m.Data))
	copy(data, m.Data)

	c.emit(PluginMessage{
		Sender: m.GetSenderSession(),
		DataID: m.GetDataID(),
		Data:   data,
	})
	return nil
}

// sendPluginMessageUnchecked bypasses the size and dataID validation, so tests
// can observe what the *server* does with a message our own guard would reject.
// Without it, the local validation would mask the server's behaviour and a
// regression in murmur's limits would go unnoticed.
func (c *Client) sendPluginMessageUnchecked(receivers []uint32, dataID *string, data []byte) error {
	return c.cc.send(TypePluginDataTx, &MumbleProto.PluginDataTransmission{
		ReceiverSessions: receivers,
		Data:             data,
		DataID:           dataID,
	})
}

// ptr is a test helper for building an optional dataID.
func ptr(s string) *string { return &s }
