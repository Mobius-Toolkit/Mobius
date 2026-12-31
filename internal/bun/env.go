package bun

import "encoding/json"

// StringListEnv gives an environment entry "name=<json>" for values.
func StringListEnv(name string, values []string) (string, error) {
	if values == nil {
		values = []string{}
	}
	text, err := json.Marshal(values)
	if err != nil {
		return "", err
	}
	return name + "=" + string(text), nil
}
