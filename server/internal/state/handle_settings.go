package state

import (
	"maps"
	"slices"
	"strconv"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// handleServerConfigSet handles ServerConfigSet: Write in root (never from a
// bridged session); builds the whole new configuration and validates it
// (INVALID_ARGUMENT naming the field, nothing applied), stores the changes
// in one transaction, then applies them (applyConfig), which re-sends
// ServerConfig to everyone.
func (a *Actor) handleServerConfigSet(k *call, m *pb.ServerConfigSet) *Status {
	if k.c.bridged {
		return denied(model.PermWrite, model.RootChannel)
	}
	if st := a.need(k.c, model.RootChannel, model.PermWrite); st != nil {
		return st
	}
	set := settingValues(m)
	var reset []string
	for _, field := range m.ResetFields {
		s, ok := config.SettingByField(field)
		switch {
		case !ok:
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "reset: %q is not a setting", field)
		case set[s.Flag] != nil:
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "%s is both set and reset", field)
		}
		if !slices.Contains(reset, s.Flag) {
			reset = append(reset, s.Flag)
		}
	}
	if len(set) == 0 && len(reset) == 0 {
		return nil
	}
	next := a.cfg.Clone()
	values := make(map[string]string, len(set))
	for _, s := range config.Settings {
		v := set[s.Flag]
		if v == nil {
			continue
		}
		if err := next.SetSetting(s.Flag, *v); err != nil {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "%s: %v", s.Field, err)
		}
		values[s.Flag] = *v
	}
	for _, name := range reset {
		if err := next.ResetSetting(name, a.base); err != nil {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "%v", err)
		}
	}
	if err := next.CheckSettings(); err != nil {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "%v", err)
	}
	welcome := a.welcome
	switch {
	case m.WelcomeText != nil:
		if uint32(len(*m.WelcomeText)) > next.MaxCommentLength {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "welcome_text must be at most %d bytes (max_comment_length)", next.MaxCommentLength)
		}
		welcome = *m.WelcomeText
	case slices.Contains(reset, "welcome-text"):
		// Back to -welcome-text, or -welcome-text-file read again now.
		w, err := next.Welcome()
		if err != nil {
			return statusf(pb.Code_CODE_INTERNAL, "welcome_text: %v", err)
		}
		welcome = w
	}
	if err := next.Validate(); err != nil {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "%v", err)
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.store().UpdateConfigValues(ctx, values, reset); err != nil {
		a.log.Error("state: store settings", "err", err)
		return statusf(pb.Code_CODE_INTERNAL, "could not store the settings")
	}
	a.log.Info("server settings changed", "by", k.c.name, "set", slices.Sorted(maps.Keys(values)), "reset", reset)
	a.applyConfig(next, welcome, k.c.session)
	return nil
}

// applyConfig makes next the configuration in effect (and welcome the
// welcome text) for everything that reads it: the actor's own checks at
// once, the voice router's bandwidth limit with the next voice snapshot,
// the session goroutines through Config. Turning screen sharing off ends
// every live share. Everyone gets the complete new ServerConfig, with the
// welcome text when it changed.
func (a *Actor) applyConfig(next *config.Config, welcome string, actor model.SessionID) {
	prev := a.cfg
	a.cfg = next
	a.live.Store(next)
	if next.MaxBandwidth != prev.MaxBandwidth {
		a.voiceDirty = true
	}
	if prev.ScreenShare && !next.ScreenShare {
		for _, c := range a.clientList() {
			a.endShare(c, nil, actor)
		}
	}
	if prev.Camera && !next.Camera {
		for _, c := range a.clientList() {
			a.endCamera(c, nil, actor)
		}
	}
	sc := a.serverConfig()
	sc.Actor = uint32(actor)
	if welcome != a.welcome {
		a.welcome = welcome
		sc.WelcomeText = &welcome
	}
	frame := a.encodeMsg(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerConfig{ServerConfig: sc}})
	if frame == nil {
		return
	}
	for _, c := range a.clientList() {
		a.sendFrame(c, frame)
	}
}

// settingValues are the fields m sets, by flag name, in flag syntax (what
// the store keeps and config.SetSetting parses).
func settingValues(m *pb.ServerConfigSet) map[string]*string {
	out := map[string]*string{}
	str := func(flag string, v *string) {
		if v != nil {
			out[flag] = v
		}
	}
	num := func(flag string, v *uint32) {
		if v != nil {
			s := strconv.FormatUint(uint64(*v), 10)
			out[flag] = &s
		}
	}
	boolean := func(flag string, v *bool) {
		if v != nil {
			s := strconv.FormatBool(*v)
			out[flag] = &s
		}
	}
	str("server-name", m.ServerName)
	num("max-users", m.MaxUsers)
	boolean("registered-only", m.RegisteredOnly)
	num("max-bandwidth", m.MaxBandwidth)
	boolean("allow-recording", m.AllowRecording)
	boolean("screen-share", m.ScreenShareEnabled)
	num("text-message-length", m.TextMessageLength)
	num("max-attachment-bytes", m.MaxAttachmentBytes)
	num("max-avatar-bytes", m.MaxAvatarBytes)
	num("message-limit", m.MessageLimit)
	num("message-burst", m.MessageBurst)
	num("channel-nesting-limit", m.ChannelNestingLimit)
	str("welcome-text", m.WelcomeText)
	boolean("camera", m.CameraEnabled)
	num("max-registered-users", m.MaxRegisteredUsers)
	return out
}
