package runner

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// FreeSpace gives the free space of the file system of dataDir in bytes. The program df comes from path.
func FreeSpace(ctx context.Context, dataDir, path string) (uint64, error) {
	df := Find("df", path)
	if df == "" {
		return 0, errors.New("df is not on PATH")
	}
	cmd := command(ctx, df, dataDir, dataDir, path, "", "", "")
	cmd.Args = append(cmd.Args, "-Pk", dataDir)
	output, err := run(cmd)
	if err != nil {
		return 0, err
	}
	lines := strings.Split(output, "\n")
	if len(lines) < 2 || len(strings.Fields(lines[1])) < 4 {
		return 0, fmt.Errorf("df -Pk gave no free space: %s", output)
	}
	kibibytes, err := strconv.ParseUint(strings.Fields(lines[1])[3], 10, 64)
	return kibibytes * 1024, err
}
