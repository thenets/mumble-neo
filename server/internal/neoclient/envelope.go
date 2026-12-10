package neoclient

import (
	"fmt"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// The envelopes are oneofs; tests and tools want to say "send this
// ChannelCreate" or "wait for a UserState" without spelling out the
// ClientMessage_ChannelCreate wrapper every time. These tables map a message
// type to its oneof field, built once from the descriptors so a new message
// in neo.proto works here without an edit.
var (
	clientFields = oneofFields((&pb.ClientMessage{}).ProtoReflect().Descriptor())
	serverOneof  = (&pb.ServerMessage{}).ProtoReflect().Descriptor().Oneofs().ByName("msg")
	clientOneof  = (&pb.ClientMessage{}).ProtoReflect().Descriptor().Oneofs().ByName("msg")
	serverFields = oneofFields((&pb.ServerMessage{}).ProtoReflect().Descriptor())
)

func oneofFields(md protoreflect.MessageDescriptor) map[protoreflect.FullName]protoreflect.FieldDescriptor {
	od := md.Oneofs().ByName("msg")
	m := make(map[protoreflect.FullName]protoreflect.FieldDescriptor, od.Fields().Len())
	for i := 0; i < od.Fields().Len(); i++ {
		fd := od.Fields().Get(i)
		name := fd.Message().FullName()
		if _, dup := m[name]; dup {
			panic(fmt.Sprintf("neoclient: %s appears twice in %s.msg", name, md.FullName()))
		}
		m[name] = fd
	}
	return m
}

// WrapClient puts body (a member of ClientMessage.msg, e.g. *pb.Ping) in a
// ClientMessage with the given req. A *pb.ClientMessage is returned as is,
// with req overwritten.
func WrapClient(req uint32, body proto.Message) (*pb.ClientMessage, error) {
	if cm, ok := body.(*pb.ClientMessage); ok {
		cm = proto.Clone(cm).(*pb.ClientMessage)
		cm.Req = req
		return cm, nil
	}
	fd, ok := clientFields[body.ProtoReflect().Descriptor().FullName()]
	if !ok {
		return nil, fmt.Errorf("neoclient: %T is not a ClientMessage body", body)
	}
	cm := &pb.ClientMessage{Req: req}
	cm.ProtoReflect().Set(fd, protoreflect.ValueOfMessage(body.ProtoReflect()))
	return cm, nil
}

// WrapServer is WrapClient for ServerMessage (used by the fake server).
func WrapServer(req uint32, version uint64, body proto.Message) *pb.ServerMessage {
	fd, ok := serverFields[body.ProtoReflect().Descriptor().FullName()]
	if !ok {
		panic(fmt.Sprintf("neoclient: %T is not a ServerMessage body", body))
	}
	sm := &pb.ServerMessage{Req: req, StateVersion: version}
	sm.ProtoReflect().Set(fd, protoreflect.ValueOfMessage(body.ProtoReflect()))
	return sm
}

// Body returns the message inside a ServerMessage's oneof, or nil when it is
// empty (an unknown message from a newer server).
func Body(sm *pb.ServerMessage) proto.Message {
	fd := sm.ProtoReflect().WhichOneof(serverOneof)
	if fd == nil {
		return nil
	}
	return sm.ProtoReflect().Get(fd).Message().Interface()
}

// ClientBody is Body for a ClientMessage.
func ClientBody(cm *pb.ClientMessage) proto.Message {
	fd := cm.ProtoReflect().WhichOneof(clientOneof)
	if fd == nil {
		return nil
	}
	return cm.ProtoReflect().Get(fd).Message().Interface()
}

// TypeName names the body of sm for failure messages ("UserState").
func TypeName(sm *pb.ServerMessage) string {
	b := Body(sm)
	if b == nil {
		return "<empty>"
	}
	return string(b.ProtoReflect().Descriptor().Name())
}

// as extracts a T from a logged message: the envelope itself when T is
// *pb.ServerMessage, else the oneof body when it is a T.
func as[T proto.Message](sm *pb.ServerMessage) (T, bool) {
	if v, ok := any(sm).(T); ok {
		return v, true
	}
	v, ok := Body(sm).(T)
	return v, ok
}
