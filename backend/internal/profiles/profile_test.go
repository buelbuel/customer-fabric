package profiles

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMutationValidation(t *testing.T) {
	for _, body := range []string{`{}`, `{"set":{"name":null}}`, `{"set":{"name":[null]}}`, `{"set":{"name":[[]]}}`, `{"set":{"name":[{}]}}`, `{"set":{"name":{}}}`, `{"set":{"bad.key":1}}`, `{"set":{"name":"x"},"remove":["name"]}`, `{"remove":["name","name"]}`} {
		var m Mutation
		if err := json.Unmarshal([]byte(body), &m); err != nil {
			t.Fatal(err)
		}
		if m.Validate(false) == nil {
			t.Errorf("accepted %s", body)
		}
	}
	var m Mutation
	_ = json.Unmarshal([]byte(`{"set":{"name":"synthetic","score":1,"active":true}}`), &m)
	if err := m.Validate(true); err != nil {
		t.Fatal(err)
	}
}
func TestLoneSurrogatesAreRefused(t *testing.T) {
	for raw, lone := range map[string]bool{
		`"\ud800"`: true, `"\udc00"`: true, `"\ud83dx"`: true, `"\ud83d\u0041"`: true,
		`"\ud83d\ude00"`: false, `"\\ud800"`: false, `"\u0041"`: false, `"\ufffd"`: false, `"plain"`: false,
		`["\ud800"]`: true, `["\ud83d\ude00"]`: false, `["\u0000"]`: true,
	} {
		m := Mutation{Set: map[string]json.RawMessage{"name": json.RawMessage(raw)}}
		if (m.Validate(false) != nil) != lone {
			t.Errorf("%s: lone=%v", raw, lone)
		}
	}
}

// The 4096-byte bound measures the compact encoding: pretty-printed collections are not refused for
// their whitespace, and a compact value over the bound still is.
func TestValueBoundIgnoresWhitespace(t *testing.T) {
	item := `"` + strings.Repeat("a", 1015) + `"`
	indent := "\n" + strings.Repeat(" ", 8)
	near := "[" + indent + strings.Repeat(item+","+indent, 3) + item + "\n]"
	if len(near) <= 4096 {
		t.Fatalf("fixture must exceed the bound with whitespace: %d", len(near))
	}
	over := "[" + strings.Repeat(item+",", 4) + item + "]"
	for raw, ok := range map[string]bool{near: true, over: false} {
		m := Mutation{Set: map[string]json.RawMessage{"tags": json.RawMessage(raw)}}
		if (m.Validate(false) == nil) != ok {
			t.Errorf("%d bytes: accepted=%v", len(raw), !ok)
		}
	}
}
