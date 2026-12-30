//go:build !unix

package admin

import "os/exec"

func configureMP4Cmd(cmd *exec.Cmd) {}
