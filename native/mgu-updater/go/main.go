// mgu-updaterd: the head unit's updater, native.
//
//	mgu-updaterd fetch [serve]   downloads, as the fetch uid (fetch.go)
//	mgu-updaterd proxy           a network build's proxy, as the fetch uid (proxy.go)
package main

import (
	"fmt"
	"os"
)

var version = "dev"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: mgu-updaterd fetch [serve] | proxy")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "fetch":
		os.Exit(fetchMain(os.Args[2:]))
	case "proxy":
		os.Exit(proxyMain())
	case "verify-chain":
		os.Exit(verifyChainMain())
	case "version":
		fmt.Println(version)
	default:
		fmt.Fprintf(os.Stderr, "mgu-updaterd: unknown command %s\n", os.Args[1])
		os.Exit(2)
	}
}
