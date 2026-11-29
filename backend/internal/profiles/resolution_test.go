package profiles

import (
	"encoding/json"
	"testing"
	"time"
)

func contribution(record, source, value string, contributed, updated int64) Contribution {
	c := Contribution{Record: record, Source: source, ContributedAt: time.Unix(contributed, 0), UpdatedAt: time.Unix(updated, 0)}
	if value != "" {
		c.Value = json.RawMessage(value)
	}
	return c
}

func TestResolve(t *testing.T) {
	alice, alicia, ali := contribution("r1", "salesforce", `"Alice"`, 1, 5), contribution("r2", "shopify", `"Alicia"`, 2, 9), contribution("r3", "loyalty", `"Ali"`, 3, 3)
	withdrawn := contribution("r1", "salesforce", "", 1, 10)
	duplicate := contribution("r0", "salesforce", `"Al"`, 1, 1)
	priority := &ResolutionPolicy{Strategy: "source_priority", SourcePriority: []string{"shopify", "salesforce"}}
	recent := &ResolutionPolicy{Strategy: "most_recent"}
	for name, tc := range map[string]struct {
		policy *ResolutionPolicy
		in     []Contribution
		want   string
	}{
		"nothing live":                        {nil, []Contribution{withdrawn}, ""},
		"only value":                          {nil, []Contribution{alice}, "r1"},
		"without a policy the earliest stays": {nil, []Contribution{alicia, alice}, "r1"},
		"a withdrawal falls to the next":      {nil, []Contribution{withdrawn, ali, alicia}, "r2"},
		"equal times: lower record":           {nil, []Contribution{alice, duplicate}, "r0"},
		"priority wins over the earliest":     {priority, []Contribution{alice, alicia}, "r2"},
		"unlisted ranks last":                 {priority, []Contribution{ali, alice}, "r1"},
		"among unlisted the earliest":         {&ResolutionPolicy{Strategy: "source_priority", SourcePriority: []string{"erp"}}, []Contribution{ali, alicia}, "r2"},
		"most recent":                         {recent, []Contribution{alice, alicia, ali}, "r2"},
		"most recent ignores withdrawals":     {recent, []Contribution{withdrawn, ali}, "r3"},
	} {
		got, ok := Resolve(tc.policy, tc.in)
		if got.Record != tc.want || ok != (tc.want != "") {
			t.Errorf("%s: got %q want %q", name, got.Record, tc.want)
		}
	}
	// The order contributions are listed in never changes the choice.
	for _, in := range [][]Contribution{{alice, alicia, ali}, {ali, alicia, alice}, {alicia, ali, alice}} {
		if got, _ := Resolve(nil, in); got.Record != "r1" {
			t.Fatalf("order dependent: %q", got.Record)
		}
	}
}

// Explain names the rule, flags disagreement and ranks every contribution as Resolve does: the selected
// value leads, live values follow best first, withdrawals come last.
func TestExplain(t *testing.T) {
	alice, alicia, ali := contribution("r1", "salesforce", `"Alice"`, 1, 5), contribution("r2", "shopify", `"Alicia"`, 2, 9), contribution("r3", "erp", `"Ali"`, 3, 3)
	gone := contribution("r4", "erp", "", 1, 10)
	order := func(r Resolution) (s string) {
		for _, c := range r.Candidates {
			s += c.Record
			if c.Selected {
				s += "*"
			}
			if c.Withdrawn {
				s += "-"
			}
		}
		return s
	}
	priority := &ResolutionPolicy{Strategy: "source_priority", SourcePriority: []string{"erp", "shopify"}}
	for name, tc := range map[string]struct {
		policy   *ResolutionPolicy
		in       []Contribution
		rule     string
		conflict bool
		order    string
	}{
		"earliest held":       {nil, []Contribution{ali, gone, alicia, alice}, RuleEarliestHeld, true, "r1*r2r3r4-"},
		"source priority":     {priority, []Contribution{alice, alicia, ali}, "source_priority", true, "r3*r2r1"},
		"most recent":         {&ResolutionPolicy{Strategy: "most_recent"}, []Contribution{alice, alicia, ali}, "most_recent", true, "r2*r1r3"},
		"agreeing values":     {nil, []Contribution{alice, contribution("r5", "erp", ` "Alice" `, 4, 4)}, RuleEarliestHeld, false, "r1*r5"},
		"only withdrawals":    {nil, []Contribution{gone}, RuleEarliestHeld, false, "r4-"},
		"one value, withdraw": {nil, []Contribution{gone, alicia}, RuleEarliestHeld, false, "r2*r4-"},
	} {
		r := Explain(tc.policy, tc.in)
		if r.Rule != tc.rule || r.Conflict != tc.conflict || order(r) != tc.order {
			t.Errorf("%s: rule %s conflict %v order %s", name, r.Rule, r.Conflict, order(r))
		}
		if chosen, ok := Resolve(tc.policy, tc.in); ok && r.Candidates[0].Record != chosen.Record {
			t.Errorf("%s: explanation leads with %s, resolution chose %s", name, r.Candidates[0].Record, chosen.Record)
		}
	}
	if r := Explain(priority, []Contribution{alice}); len(r.SourcePriority) != 2 || r.SourcePriority[0] != "erp" {
		t.Errorf("priority not reported: %+v", r)
	}
	if r := Explain(nil, []Contribution{gone}); r.Candidates[0].Value != nil || r.Candidates[0].Selected {
		t.Errorf("a withdrawal disclosed or selected a value: %+v", r.Candidates[0])
	}
}
