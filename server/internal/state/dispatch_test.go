package state

import (
	"bytes"
	"strings"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/reflect/protoreflect"
)

type fakeConn struct {
	frames [][]byte
	closed wire.CloseCode
}

func (f *fakeConn) Send(b []byte) bool                  { f.frames = append(f.frames, b); return true }
func (f *fakeConn) Voice() voice.Sink                   { return nil }
func (f *fakeConn) Video() video.Sink                   { return nil }
func (f *fakeConn) Stats() ConnStats                    { return ConnStats{} }
func (f *fakeConn) Close(code wire.CloseCode, _ string) { f.closed = code }

func newTestActor(t *testing.T) *Actor {
	t.Helper()
	cfg := config.Default()
	a, err := New(Options{Config: &cfg, Store: memstore.New(), Router: voice.NewRouter(), Logger: discardLogger()})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// TestDispatchCoversEveryRequest fails when a ClientMessage oneof field is
// added to neo.proto without a case in dispatch.
func TestDispatchCoversEveryRequest(t *testing.T) {
	oneof := (&pb.ClientMessage{}).ProtoReflect().Descriptor().Oneofs().ByName("msg")
	fields := oneof.Fields()
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		t.Run(string(fd.Name()), func(t *testing.T) {
			a := newTestActor(t)
			conn := &fakeConn{}
			c := &client{session: 1, conn: conn}
			a.clients[1] = c

			m := &pb.ClientMessage{Req: 9}
			r := m.ProtoReflect()
			r.Set(fd, protoreflect.ValueOfMessage(r.NewField(fd).Message()))
			a.dispatch(c, m)

			if fd.Name() == "hello" || fd.Name() == "authenticate" {
				if want := wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_PROTOCOL_ERROR); conn.closed != want {
					t.Fatalf("closed with %v, want %v", conn.closed, want)
				}
				return
			}
			if len(conn.frames) != 1 {
				t.Fatalf("got %d frames, want 1", len(conn.frames))
			}
			var got pb.ServerMessage
			if err := wire.NewReader(bytes.NewReader(conn.frames[0])).Read(&got); err != nil {
				t.Fatal(err)
			}
			res := got.GetResult()
			if got.Req != 9 {
				t.Fatalf("reply %v, want a reply for req 9", &got)
			}
			if res != nil && strings.Contains(res.Message, "this request") {
				t.Fatalf("%s fell through to dispatch's default case", fd.Name())
			}
		})
	}
}
