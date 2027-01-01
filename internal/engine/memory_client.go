package engine

import "slices"

// MemoryFileShared is the name of the memory file that each role gets.
const MemoryFileShared = "shared"

// memoryRoleFiles are the names of the role memory files, in the order of the prompt section of the Curator.
var memoryRoleFiles = []string{"lead", "implementer", "reviewer", "judge", "researcher", "diagnoser", "curator"}

// memoryFileNames are the names of each memory file of a repository.
var memoryFileNames = slices.Concat([]string{MemoryFileShared}, memoryRoleFiles)
