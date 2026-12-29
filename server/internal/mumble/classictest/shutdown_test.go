package classictest_test

import (
	"os"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The Neo client can play a leave sound only if the classic client's
// UserRemoved reaches its control stream before its own session closes.
func TestClassicShutdownDeparture(t *testing.T) {
	bin := os.Getenv("NEO_SERVER_BIN")
	if bin == "" {
		t.Skip("set NEO_SERVER_BIN to the server executable")
	}
	s := startBinary(t, bin)
	neo := neoclient.Join(t, "https://"+s.https+"/neo/v1", neoclient.Options{Name: "listener", InsecureSkipVerify: true})
	relay := neoclient.Join(t, "wss://"+s.https+"/neo/v1/ws", neoclient.Options{Name: "relay", InsecureSkipVerify: true})
	listeners := []*neoclient.Client{neo, relay}
	waitForClassic := func(name string) {
		for _, listener := range listeners {
			listener.AwaitState(t, crossWait, name+" joined", func(st *neoclient.State) bool {
				return st.UserNamed(name) != nil
			})
		}
	}
	departing := dialCross(t, s, classictest.Config{Username: "departing"})
	waitForClassic("departing")
	departing.Close()
	for _, listener := range listeners {
		neoclient.Await(t, listener, crossWait, func(msg *pb.UserRemoved) bool {
			return msg.Session == departing.Session()
		})
	}
	t.Log("normal classic departure delivered to both listeners")
	classic := dialCross(t, s, classictest.Config{Username: "classic"})
	waitForClassic("classic")
	marks := []int{neo.Mark(), relay.Mark()}
	transports := []string{"WebTransport", "relay"}
	if err := s.stop(); err != nil {
		t.Fatal(err)
	}
	for n, listener := range listeners {
		closed, err := listener.AwaitClose(crossWait)
		if err != nil {
			t.Fatalf("%s: %v", transports[n], err)
		}
		want := wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN)
		if closed == nil || !closed.Remote || closed.Code != want {
			t.Errorf("%s: close = %+v, want remote shutdown %d", transports[n], closed, want)
		}
		removed := false
		for _, msg := range listener.Messages(marks[n]) {
			if msg.GetUserRemoved().GetSession() == classic.Session() {
				removed = true
			}
		}
		t.Logf("%s: classic departure delivered before Neo shutdown: %t", transports[n], removed)
		if removed && os.Getenv("NEO_OBSERVE_CLASSIC_SHUTDOWN") != "1" {
			t.Errorf("%s: classic client departure reached the closing Neo session", transports[n])
		}
	}
	if err := s.wait(); err != nil {
		t.Fatal(err)
	}
}
