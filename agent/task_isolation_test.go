package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	actool "github.com/Autumn-27/norma/tool"
)

func TestLocalFileToolsIsolateTaskAFromTaskBAndHostTmp(t *testing.T) {
	base := t.TempDir()
	taskARoot := ensureRunDir(base, 1, 0)
	taskARun := ensureRunDir(base, 1, 11)
	taskATmp := ensureTmpDir(taskARoot)

	taskBRoot := ensureRunDir(base, 2, 0)
	taskBTmp := ensureTmpDir(taskBRoot)

	if err := os.WriteFile(filepath.Join(taskARun, "a.txt"), []byte("task-A-ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(taskATmp, "a_tmp.txt"), []byte("task-A-tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	taskBSecret := filepath.Join(taskBTmp, "b_secret.txt")
	if err := os.WriteFile(taskBSecret, []byte("task-B-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideTmp := filepath.Join(t.TempDir(), "global-tmp.txt")
	if err := os.WriteFile(outsideTmp, []byte("global-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	escapeLink := filepath.Join(taskARun, "escape.txt")
	if err := os.Symlink(taskBSecret, escapeLink); err != nil {
		t.Fatal(err)
	}

	wrapped := wrapLocalFileTools(guardedDefaultTools(), taskARoot, "i11")
	byName := map[string]actool.CoreTool{}
	for _, tl := range wrapped {
		byName[tl.Name()] = tl
	}
	readTool := byName["Read"]
	writeTool := byName["Write"]
	lsTool := byName["LS"]
	if readTool == nil || writeTool == nil || lsTool == nil {
		t.Fatal("expected Read, Write, and LS tools")
	}

	tc := &actool.ToolContext{WorkingDir: taskARun}

	// Task A can read its own intent file, read its own .tmp file, and write a new file inside its workspace.
	inOwn, _ := json.Marshal(map[string]any{"file_path": "a.txt"})
	res, err := readTool.Call(context.Background(), inOwn, tc)
	if err != nil || res.IsError || !strings.Contains(res.Flatten(), "task-A-ok") {
		t.Fatalf("task A failed reading own file: %s %v", res.Flatten(), err)
	}
	inOwnTmp, _ := json.Marshal(map[string]any{"file_path": filepath.Join(taskATmp, "a_tmp.txt")})
	res, err = readTool.Call(context.Background(), inOwnTmp, tc)
	if err != nil || res.IsError || !strings.Contains(res.Flatten(), "task-A-tmp") {
		t.Fatalf("task A failed reading own tmp file: %s %v", res.Flatten(), err)
	}
	inNewWrite, _ := json.Marshal(map[string]any{"file_path": "sub/new.txt", "content": "created-inside"})
	res, err = writeTool.Call(context.Background(), inNewWrite, tc)
	if err != nil || res.IsError {
		t.Fatalf("task A failed writing inside own dir: %s %v", res.Flatten(), err)
	}

	// Task A must not read Task B's temp file, host /tmp, traversal, or symlink escape.
	for _, blocked := range []string{
		taskBSecret,
		outsideTmp,
		"../../2/.tmp/b_secret.txt",
		escapeLink,
	} {
		inBlocked, _ := json.Marshal(map[string]any{"file_path": blocked})
		res, err = readTool.Call(context.Background(), inBlocked, tc)
		if err != nil {
			t.Fatalf("unexpected error for %q: %v", blocked, err)
		}
		if !res.IsError || strings.Contains(res.Flatten(), "task-B-secret") || strings.Contains(res.Flatten(), "global-secret") {
			t.Fatalf("task A unexpectedly accessed %q: %s", blocked, res.Flatten())
		}
	}

	// Task A must not list Task B's directory.
	inLSB, _ := json.Marshal(map[string]any{"path": taskBRoot})
	res, err = lsTool.Call(context.Background(), inLSB, tc)
	if err != nil || !res.IsError {
		t.Fatalf("task A unexpectedly listed task B dir: %s %v", res.Flatten(), err)
	}
}
