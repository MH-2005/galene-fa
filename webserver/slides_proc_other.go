//go:build !unix

package webserver

import "os/exec"

func configureSlideCmd(cmd *exec.Cmd) {}
