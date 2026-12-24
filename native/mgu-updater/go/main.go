// mgu-updaterd: the head unit's updater (README.md).
//
//	mgu-updaterd daemon              the service (started by the mgu-updater supervisor)
//	mgu-updaterd status [--json]     installed versions against the sources
//	mgu-updaterd check               read every source now
//	mgu-updaterd install <id>        install <id>, or update it to its source's version
//
// and the children it runs as other uids:
//
//	mgu-updaterd fetch [serve]       downloads, as the fetch uid (fetch.go)
//	mgu-updaterd proxy               a network build's proxy, as the fetch uid (proxy.go)
//	mgu-updaterd write-as <file>     a file written as its reader (serve.go)
//	mgu-updaterd copy-output ...     a build's declared package copied, as the build uid (build.go)
//	mgu-updaterd kill-all            every process of the uid it runs as killed (a service uid of the updater)
//	mgu-updaterd web-serve           the phone page's server, as the web uid (webserve.go)
package main

import (
	"fmt"
	"os"
	"runtime/debug"
)

var version = "dev"

// extraCommands: the test build's own subcommands (testhooks.go).
var extraCommands = map[string]func([]string) int{}

func main() {
	if len(os.Args) < 2 {
		fmt.Println("usage: mgu-updaterd daemon | status [--json] | check | install <id>")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "recover-home":
		os.Exit(recoverHomeMain())
	case "daemon":
		// The daemon's heap stays small. The limit has room for the files a queue of installs keeps
		// (batchBytes and the whole repos): with them over it the collector would hardly stop. next
		// gives the memory back once the queue is empty.
		debug.SetGCPercent(50)
		debug.SetMemoryLimit(160 << 20)
		os.Exit(daemonMain())
	case "status", "check", "install":
		os.Exit(cliMain(os.Args[1:]))
	case "fetch":
		os.Exit(fetchMain(os.Args[2:]))
	case "proxy":
		os.Exit(proxyMain())
	case "write-as":
		os.Exit(writeAsMain(os.Args[2:]))
	case "copy-output":
		os.Exit(copyOutputMain(os.Args[2:]))
	case "kill-all":
		os.Exit(killAllMain())
	case "verify-chain":
		os.Exit(verifyChainMain())
	case "web-serve":
		os.Exit(webServeMain())
	case "version":
		fmt.Println(version)
	default:
		if f, ok := extraCommands[os.Args[1]]; ok {
			os.Exit(f(os.Args[2:]))
		}
		fmt.Println("usage: mgu-updaterd daemon | status [--json] | check | install <id>")
		os.Exit(2)
	}
}
