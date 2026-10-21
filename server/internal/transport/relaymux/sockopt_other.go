//go:build !linux && !darwin

package relaymux

import "net"

func setNotSentLowat(*net.TCPConn, int) bool { return false }
