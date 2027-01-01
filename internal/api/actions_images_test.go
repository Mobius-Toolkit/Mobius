package api

import (
	"bytes"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"testing"
)

// formPart is a part of a multipart request. A part with a content type is an image.
type formPart struct {
	name, value, contentType string
}

func formRequest(t *testing.T, path string, parts ...formPart) *http.Request {
	t.Helper()
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for _, part := range parts {
		if part.contentType == "" {
			if err := form.WriteField(part.name, part.value); err != nil {
				t.Fatal(err)
			}
			continue
		}
		header := textproto.MIMEHeader{}
		header.Set("Content-Disposition", fmt.Sprintf(`form-data; name=%q; filename="image"`, part.name))
		header.Set("Content-Type", part.contentType)
		file, err := form.CreatePart(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write([]byte(part.value)); err != nil {
			t.Fatal(err)
		}
	}
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, path, &body)
	request.Header.Set("Content-Type", form.FormDataContentType())
	return request
}

func TestEachActionEndpointRefusesAFifthImageAndAnImageOfAnotherType(t *testing.T) {
	mux, _ := testMux(t)
	png := formPart{name: "images", value: "png", contentType: "image/png"}

	for _, path := range []string{"/api/actions/3/approve", "/api/actions/3/reject"} {
		for name, parts := range map[string][]formPart{
			"a fifth image":    {png, png, png, png, png},
			"a text file":      {{name: "images", value: "text", contentType: "text/plain"}},
			"a mixed set":      {png, {name: "images", value: "svg", contentType: "image/svg+xml"}},
			"a text and a bad": {{name: "text", value: "Cents."}, {name: "images", value: "pdf", contentType: "application/pdf"}},
		} {
			recorder := httptest.NewRecorder()
			mux.ServeHTTP(recorder, formRequest(t, path, parts...))
			if recorder.Code != http.StatusBadRequest {
				t.Errorf("%s with %s: status %d: %s", path, name, recorder.Code, recorder.Body)
			}
		}
	}
}
