package transcode

import (
	"os/exec"
	"syscall"
)

// configure puts the child in its own process group (so a signal to the
// server's group, e.g. ^C in a terminal, does not reach it and killGroup
// takes everything it might start) and asks the kernel to SIGKILL it when
// the server dies. Pdeathsig fires when the OS thread that forked the child
// exits; the Go runtime only retires a thread whose goroutine exits while
// locked to it, which nothing that starts a transcoder does.
func configure(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
}

// killGroup SIGKILLs the child's process group.
func killGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
		_ = cmd.Process.Kill()
	}
}
