package main

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
)

// nft counts (and, when told to, drops) the UDP packets to and from the
// server's classic port. The peer runs over the TCP tunnel only, so every UDP
// packet on that port is the Mumble client's.
//
// Packets on the loopback interface pass the output hook once, in both
// directions, so one output chain sees all of them. The block chain runs
// first (priority -10) and its drops never reach the counting chain.
type nft struct {
	table string // inet table name, owned by this run
	host  string // the server's IPv4 address
	port  int
	sudo  []string
}

// Counters are the packet counts so far.
type Counters struct {
	C2S     uint64 `json:"c2s"`      // client to server, delivered
	S2C     uint64 `json:"s2c"`      // server to client, delivered
	C2SDrop uint64 `json:"c2s_drop"` // client to server, dropped by the block
	S2CDrop uint64 `json:"s2c_drop"` // server to client, dropped by the block
}

func (n *nft) run(script string) error {
	args := append(append([]string{}, n.sudo...), "nft", "-f", "-")
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin = strings.NewReader(script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("nft: %v: %s\nscript:\n%s", err, out, script)
	}
	return nil
}

func (n *nft) setup() error {
	_ = n.teardown()
	return n.run(fmt.Sprintf(`table inet %[1]s {
	counter c2s {}
	counter s2c {}
	counter c2s_drop {}
	counter s2c_drop {}
	chain count {
		type filter hook output priority 10; policy accept;
		ip daddr %[2]s udp dport %[3]d counter name "c2s"
		ip saddr %[2]s udp sport %[3]d counter name "s2c"
	}
}
`, n.table, n.host, n.port))
}

func (n *nft) block() error {
	return n.run(fmt.Sprintf(`add chain inet %[1]s block { type filter hook output priority -10; policy accept; }
add rule inet %[1]s block ip daddr %[2]s udp dport %[3]d counter name "c2s_drop" drop
add rule inet %[1]s block ip saddr %[2]s udp sport %[3]d counter name "s2c_drop" drop
`, n.table, n.host, n.port))
}

func (n *nft) unblock() error {
	return n.run(fmt.Sprintf("flush chain inet %[1]s block\ndelete chain inet %[1]s block\n", n.table))
}

func (n *nft) teardown() error {
	return n.run(fmt.Sprintf("delete table inet %s\n", n.table))
}

func (n *nft) counters() (Counters, error) {
	args := append(append([]string{}, n.sudo...), "nft", "-j", "list", "counters", "table", "inet", n.table)
	out, err := exec.Command(args[0], args[1:]...).Output()
	if err != nil {
		return Counters{}, fmt.Errorf("nft list counters: %v", err)
	}
	var doc struct {
		Nftables []struct {
			Counter *struct {
				Name    string `json:"name"`
				Packets uint64 `json:"packets"`
			} `json:"counter"`
		} `json:"nftables"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return Counters{}, fmt.Errorf("nft list counters: %v", err)
	}
	var c Counters
	for _, e := range doc.Nftables {
		if e.Counter == nil {
			continue
		}
		switch e.Counter.Name {
		case "c2s":
			c.C2S = e.Counter.Packets
		case "s2c":
			c.S2C = e.Counter.Packets
		case "c2s_drop":
			c.C2SDrop = e.Counter.Packets
		case "s2c_drop":
			c.S2CDrop = e.Counter.Packets
		}
	}
	return c, nil
}
