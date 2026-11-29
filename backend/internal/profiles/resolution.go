package profiles

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

// Contribution is one source record's value for one attribute of a unified customer (ADR 0018). A nil
// Value is the record's withdrawal, its tombstone: it never blocks another record's value.
type Contribution struct {
	Record        string
	Source        string
	Value         json.RawMessage
	ContributedAt time.Time
	UpdatedAt     time.Time
}

// ResolutionPolicy is an attribute's configured rule.
type ResolutionPolicy struct {
	// Strategy is source_priority or most_recent.
	Strategy       string
	SourcePriority []string
}

// Strategies are the configurable resolution policies.
var Strategies = []string{"source_priority", "most_recent"}

// Resolve chooses the contribution a unified customer shows for one attribute; false when no record has
// a live value. It depends only on its inputs, never on their order:
//   - source_priority prefers the first listed source with a live value; unlisted sources rank after
//     every listed one;
//   - most_recent prefers the most recently updated value;
//   - without a policy, and between equally ranked values, the earliest value still held wins, then the
//     lower record ID. A later, different value from another record therefore never displaces it.
func Resolve(policy *ResolutionPolicy, contributions []Contribution) (Contribution, bool) {
	live := rank(policy, contributions)
	if len(live) == 0 {
		return Contribution{}, false
	}
	return live[0], true
}

// rank orders the live contributions as Resolve prefers them, best first.
func rank(policy *ResolutionPolicy, contributions []Contribution) []Contribution {
	live := slices.DeleteFunc(slices.Clone(contributions), func(c Contribution) bool { return c.Value == nil })
	score := func(Contribution) int64 { return 0 }
	if policy != nil {
		switch policy.Strategy {
		case "source_priority":
			score = func(c Contribution) int64 {
				if i := slices.Index(policy.SourcePriority, c.Source); i >= 0 {
					return int64(i)
				}
				return int64(len(policy.SourcePriority))
			}
		case "most_recent":
			score = func(c Contribution) int64 { return -c.UpdatedAt.UnixNano() }
		}
	}
	slices.SortFunc(live, func(a, b Contribution) int {
		if ra, rb := score(a), score(b); ra != rb {
			if ra < rb {
				return -1
			}
			return 1
		}
		if c := a.ContributedAt.Compare(b.ContributedAt); c != 0 {
			return c
		}
		return strings.Compare(a.Record, b.Record)
	})
	return live
}

// RuleEarliestHeld names resolution without a policy: the earliest value still held wins.
const RuleEarliestHeld = "earliest_held"

// Resolution explains how one attribute of a unified customer was resolved: the rule applied, whether
// the members' live values disagree, and every member's contribution in the order the rule ranks them.
// Live values come first, best first, so the selected one leads; withdrawals follow by record ID.
type Resolution struct {
	Rule           string      `json:"rule"`
	SourcePriority []string    `json:"source_priority,omitempty"`
	Conflict       bool        `json:"conflict"`
	Candidates     []Candidate `json:"candidates"`
}

// Candidate is one member record's contribution to an attribute. Value is absent for a withdrawal.
type Candidate struct {
	Record        string          `json:"record"`
	Source        string          `json:"source"`
	Value         json.RawMessage `json:"value,omitempty"`
	Selected      bool            `json:"selected"`
	Withdrawn     bool            `json:"withdrawn"`
	ContributedAt time.Time       `json:"contributed_at"`
	UpdatedAt     time.Time       `json:"updated_at"`
}

// Explain describes Resolve's decision for one attribute. It is computed from the same inputs and
// ranking, so its first live candidate is always the value Resolve selects.
func Explain(policy *ResolutionPolicy, contributions []Contribution) Resolution {
	r := Resolution{Rule: RuleEarliestHeld, Candidates: []Candidate{}}
	if policy != nil {
		r.Rule = policy.Strategy
		if policy.Strategy == "source_priority" {
			r.SourcePriority = slices.Clone(policy.SourcePriority)
		}
	}
	distinct := map[string]bool{}
	for i, c := range rank(policy, contributions) {
		r.Candidates = append(r.Candidates, Candidate{Record: c.Record, Source: c.Source, Value: c.Value, Selected: i == 0,
			ContributedAt: c.ContributedAt, UpdatedAt: c.UpdatedAt})
		distinct[compactJSON(c.Value)] = true
	}
	r.Conflict = len(distinct) > 1
	withdrawn := slices.DeleteFunc(slices.Clone(contributions), func(c Contribution) bool { return c.Value != nil })
	slices.SortFunc(withdrawn, func(a, b Contribution) int { return strings.Compare(a.Record, b.Record) })
	for _, c := range withdrawn {
		r.Candidates = append(r.Candidates, Candidate{Record: c.Record, Source: c.Source, Withdrawn: true,
			ContributedAt: c.ContributedAt, UpdatedAt: c.UpdatedAt})
	}
	return r
}

// compactJSON is a value's compact encoding, so formatting never makes equal values differ.
func compactJSON(v json.RawMessage) string {
	var b bytes.Buffer
	if json.Compact(&b, v) != nil {
		return string(v)
	}
	return b.String()
}
