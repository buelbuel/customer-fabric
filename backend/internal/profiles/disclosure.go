package profiles

import (
	"encoding/json"
	"maps"
	"slices"
)

// Disclose returns the part of a unified customer that reader may see under the attribute access
// policies (ADR 0018). Identity resolution decides which records belong together and attribute
// resolution the canonical value; Disclose decides only what this reader sees, and never changes
// either. It denies by default:
//   - an attribute is disclosed only if it is defined and its current policy names the reader;
//   - within it, a contribution is visible only if the policy also names the record's source;
//   - if the canonical value comes from a source the reader may not see, the whole attribute is
//     withheld: no resolved value, no record values, no explanation and no provenance. No
//     lower-ranked value stands in for it, and nothing shows that a value was withheld;
//   - an explanation lists only visible contributions; its conflict flag compares only them and its
//     source priority names only visible sources.
//
// Customer, record and identifier metadata are not attribute data and stay as they are.
func Disclose(c Customer, reader Reader, g Governance) Customer {
	out := c
	attributes := maps.Clone(c.Attributes)
	resolvedFrom := maps.Clone(c.ResolvedFrom)
	var resolution map[string]Resolution
	if c.Resolution != nil {
		resolution = map[string]Resolution{}
	}
	source := map[string]string{}
	for _, r := range c.Records {
		source[r.ID] = r.Source
	}
	paths := map[string]bool{}
	for path := range c.Attributes {
		paths[path] = true
	}
	for path := range c.Resolution {
		paths[path] = true
	}
	for _, r := range c.Records {
		for path := range r.Attributes {
			paths[path] = true
		}
	}
	for _, d := range c.Provenance {
		paths[d.Path] = true
	}
	visible := map[string]func(string) bool{}
	for path := range paths {
		permitted := func(src string) bool { return src != "" && g.discloses(reader, src, path) }
		_, defined := g.Definitions[path]
		policy, governed := g.Policies[path]
		disclosed := defined && governed && slices.Contains(policy.Readers, reader)
		if winner, ok := c.ResolvedFrom[path]; ok && !permitted(source[winner]) {
			disclosed = false
		}
		if !disclosed {
			delete(attributes, path)
			delete(resolvedFrom, path)
			visible[path] = func(string) bool { return false }
			continue
		}
		visible[path] = permitted
		if r, ok := c.Resolution[path]; ok {
			if shown, any := discloseResolution(r, permitted); any {
				resolution[path] = shown
			}
		}
	}
	out.Attributes, out.ResolvedFrom, out.Resolution = attributes, resolvedFrom, resolution
	out.Records = make([]SourceRecord, 0, len(c.Records))
	for _, r := range c.Records {
		shown := r
		values := map[string]json.RawMessage{}
		for path, value := range r.Attributes {
			if visible[path](r.Source) {
				values[path] = value
			}
		}
		shown.Attributes = values
		out.Records = append(out.Records, shown)
	}
	out.Provenance = make([]Decision, 0, len(c.Provenance))
	for _, d := range c.Provenance {
		if visible[d.Path](d.Source) {
			out.Provenance = append(out.Provenance, d)
		}
	}
	return out
}

// discloseResolution keeps the visible contributions of an explanation, in rank order. false when none
// is visible.
func discloseResolution(r Resolution, permitted func(string) bool) (Resolution, bool) {
	shown := Resolution{Rule: r.Rule, Candidates: []Candidate{}}
	for _, s := range r.SourcePriority {
		if permitted(s) {
			shown.SourcePriority = append(shown.SourcePriority, s)
		}
	}
	distinct := map[string]bool{}
	for _, c := range r.Candidates {
		if !permitted(c.Source) {
			continue
		}
		shown.Candidates = append(shown.Candidates, c)
		if !c.Withdrawn {
			distinct[compactJSON(c.Value)] = true
		}
	}
	shown.Conflict = len(distinct) > 1
	return shown, len(shown.Candidates) > 0
}
