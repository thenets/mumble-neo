package classictest_test

import (
	"os"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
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
	if err := s.stop(); err != nil {
		t.Fatal(err)
	}
	for n, listener := range listeners {
		select {
		case <-listener.Closed():
		case <-time.After(crossWait):
			t.Fatal("Neo session stayed open after shutdown")
		}
		removed := false
		for _, msg := range listener.Messages(marks[n]) {
			if msg.GetUserRemoved().GetSession() == classic.Session() {
				removed = true
			}
		}
		t.Logf("listener %d: classic departure delivered before Neo shutdown: %t", n, removed)
		if removed && os.Getenv("NEO_OBSERVE_CLASSIC_SHUTDOWN") != "1" {
			t.Error("classic client departure reached the closing Neo session")
		}
	}
	if err := s.wait(); err != nil {
		t.Fatal(err)
	}
}
