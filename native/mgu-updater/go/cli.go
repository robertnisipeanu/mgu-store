package main

// The command line: status [--json], check, install <id>, through the
// daemon's socket.

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"time"
)

func printState(st O) {
	cat := obj(st["catalog"])
	age := "never"
	if c, ok := num(cat, "checkedAt"); ok && c != 0 {
		age = fmt.Sprintf("%d min ago", int((nowMs()-c)/60000+0.5))
	}
	on := "offline"
	if st["online"] == true {
		on = "online"
	}
	last := ""
	if truthy(cat["error"]) {
		last = fmt.Sprintf(" (last check: %s)", jsStr(cat["error"]))
	}
	fmt.Printf("updater %s, %s, catalog checked %s%s\n", jsStr(obj(st["updater"])["version"]), on, age, last)
	busy := obj(st["busy"])
	for _, x := range arr(st["components"]) {
		c := obj(x)
		what := map[string]string{
			"installed": jsStr(c["installed"]),
			"update":    jsStr(c["installed"]) + " -> " + jsStr(c["version"]),
			"available": "not installed (" + jsStr(c["version"]) + ")",
			"newer":     jsStr(c["installed"]) + " (catalog has " + jsStr(c["version"]) + ")",
		}[str(c, "status")]
		var flags []string
		if truthy(c["pendingReboot"]) {
			flags = append(flags, "takes effect after reboot")
		}
		if truthy(c["queued"]) {
			flags = append(flags, "queued")
		}
		if busy != nil && busy["id"] == c["id"] {
			flags = append(flags, jsStr(busy["phase"]))
		}
		if truthy(c["error"]) {
			flags = append(flags, "error: "+jsStr(c["error"]))
		}
		f := ""
		if len(flags) > 0 {
			f = "  [" + strings.Join(flags, ", ") + "]"
		}
		fmt.Printf("  %-22s %-5s %s%s\n", str(c, "id"), str(c, "kind"), what, f)
	}
}

func cliMain(args []string) int {
	conf := loadConf()
	cmd, arg := "", ""
	if len(args) > 0 {
		cmd = args[0]
	}
	if len(args) > 1 {
		arg = args[1]
	}
	if !contains([]string{"status", "check", "install"}, cmd) || (cmd == "install" && arg == "") {
		fmt.Println("usage: mgu-updaterd daemon | status [--json] | check | install <id>")
		return 2
	}
	conn, err := net.DialTimeout("unix", conf["socket"], 10*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "updater not reachable at %s: %s\n", conf["socket"], err.Error())
		return 1
	}
	defer conn.Close()
	return cliRequest(conn, cmd, arg)
}

func cliRequest(conn io.ReadWriter, cmd, arg string) int {
	done := func(code int, st O) int {
		if st != nil {
			if arg == "--json" {
				fmt.Println(toJSONIndent(st, 2))
			} else {
				printState(st)
			}
		}
		return code
	}
	send := func(m O) bool {
		_, err := conn.Write([]byte(toJSON(m) + "\n"))
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
		return err == nil
	}
	if !send(O{"op": "hello"}) {
		return 1
	}
	sc := bufio.NewScanner(conn)
	sc.Buffer(make([]byte, 64<<10), 64<<20)
	selfInstall := cmd == "install" && arg == self
	sent, started := false, false
	notify, installingSelf := false, false
	for sc.Scan() {
		v, err := parseJSON(sc.Bytes())
		msg := obj(v)
		if err != nil || msg == nil {
			installingSelf = false
			continue
		}
		if msg["type"] == "error" {
			fmt.Fprintln(os.Stderr, jsStr(msg["error"]))
			return done(1, nil)
		}
		if notify && msg["type"] == "handover" {
			fmt.Println("installed; the updater is restarting into the new version")
			return 0
		}
		if msg["type"] != "state" {
			continue
		}
		st := msg
		switch {
		case cmd == "status":
			return done(0, st)
		case !sent:
			req := O{"op": cmd}
			if cmd == "install" {
				req["id"] = arg
				if selfInstall {
					req["notifyHandover"] = true
				}
			}
			if !send(req) {
				return 1
			}
			sent = true
		case cmd == "check" && obj(st["catalog"])["checking"] != true:
			code := 0
			if truthy(obj(st["catalog"])["error"]) {
				code = 1
			}
			return done(code, st)
		case cmd == "install":
			var row O
			for _, x := range arr(st["components"]) {
				if obj(x)["id"] == arg {
					row = obj(x)
				}
			}
			busy := obj(st["busy"])
			active := (busy != nil && busy["id"] == arg) || (row != nil && truthy(row["queued"]))
			started = started || active
			notify = notify || selfInstall && st["notifyHandover"] == true
			installingSelf = selfInstall && busy["id"] == self && busy["op"] == "install"
			if started && !active {
				code := 0
				if row != nil && truthy(row["error"]) {
					code = 1
				}
				return done(code, st)
			}
		}
	}
	// Older daemons signal handover only by closing an active self-install.
	if !notify && installingSelf && sc.Err() == nil {
		fmt.Println("installed; the updater restarted into the new version")
		return 0
	}
	fmt.Println("the updater closed the connection")
	return 1
}

func daemonMain() int {
	conf := loadConf()
	if conf["log_file"] != "" {
		logFile = &fileLog{file: conf["log_file"]}
	}
	u := newUpdater(conf)
	u.mu.Lock()
	err := u.run()
	u.mu.Unlock()
	if err != nil {
		fmt.Fprintf(os.Stderr, "cannot start: %s\n", err.Error())
		logLine("cannot start: " + err.Error())
		return 1
	}
	startDriveDiagnostics()
	select {}
}
