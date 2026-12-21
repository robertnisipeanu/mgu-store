package main

import (
	"os/exec"
	"syscall"
	"time"
)

// Follow the selected units while their lines still exist in the car's
// journal. The updater replaces itself without stopping its systemd unit,
// so the reader must exit with its parent during handover, too.
func startDriveDiagnostics() {
	go watchLinks()
	go func() {
		defer logPanic("connectivity journal")
		tail := "500"
		for {
			cmd := exec.Command("journalctl", "-b", "-f", "-n", tail, "--no-pager", "-o", "short-iso",
				"_TRANSPORT=kernel", "+", "_SYSTEMD_UNIT=systemd-suspend.service",
				"_SYSTEMD_UNIT=mgu-uplink-sleep.service", "_SYSTEMD_UNIT=mgu-uplink.service",
				"_SYSTEMD_UNIT=connman.service", "_SYSTEMD_UNIT=wpa_supplicant.service",
				"_SYSTEMD_UNIT=wicome-nxp.service", "_SYSTEMD_UNIT=wicome.service",
				"_SYSTEMD_UNIT=wicome-genivi.service", "_SYSTEMD_UNIT=aapd.service", "_SYSTEMD_UNIT=carplay.service")
			cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
			err := followConnections(cmd)
			msg := "connectivity journal stopped"
			if err != nil {
				msg += ": " + err.Error()
			}
			connectionHistory.add(time.Now().UTC().Format(time.RFC3339) + " " + msg)
			tail = "0"
			time.Sleep(30 * time.Second)
		}
	}()
}

func followConnections(cmd *exec.Cmd) error {
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	readConnectionLines(out, &connectionHistory, &powerHistory)
	return cmd.Wait()
}
