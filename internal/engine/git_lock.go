package engine

import (
	"context"
	"os"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const gitLockPoll = 20 * time.Millisecond

// gitLock is the file lock <data_dir>/git.lock. The Go host and the Bun server program both take it around each git
// command that writes a bare clone. The kernel releases it when its process ends.
type gitLock struct {
	path string
	mu   sync.Mutex
	file *os.File
}

func (l *gitLock) Lock() {
	if err := l.LockContext(context.Background()); err != nil {
		panic(err)
	}
}

func (l *gitLock) LockContext(ctx context.Context) error {
	file, err := os.OpenFile(l.path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	for {
		err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			l.mu.Lock()
			l.file = file
			l.mu.Unlock()
			return nil
		}
		if err != unix.EWOULDBLOCK && err != unix.EINTR {
			_ = file.Close()
			return err
		}
		select {
		case <-ctx.Done():
			_ = file.Close()
			return ctx.Err()
		case <-time.After(gitLockPoll):
		}
	}
}

func (l *gitLock) Unlock() {
	l.mu.Lock()
	file := l.file
	l.file = nil
	l.mu.Unlock()
	if file == nil {
		panic("unlock of unlocked git lock")
	}
	_ = file.Close()
}
