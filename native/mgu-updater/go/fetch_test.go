package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
)

func TestDownloadBetweenReads(t *testing.T) {
	for _, change := range []string{"unchanged", "replaced", "truncated"} {
		t.Run(change, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "partial")
			resume := make(chan struct{})
			unblock := sync.OnceFunc(func() { close(resume) })
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Write([]byte("one"))
				w.(http.Flusher).Flush()
				<-resume
				w.Write([]byte("two"))
			}))
			defer server.Close()
			defer unblock()
			j := &fetchJob{Dest: path, file: -1}
			j.emit = func(event map[string]any) {
				if event["progress"] != int64(3) {
					return
				}
				defer unblock()
				if goruntime.GOOS == "linux" {
					fds, err := os.ReadDir("/proc/self/fd")
					if err != nil {
						t.Fatal(err)
					}
					for _, fd := range fds {
						if target, _ := os.Readlink("/proc/self/fd/" + fd.Name()); target == path {
							t.Errorf("download still open between reads: fd %s", fd.Name())
						}
					}
				}
				var err error
				switch change {
				case "replaced":
					if err := os.Rename(path, path+".old"); err != nil {
						t.Fatal(err)
					}
					err = os.WriteFile(path, []byte("new"), 0o600)
				case "truncated":
					err = os.Truncate(path, 0)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			r := get(j, server.Client().Transport.(*http.Transport), server.URL, nil, 0, 0, nil)
			body, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			want, reason := "onetwo", ""
			switch change {
			case "replaced":
				want, reason = "new", "download file replaced"
			case "truncated":
				want, reason = "", "download file has 0 bytes, expected 3"
			}
			msg, _ := r.out["error"].(string)
			if string(body) != want || !strings.Contains(msg, reason) || (r.out["done"] == true) != (reason == "") {
				t.Fatalf("body %q, result %v", body, r.out)
			}
		})
	}
}
