package engine

import "testing"

func TestMarkKeepsTheNameOfAChatImageAndMatchesNoLongerNumber(t *testing.T) {
	t.Parallel()
	files := assetFiles{"chat-image 4711/1": "/assets/one.png", "https://github.com/user-attachments/assets/1": "/assets/two.png"}

	got, paths := files.mark("chat-image 4711/10, chat-image 4711/01, chat-image 4711/1 and https://github.com/user-attachments/assets/1")

	want := "chat-image 4711/10, chat-image 4711/01, chat-image 4711/1 [attachment 1: /assets/one.png] and [attachment 2: /assets/two.png]"
	if got != want {
		t.Errorf("text = %q, want %q", got, want)
	}
	if len(paths) != 2 || paths[0] != "/assets/one.png" || paths[1] != "/assets/two.png" {
		t.Errorf("paths = %q", paths)
	}
}
