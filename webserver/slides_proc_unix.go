//go:build unix

package webserver

import (
	"os/exec"
	"syscall"
	"time"
)

func configureSlideCmd(cmd *exec.Cmd) {
	// Put converters in their own process group so timeouts kill child soffice.bin workers too.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 3 * time.Second
}
